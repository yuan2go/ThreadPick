globalThis.threadPickChatGPT = (() => {
  const { codeBlock, readMessages } = globalThis.threadPickDOM;
  const thoughts = new Set(['thoughts', 'reasoning_recap', 'reasoning']);

  // Runs only in the extension's isolated world. Never infer the active branch from timestamps.
  function mainline(doc, expectedId) {
    const ids = [doc.id, doc.conversation_id].filter(id => id != null);
    if (!ids.length || ids.some(id => id !== expectedId)) {
      throw Error('接口返回的会话 ID 不匹配。');
    }
    const path = [], visited = new Set();
    let key = doc.current_node;
    if (!key || !doc.mapping || Array.isArray(doc.mapping)) throw Error('无法确认会话当前分支。');
    while (key !== null) {
      const node = Object.hasOwn(doc.mapping, key) && doc.mapping[key];
      if (typeof key !== 'string' || !key || !node || !Object.hasOwn(node, 'parent') ||
          visited.has(key) || (node.id && node.id !== key)) {
        throw Error('会话主线缺少节点或存在循环，已停止导出。');
      }
      visited.add(key);
      if (node.message) path.push({ key, message: node.message });
      key = node.parent;
    }
    return path.reverse();
  }

  function partText(part, warnings) {
    if (typeof part === 'string') return part;
    const type = part?.content_type || part?.type;
    const text = part?.text ?? part?.transcript ?? part?.code;
    if (typeof text === 'string') return type === 'code' ? codeBlock(text, part.language) : text;
    if (part?.asset_pointer || /image|audio|video/.test(type)) {
      return '〔媒体引用 · ' + (part.name || part.alt || type || '媒体') + '〕';
    }
    if (/citation|reference/.test(type)) return '〔引用 · ' + (part.title || part.name || type) + '〕';
    warnings.add('存在无法转换的消息片段，已保留占位。');
    return '〔无法识别的内容片段〕';
  }

  function reasoning(c) {
    const value = c.thoughts ?? c.parts ?? c;
    const items = Array.isArray(value) ? value : [value];
    return items.map(t => typeof t === 'string' ? t :
      [t?.summary, t?.content, t?.text, t?.recap].filter(v => typeof v === 'string').join('\n'))
      .filter(Boolean).join('\n\n');
  }

  function fromAPI(doc, id) {
    const messages = [], warnings = new Set(), pending = [], seen = new Set();
    function flush() {
      if (!pending.length) return;
      const last = messages.at(-1);
      if (last?.role === 'assistant') {
        last.thinking = [last.thinking, ...pending].filter(Boolean).join('\n\n');
      } else {
        warnings.add('有思考过程缺少对应的最终回复。');
        messages.push({ role: 'assistant', id: 'thinking-' + messages.length,
          content: '〔未收到最终回复〕', thinking: pending.join('\n\n') });
      }
      pending.length = 0;
    }
    for (const { key, message: m } of mainline(doc, id)) {
      const role = m.author?.role, meta = m.metadata || {}, c = m.content || {};
      if (!['user', 'assistant'].includes(role) || meta.is_hidden || meta.is_visually_hidden_from_conversation ||
          ['model_editable_context', 'user_editable_context'].includes(c.content_type)) continue;
      if (role === 'assistant' && ((m.recipient && !['all', 'user'].includes(m.recipient)) ||
          m.channel === 'analysis')) continue;
      if (role === 'assistant' && thoughts.has(c.content_type)) {
        const value = reasoning(c);
        if (value) pending.push(value);
        else warnings.add('有思考过程缺少可读取的文字。');
        continue;
      }
      if (m.status && m.status !== 'finished_successfully' && m.status !== 'completed') {
        warnings.add('有消息尚未生成完毕或已中断，请核对原文。');
      }
      if (role === 'user') flush();
      const parts = Array.isArray(c.parts) && c.parts.length ? c.parts : [c];
      const body = [];
      for (const part of parts) {
        if (role === 'assistant' && thoughts.has(part?.content_type || part?.type)) {
          const value = reasoning(part);
          if (value) pending.push(value);
          else warnings.add('有思考过程缺少可读取的文字。');
        } else {
          body.push(partText(part, warnings));
        }
      }
      let content = body.join('\n').replace(/\r\n?/g, '\n');
      if (c.content_type === 'code' && c.parts?.length) content = codeBlock(content, c.language);
      const files = (Array.isArray(meta.attachments) ? meta.attachments : []).map(f => {
        const name = typeof f === 'string' ? f : f?.name || f?.filename;
        return typeof name === 'string' && name ? name : '未命名文件';
      });
      if (!content.trim() && !files.length) {
        content = '〔本条消息没有可提取的正文〕';
        warnings.add('存在空正文，已保留消息位置。');
      }
      const row = { id: m.id || key, role, content };
      if (seen.has(row.id)) throw Error('主线中存在重复的消息 ID，已停止导出。');
      seen.add(row.id);
      if (files.length) row.attachments = files;
      messages.push(row);
      if (role === 'assistant') flush();
    }
    flush();
    return { source: 'api', title: doc.title || document.title, messages,
      partial: warnings.size > 0, warnings: [...warnings] };
  }

  async function get(path, headers = {}) {
    try {
      return await fetch(location.origin + path, {
        credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store',
        referrerPolicy: 'no-referrer',
        headers, signal: AbortSignal.timeout(30000),
      });
    } catch {
      return null;
    }
  }

  return async function capture(target, progress, current = () =>
    location.origin + location.pathname.replace(/\/$/, '') === target.url) {
    function checkPage() {
      if (!current()) throw Error('会话已切换，请重新打开扩展。');
    }
    checkPage();
    if (target.api) {
      await progress('正在读取当前登录状态…');
      const session = await get('/api/auth/session');
      const token = session?.status === 200 && (await session.json().catch(() => null))?.accessToken;
      checkPage();
      if (typeof token === 'string' && token.trim()) {
        await progress('正在通过接口读取完整会话…');
        checkPage();
        const response = await get('/backend-api/conversation/' + encodeURIComponent(target.id),
          { Authorization: 'Bearer ' + token });
        if (response?.status === 200) {
          // A broken 200 response must not silently become a shorter DOM export.
          const doc = await response.json().catch(() => null);
          checkPage();
          if (!doc) throw Error('会话接口返回了无效数据。');
          return fromAPI(doc, target.id);
        }
      }
    }
    checkPage();
    await progress('正在读取当前页面可见的消息…');
    checkPage();
    const warnings = new Set(['本次通过页面 DOM 降级导出，超长会话建议核对首尾']);
    const messages = readMessages(document,
      '[data-message-author-role],[data-turn="user"],[data-turn="assistant"],[data-testid^="conversation-turn-"]',
      warnings);
    return { source: 'dom', title: document.title, messages, partial: true, warnings: [...warnings] };
  };
})();
