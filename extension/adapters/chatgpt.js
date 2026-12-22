globalThis.threadPickChatGPT = (() => {
  const { codeBlock, readMessages } = globalThis.threadPickDOM;
  const { visible, thoughts } = globalThis.threadPickTurns;
  const { valid, relation, parentPath, join, identified } = globalThis.threadPickUpstream;
  const { threadPickMainline, threadPickBranches } = globalThis;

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

  function visibleMedia() {
    const { messageNodes, readNodes } = globalThis.threadPickDOM;
    const nodes = messageNodes(document, '[data-message-author-role],[data-turn]').filter(n =>
      n.querySelector('img,canvas,canvas-editor,[data-canvas],.canvas-content,[data-testid="canvas"],a[download],.attachment-chip,button'));
    return new Map(readNodes(nodes, new Set()).filter(m => m.id && m.media).map(m => [m.id, m]));
  }

  function collectMedia(row, parts, files, visible) {
    const media = visible?.role === row.role ? [...visible.media] : [];
    for (const [i, name] of (row.attachments || []).entries()) {
      const src = files[i]?.download_url || files[i]?.url;
      const item = media.find(m => m.name === name);
      if (item) item.src ||= src;
      else media.push({ kind: 'file', name, src });
    }
    // API asset pointers are opaque identifiers, never relative fetch URLs.
    let i = 0;
    const images = media.filter(m => m.kind === 'image');
    for (const part of parts) {
      const type = part?.content_type || part?.type;
      if (!part?.asset_pointer && !/image|audio|video/.test(type)) continue;
      const src = part.download_url || part.url || part.image_url?.url;
      const image = /image/.test(type) && images[i++];
      if (image) image.src ||= src;
      else media.push({ name: part.name || part.alt || '媒体', kind: /image/.test(type) ? 'image' : 'file', src });
    }
    if (media.length) row.media = media;
    const names = media.filter(m => m.kind !== 'image').map(m => m.name);
    if (names.length) row.attachments = [...new Set([...(row.attachments || []), ...names])];
  }

  function fromPath(path, warnings, media) {
    const messages = [], pending = [], seen = new Set();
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
    for (const { key, message: m } of path) {
      const role = m.author?.role, meta = m.metadata || {}, c = m.content || {};
      if (!visible(m)) continue;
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
      if (typeof m.id === 'string' && m.id) identified.add(row);
      if (seen.has(row.id)) throw Error('主线中存在重复的消息 ID，已停止导出。');
      seen.add(row.id);
      if (files.length) row.attachments = files;
      if (media) collectMedia(row, parts, meta.attachments, media.get(row.id));
      messages.push(row);
      if (role === 'assistant') flush();
    }
    flush();
    if (!messages.length) throw Error('没有读到消息，请等待会话加载完毕后重试。');
    return messages;
  }

  function diagnostic(type, raw, cause) {
    // Parser messages and arbitrary response headers can contain private data.
    const mime = type.split(';')[0].trim().toLowerCase();
    const safe = /^(?:application\/(?:json|problem\+json|octet-stream)|text\/(?:plain|html|json))$/.test(mime) ?
      mime : mime ? '其他' : '未提供';
    return 'HTTP 200 · Content-Type: ' + safe + ' · 长度: ' + new Blob([raw]).size + ' 字节 · 错误: ' + cause;
  }

  async function get(path, headers, signal, checkPage) {
    for (let attempt = 0; attempt < 2; attempt++) {
      checkPage();
      // The same per-attempt deadline covers both headers and the entire stream.
      const timeout = AbortSignal.timeout(120000);
      const controller = new AbortController();
      const cancel = () => controller.abort();
      signal?.addEventListener('abort', cancel, { once: true });
      timeout.addEventListener('abort', cancel, { once: true });
      let response, raw;
      try {
        response = await fetch(location.origin + path, {
          credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store',
          referrerPolicy: 'no-referrer', headers: { Accept: 'application/json', ...headers }, signal: controller.signal,
        });
        checkPage();
        if (response.status === 200) raw = await response.text();
      } catch (error) {
        checkPage(); // User cancellation and navigation always take precedence over retry.
        if (timeout.aborted || error.name === 'AbortError' || error.name === 'TimeoutError') {
          if (!attempt) continue;
          throw Error('读取超长会话响应超时（已等待 120 秒），请检查网络后重试。');
        }
        if (!response && !attempt) return null; // Only the first unavailable API request can fall back.
        if (!response) throw Error('重试会话接口时网络请求失败，请检查网络后重试。');
        if (!attempt) continue;
        throw Error('会话接口响应读取中断（HTTP 200），请检查网络后重试。');
      } finally {
        signal?.removeEventListener('abort', cancel);
        timeout.removeEventListener('abort', cancel);
      }
      checkPage();
      if (response.status !== 200) {
        if (attempt) throw Error('重试会话接口失败（HTTP ' + response.status + '），请刷新页面后重试。');
        return { status: response.status };
      }
      const type = response.headers.get('content-type') || '';
      if (/text\/html\b/i.test(type) || /^\s*<(?:!doctype|html)\b/i.test(raw)) {
        throw Error('会话接口返回了网页而非数据（可能触发人机验证或登录态已过期），请刷新当前 ChatGPT 页面后重试。' +
          diagnostic(type, raw, 'HTML'));
      }
      const empty = !raw.trim();
      if (empty && !attempt) continue;
      try {
        return { status: 200, data: JSON.parse(raw) };
      } catch (error) {
        if (error.name !== 'SyntaxError') throw Error('会话数据解析失败，请刷新页面后重试。');
        throw Error('会话接口返回了不完整或非 JSON 数据（HTTP 200），请刷新页面后重试。' +
          diagnostic(type, raw, empty ? '响应为空' : 'SyntaxError'));
      }
    }
  }

  function apiReason(doc) {
    // Never echo an error payload: it can contain conversation IDs or signed URLs.
    const reason = [doc?.detail, doc?.error, doc?.message].flatMap(value =>
      typeof value === 'string' ? value : [value?.code, value?.message, value?.type])
      .filter(value => typeof value === 'string').join(' ');
    if (/not[_ ]found|does not exist|不存在|找不到/i.test(reason)) return '未找到该会话，请核对当前工作区';
    if (/unauthenticated|unauthorized|expired|登录|过期/i.test(reason)) return '登录状态已失效，请重新登录';
    if (/forbidden|permission|denied|access|workspace|权限|工作区/i.test(reason)) return '无权访问该会话，请核对当前账号和工作区';
    if (/rate[_ ]limit|too many requests|频繁/i.test(reason)) return '请求过于频繁，请稍后重试';
    return '缺少有效的消息树或当前分支，请刷新页面后重试';
  }

  function conversationData(doc) {
    if (!doc?.mapping || typeof doc.mapping !== 'object' || Array.isArray(doc.mapping) ||
        typeof doc.current_node !== 'string' || !doc.current_node.trim() ||
        !Object.hasOwn(doc.mapping, doc.current_node)) {
      throw Error('会话接口异常（HTTP 200）：' + apiReason(doc) + '。');
    }
    return doc;
  }

  function metadata({ leafId, index, isCurrent, forkIndex, label, messageCount }) {
    return { leafId, index, isCurrent, forkIndex, label, messageCount };
  }

  async function exportAPI(doc, target, options, request, progress, checkPage) {
    const { branchMode = 'current', branchLeafId = '', inspectOnly, traceUpstream } = options;
    const branches = inspectOnly || branchMode !== 'current' ? threadPickBranches(doc, target.id).branches : null;
    if (inspectOnly) {
      return { branches: branches.map(metadata),
        hasUpstreamHint: !!relation(doc, threadPickMainline(doc, target.id)).id };
    }
    const selected = branchMode === 'selected' && branches.find(b => b.leafId === branchLeafId);
    if (branchMode === 'selected' && !selected) throw Error('所选分支已不存在，请重新读取分支列表。');
    const path = selected ? selected.path :
      branchMode === 'all' ? branches[0].path : threadPickMainline(doc, target.id);
    const title = doc.title || document.title || target.id;
    const media = options.archive ? visibleMedia() : null;
    const warnings = new Set(), messages = fromPath(path, warnings, media);
    const result = { source: 'api', title, messages };
    if (selected) result.branchLabel = selected.label;
    if (branchMode === 'all') {
      result.branches = branches.map(b => ({
        ...metadata(b), messages: b.isCurrent ? messages : fromPath(b.path, warnings, media),
      }));
    }
    if (traceUpstream) {
      const visitedIds = new Set([target.id]);
      const parents = [];
      let childPath = path;
      result.lineage = [{ id: target.id, title, url: target.url, messageCount: messages.length }];
      let next = relation(doc, path);
      for (let depth = 1; next.id || next.error; depth++) {
        const stop = reason => warnings.add(`第 ${depth} 层上游会话追溯中断（${reason}）。`);
        if (next.error) { stop(next.error); break; }
        const { id } = next;
        if (visitedIds.has(id)) { stop('检测到循环引用'); break; }
        if (depth > 10) { warnings.add('上游分支超过 10 层上限，已截断'); break; }
        visitedIds.add(id);
        checkPage();
        await progress(`正在追溯第 ${depth} 层上游会话…`);
        try {
          const response = await request(id);
          checkPage();
          if (response?.status !== 200) {
            stop(response ? 'HTTP ' + response.status : '网络请求失败');
            break;
          }
          const parent = conversationData(response.data);
          const parentRows = parentPath(parent, next, childPath);
          const rows = fromPath(parentRows, warnings, media);
          const name = typeof parent.title === 'string' && parent.title.trim() ? parent.title : id;
          parents.unshift({ messages: rows, title: name });
          childPath = parentRows;
          result.lineage.unshift({ id, title: name, url: location.origin + '/c/' + id, messageCount: rows.length });
          next = relation(parent, parentRows);
        } catch (error) {
          checkPage();
          stop(error.message);
          break;
        }
      }
      let history = [];
      for (const parent of parents) history = join(history, parent.messages, parent.title, warnings);
      result.messages = join(history, messages, title, warnings);
      for (const branch of result.branches || []) {
        branch.messages = branch.isCurrent ? result.messages : join(history, branch.messages, title, warnings);
        branch.messageCount = branch.messages.length;
        if (!branch.isCurrent && history.length) {
          const fork = branch.messages.findIndex((m, i) => m.id !== result.messages[i]?.id ||
            m.role !== result.messages[i].role || m.content !== result.messages[i].content);
          if (fork >= 0) branch.forkIndex = fork + 1;
        }
        branch.label = branch.label.replace(/第 \d+ 条分叉/, '第 ' + branch.forkIndex + ' 条分叉')
          .replace(/共 \d+ 条$/, '共 ' + branch.messageCount + ' 条');
      }
    }
    return { ...result, partial: warnings.size > 0, warnings: [...warnings] };
  }

  return async function capture(target, progress, current = () =>
    location.origin + location.pathname.replace(/\/$/, '') === target.url, options = {}) {
    function checkPage() {
      options.signal?.throwIfAborted();
      if (!current() || new URL(target.url).origin !== location.origin) throw Error('会话已切换，请重新打开扩展。');
    }
    const { branchMode = 'current', traceUpstream, inspectOnly } = options;
    if (!['current', 'selected', 'all'].includes(branchMode)) throw Error('未知分支模式。');
    checkPage();
    if (target.api) {
      await progress('正在读取当前登录状态…');
      checkPage();
      const session = await get('/api/auth/session', {}, options.signal, checkPage);
      const auth = session?.data;
      const token = auth?.accessToken;
      checkPage();
      if (typeof token === 'string' && token.trim()) {
        const headers = { Authorization: 'Bearer ' + token };
        const account = [auth.account?.id, auth.user?.account_id, auth.account_id]
          .find(id => typeof id === 'string' && /^[\w.-]{1,150}$/.test(id.trim()) && !/[\r\n]/.test(id));
        if (account) headers['ChatGPT-Account-Id'] = account.trim();
        function request(id) {
          checkPage();
          if (!valid(id)) throw Error('会话 ID 无效。');
          return get('/backend-api/conversation/' + encodeURIComponent(id), headers, options.signal, checkPage);
        }
        await progress('正在通过接口读取完整会话…');
        const response = await request(target.id);
        checkPage();
        if (response?.status === 200) {
          // A broken 200 response must not silently become a shorter DOM export.
          const doc = conversationData(response.data);
          return exportAPI(doc, target, options, request, progress, checkPage);
        }
      }
    }
    checkPage();
    if (inspectOnly || branchMode !== 'current' || traceUpstream) {
      throw Error('分支和上游追溯需要可用的会话接口，请检查登录状态后重试。');
    }
    await progress('正在读取当前页面可见的消息…');
    checkPage();
    const warnings = new Set(['本次通过页面 DOM 降级导出，超长会话建议核对首尾']);
    const messages = readMessages(document,
      '[data-message-author-role],[data-turn="user"],[data-turn="assistant"],[data-testid^="conversation-turn-"]',
      warnings);
    return { source: 'dom', title: document.title, messages, partial: true, warnings: [...warnings] };
  };
})();
