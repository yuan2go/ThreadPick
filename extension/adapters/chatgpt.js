globalThis.threadPickChatGPT = (() => {
  const { codeBlock, readMessages } = globalThis.threadPickDOM;
  const { visible, thoughts } = globalThis.threadPickTurns;
  const { valid, relation, parentPath, join, identified } = globalThis.threadPickUpstream;
  const { threadPickMainline, threadPickBranches } = globalThis;

  function isMedia(part) {
    return part?.image_asset_pointer || part?.asset_pointer || part?.assetPointer || part?.file_id || part?.fileId ||
      part?.download_url || part?.downloadUrl || part?.library_file_id || part?.libraryFileId || part?.sandbox_path ||
      /image|audio|video/.test(part?.content_type || part?.type);
  }

  function partText(part, warnings) {
    if (typeof part === 'string') return part;
    const type = part?.content_type || part?.type;
    const text = part?.text ?? part?.transcript ?? part?.code;
    if (typeof text === 'string') return type === 'code' ? codeBlock(text, part.language) : text;
    if (isMedia(part)) {
      return '〔媒体引用 · ' + (part.name || part.filename || part.file_name || part.alt || type || '媒体') + '〕';
    }
    if (/citation|reference/.test(type)) return '〔引用 · ' + (part.title || part.name || type) + '〕';
    warnings.add('存在无法转换的消息片段，已保留占位。');
    return '〔无法识别的内容片段〕';
  }

  function questionReply(value) {
    const match = value.trim().match(/^<send_user_message_question_reply>([\s\S]*)<\/send_user_message_question_reply>$/);
    if (!match) return;
    let items;
    try { items = JSON.parse(match[1]); } catch { return value; }
    if (!Array.isArray(items) || !items.length ||
        !items.every(item => typeof item?.question === 'string' && typeof item.answer === 'string')) return value;
    return items.map(({ question, answer }) => '- **问题**：' + question + ' / **回答**：' + answer).join('\n');
  }

  function references(text, refs) {
    const links = new Map();
    for (const ref of Array.isArray(refs) ? refs : []) {
      if (!ref) continue;
      const { matched_text: token, start_idx: start, end_idx: end } = ref;
      const indexed = Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end <= text.length && end > start;
      const key = indexed ? text.slice(start, end) : token;
      if (typeof key !== 'string' || !/^\uE200[^\uE200\uE201]*\uE201$/.test(key) || (token && key !== token)) continue;
      const sources = [ref, ...(Array.isArray(ref.items) ? ref.items : [])];
      const labels = new Set();
      for (const item of sources) {
        if (typeof item?.url !== 'string' || !/^https?:\/\//i.test(item.url)) continue;
        const a = document.createElement('a');
        a.href = item.url;
        if (!a.hostname) continue;
        const title = typeof item.title === 'string' ? item.title.replace(/[\r\n\uE200-\uE202]/g, ' ').trim() : '';
        // Reuse the DOM export policy for temporary URLs and embedded credentials.
        const label = globalThis.threadPickDOM.link(a, title || a.hostname, true);
        if (label.startsWith('[') && label.endsWith(')')) labels.add(label);
      }
      if (!labels.size) continue;
      const id = indexed ? start : key;
      const label = [...labels].join(' ');
      links.set(id, links.has(id) && links.get(id) !== label ? '' : label);
    }
    return links;
  }

  // Consume literal Markdown spans before looking for control tokens. Only
  // normalize horizontal whitespace touching a removed block, never newlines.
  const literalOrControl = new RegExp([
    /^[ \t]*(?<fence>`{3,}|~{3,})[^\n]*(?:\n|$)/,
    /(?<!`)(?<ticks>`+)(?!`)[\s\S]*?(?<!`)\k<ticks>(?!`)/,
    /\$\$[\s\S]*?\$\$|\$[^\n$]+\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]/,
    /!?\[[^\]\n]*\]\([^\n)]*\)/,
    /(?<token>\uE200[^\uE200\uE201]*\uE201|[\uE200-\uE202])/,
  ].map(pattern => pattern.source).join('|'), 'gm');

  function cleanText(value, role, refs) {
    const reply = role === 'user' ? questionReply(value) : undefined;
    if (reply === value) return value;
    const text = reply ?? value;
    if (!/[\uE200-\uE202]/.test(text)) return text;
    const links = references(text, refs);
    let result = '', cursor = 0, pendingSpace = false;
    literalOrControl.lastIndex = 0;
    for (let match; (match = literalOrControl.exec(text)); ) {
      const { fence, token } = match.groups;
      if (fence) {
        const close = new RegExp('^[ \\t]*' + fence[0] + '{' + fence.length + ',}[ \\t]*$', 'gm');
        close.lastIndex = literalOrControl.lastIndex;
        if (!close.test(text)) break;
        literalOrControl.lastIndex = close.lastIndex;
        continue;
      }
      if (!token) continue;
      const label = links.get(match.index) ?? links.get(token);
      let left = match.index, right = literalOrControl.lastIndex;
      if (!label) {
        while (left > cursor && /[ \t]/.test(text[left - 1])) left--;
        while (right < text.length && /[ \t]/.test(text[right])) right++;
        pendingSpace ||= right - left > token.length;
      }
      result += text.slice(cursor, left);
      literalOrControl.lastIndex = cursor = right;
      if (!label && /[\uE200-\uE202]/.test(text[right])) continue;
      if (pendingSpace && result && !/\s$/.test(result) &&
          (label || (right < text.length && !/[\s，。！？：；、,.!?:;）)]/.test(text[right])))) result += ' ';
      pendingSpace = false;
      if (label) result += label;
    }
    return result + text.slice(cursor);
  }

  function reasoning(c) {
    const value = c.thoughts ?? c.parts ?? c;
    const items = Array.isArray(value) ? value : [value];
    const text = items.map(t => typeof t === 'string' ? t :
      [t?.summary, t?.content, t?.text, t?.recap].filter(v => typeof v === 'string').join('\n'))
      .filter(Boolean).join('\n\n');
    // An empty thoughts/parts array can accompany a readable public recap.
    const cleaned = cleanText(text, 'assistant');
    if (cleaned.trim()) return cleaned;
    const recap = [c.summary, c.recap].find(s => typeof s === 'string' && s.trim());
    return recap ? cleanText(recap, 'assistant').trim() : '';
  }

  function visibleMedia() {
    const { messageNodes, readNodes, fileCard } = globalThis.threadPickDOM;
    const nodes = messageNodes(document, '[data-message-author-role],[data-turn]').filter(n =>
      n.querySelector('img,canvas,canvas-editor,[data-canvas],.canvas-content,[data-testid="canvas"],button,' + fileCard));
    return new Map(readNodes(nodes, new Set()).filter(m => m.id && m.media).map(m => [m.id, m]));
  }

  const fileIdPattern = /^(?:libfile_|file[_-])[A-Za-z0-9_-]{1,180}$/;
  const tidyTitle = title => typeof title === 'string' ? title.replace(/\s+/g, ' ').trim() : '';
  function libraryId(value) {
    if (typeof value !== 'string' || !/^(?:https:\/\/chatgpt\.com)?\/library\?/i.test(value)) return;
    try {
      const url = new URL(value, 'https://chatgpt.com');
      const ids = url.searchParams.getAll('file_id');
      if (ids.length === 1 && fileIdPattern.test(ids[0])) return ids[0];
    } catch { /* Not a Library reference. */ }
  }
  const libraryUrl = id => 'https://chatgpt.com/library?file_id=' + id;
  function sandboxPath(value) {
    if (typeof value !== 'string') return;
    const path = value.replace(/^sandbox:/, '');
    if (/^\/mnt\/data\/[^\\?#%\x00-\x1f]{1,500}$/.test(path) &&
        !path.split('/').some(p => p === '..' || p === '.')) return path;
  }

  // Inspect only file descriptors in tool results, never execution text or
  // reasoning. Keep source URLs out of the public file list.
  function descriptors(values, messageId) {
    const files = [];
    function visit(value, depth) {
      if (!value || depth > 6) return;
      if (typeof value === 'string' && libraryId(value)) files.push({ url: value, messageId });
      if (typeof value !== 'object') return;
      if (Array.isArray(value)) { for (const item of value) visit(item, depth + 1); return; }
      const id = libraryId(value.url) || libraryId(value.library_url) || libraryId(value.download_url || value.downloadUrl);
      const path = sandboxPath(value.sandbox_path || value.url);
      if (id || path || value.file_id || value.fileId || value.asset_pointer || value.assetPointer || value.image_asset_pointer ||
          value.download_url || value.downloadUrl || value.library_file_id || value.libraryFileId || fileIdPattern.test(value.id)) {
        files.push({ ...value, sandbox_path: path, messageId });
      }
      for (const key of ['items', 'files', 'attachments', 'assets', 'parts', 'content_references',
        'citations', 'metadata', 'result', 'output', 'file', 'content']) visit(value[key], depth + 1);
    }
    visit(values, 0);
    return files;
  }

  const proseTokens = new RegExp([
    /^[ \t]*(?<fence>`{3,}|~{3,})[^\n]*(?:\n|$)/,
    /(?<!`)(?<ticks>`+)(?!`)[\s\S]*?(?<!`)\k<ticks>(?!`)/,
    /(?<card>(?:<|&lt;)card\b[\s\S]*?(?:<|&lt;)\/card\s*(?:>|&gt;))/,
    /!?\[(?<label>[^\]\n]*)\]\((?<href>(?:https:\/\/chatgpt\.com)?\/library\?[^\s)]+|sandbox:\/mnt\/data\/[^)\n]+)\)/,
    /(?<![\w./:-])(?<bare>(?:https:\/\/chatgpt\.com)?\/library\?[^\s<>"'，。；）)\]]+)/,
  ].map(re => re.source).join('|'), 'gmi');

  function scanProse(text, role, files) {
    if (!/\/library\?|(?:<|&lt;)card\b|sandbox:\/mnt\/data\//i.test(text)) return text;
    let start = 0, output = '';
    proseTokens.lastIndex = 0;
    for (let m; (m = proseTokens.exec(text)); ) {
      const { fence, ticks, card, label, href, bare } = m.groups;
      if (fence) {
        const end = new RegExp('^[ \\t]*' + fence[0] + '{' + fence.length + ',}[ \\t]*$', 'gm');
        end.lastIndex = proseTokens.lastIndex;
        if (!end.test(text)) break;
        proseTokens.lastIndex = end.lastIndex;
        continue;
      }
      if (ticks) continue;
      let replacement;
      if (card) {
        if (role !== 'assistant' || !/\{#each\b/.test(card)) continue;
        replacement = '〔交互卡片，请在原会话查看〕';
      } else {
        const suffix = bare?.match(/[.,;:!?]+$/)?.[0] || '';
        const id = libraryId(href || bare.slice(0, bare.length - suffix.length)), path = sandboxPath(href);
        if (!id && !path) continue;
        const name = label && !/^(?:https?:|sandbox:|\/library)/i.test(label) ? label.trim() : path?.split('/').pop();
        files.push({ file_id: id, library_url: id && libraryUrl(id), sandbox_path: path, name });
        if (!id) continue;
        replacement = '[' + (name || '下载文件') + '](' + libraryUrl(id) + ')' + suffix;
      }
      output += text.slice(start, m.index) + replacement;
      start = proseTokens.lastIndex;
    }
    return output + text.slice(start);
  }

  function collectMedia(row, parts, files, visible, refs, conversationId, archive) {
    const groups = [];
    const imageName = /\.(?:png|jpe?g|webp|gif|avif|bmp|heic)$/i;
    const generic = name => !name || ['媒体', '未命名文件', '图片'].includes(name);
    function add(item, source, preview = false, attachment = false) {
      const fromLink = libraryId(source?.url) || libraryId(source?.download_url || source?.downloadUrl) ||
        libraryId(source?.library_url);
      const ids = [fromLink, source?.library_file_id, source?.libraryFileId, source?.file_id, source?.fileId,
        source?.asset_pointer, source?.assetPointer, source?.image_asset_pointer, source?.id]
        .filter(v => typeof v === 'string' && v.trim()).map(v => v.trim().replace(/^(?:file-service|sediment):\/\//, ''));
      const valid = ids.filter(id => fileIdPattern.test(id));
      const fileId = valid.find(id => id.startsWith('libfile_')) || valid[0];
      const downloadId = valid.find(id => /^file[_-]/.test(id));
      const path = sandboxPath(source?.sandbox_path || source?.url);
      if (libraryId(item.src) || sandboxPath(item.src)) delete item.src;
      if (fileId) Object.assign(item, { fileId, conversationId });
      if (downloadId && downloadId !== fileId) item.downloadId = downloadId;
      if (path) Object.assign(item, { sandboxPath: path, conversationId, messageId: source.messageId || row.id });
      if (fileId && (fromLink || fileId.startsWith('libfile_'))) item.libraryUrl = libraryUrl(fileId);
      const src = item.src;
      let group = groups.find(g => {
        if (fileId && g.item.fileId) {
          if (fileId.startsWith('libfile_') && g.item.fileId.startsWith('libfile_')) return fileId === g.item.fileId;
          return valid.some(id => g.ids.has(id));
        }
        return ids.some(id => g.ids.has(id)) || (src && g.item.src === src) || (path && g.item.sandboxPath === path);
      });
      if (!group && !generic(item.name)) {
        group = groups.find(g => g.item.name === item.name && (!ids.length || !g.ids.size) &&
          (!src || !g.item.src) && !(preview && g.preview));
      }
      if (!group && preview && item.kind === 'image') {
        group = groups.find(g => !g.preview && g.item.kind === 'image' && !g.item.src &&
          (generic(g.item.name) || generic(item.name)));
      }
      if (!group) {
        group = { ids: new Set(), item: { ...item } };
        groups.push(group);
      }
      for (const id of ids) group.ids.add(id);
      group.preview ||= preview;
      group.attachment ||= attachment;
      if ((generic(group.item.name) || (/\.\w+$/.test(item.name) && !/\.\w+$/.test(group.item.name))) &&
          !generic(item.name)) group.item.name = item.name;
      if (fileId) {
        if (!group.item.fileId || fileId.startsWith('libfile_')) group.item.fileId = fileId;
        group.item.conversationId = conversationId;
        if (item.downloadId) group.item.downloadId = item.downloadId;
      }
      if (item.libraryUrl) group.item.libraryUrl = item.libraryUrl;
      if (path && !group.item.sandboxPath) Object.assign(group.item, { sandboxPath: path, conversationId, messageId: item.messageId });
      if (src && (source?.download_url || source?.downloadUrl || !group.item.src)) group.item.src = src;
      if (item.generated) group.item.generated = true;
      if (item.kind === 'image') group.item.kind = 'image';
    }
    for (const [i, name] of (row.attachments || []).entries()) {
      const file = files[i];
      const image = /^image\//.test(file?.mime_type) || imageName.test(name);
      add({ kind: image ? 'image' : 'file', name, src: file?.download_url || file?.downloadUrl || file?.url }, file, false, true);
    }
    for (const part of parts) {
      const type = part?.content_type || part?.type;
      if (!isMedia(part)) continue;
      const src = part.download_url || part.downloadUrl || part.url || part.image_url?.url;
      add({ name: part.name || part.filename || part.file_name || part.alt || '媒体',
        kind: part.image_asset_pointer || /image/.test(type) ? 'image' : 'file', src, generated: !!(part.download_url || part.downloadUrl) }, part);
    }
    for (const ref of refs) {
      const name = [ref.name, ref.filename, ref.file_name, ref.title, ref.sandbox_path?.split('/').pop()]
        .find(v => typeof v === 'string' && v.trim() && !/^(?:https?:|sandbox:|data:|blob:)/i.test(v));
      const image = ref.image_asset_pointer || /image/.test(ref.content_type || ref.type || ref.mime_type) || imageName.test(name);
      add({ name: name || '媒体', kind: image ? 'image' : 'file', src: ref.download_url || ref.downloadUrl || ref.url,
        generated: true }, ref);
    }
    if (visible?.role === row.role) {
      for (const item of visible.media) add({ ...item }, libraryId(item.src) ? { url: item.src } : null, true);
    }
    const named = groups.some(({ item }) => !generic(item.name) &&
      (item.kind === 'image' || /\.(?:mp[34]|wav|mov|webm|ogg)$/i.test(item.name)));
    let anonymous = false;
    const media = [], names = new Set();
    for (const { item, attachment } of groups) {
      if (generic(item.name) && (item.fileId || item.sandboxPath)) {
        item.name = item.sandboxPath?.split('/').pop() || (item.libraryUrl ? '下载文件' : '媒体');
      }
      if (item.name === '媒体' && !item.fileId && !item.src && !item.sandboxPath) {
        if (named || anonymous) continue;
        anonymous = true;
      }
      // Only stable, unsigned file links belong in shareable documents.
      let url = item.libraryUrl;
      if (!url && typeof item.src === 'string') {
        try {
          const direct = new URL(item.src, location.origin);
          if (direct.origin === location.origin && !direct.username && !direct.password &&
              !direct.search && !direct.hash && /^\/(?:files|assets)\/[\w./-]+$/.test(direct.pathname)) url = direct.href;
        } catch { /* The archive records invalid download URLs. */ }
      }
      if (url || item.sandboxPath || item.generated || (item.src && attachment) || (!archive && item.fileId)) {
        item.refIndex = (row.fileRefs ??= []).push({ name: item.name, fileId: item.fileId, url }) - 1;
      }
      media.push(item);
      if (attachment || (item.kind !== 'image' && item.refIndex === undefined)) names.add(item.name);
    }
    if (archive && media.length) row.media = media;
    if (names.size) row.attachments = [...names];
    else delete row.attachments;
  }

  function fromPath(path, warnings, media, notes, conversationId) {
    const tools = [];
    const sources = new Map();
    let previous;
    function flushTools() {
      if (previous && tools.length) previous.refs.push(...tools.splice(0));
    }
    const messages = [], pending = [], seen = new Set();
    const unreadable = '有思考过程缺少可读取的文字。';
    const noReply = '有思考过程缺少对应的最终回复。';
    const interrupted = '有消息尚未生成完毕或已中断。';
    const streaming = '消息仍在流式生成，请等待完成后重新导出。';
    let missingThought = false;
    function flush() {
      if (!pending.length) return;
      const last = messages.at(-1);
      if (last?.role === 'assistant') {
        last.thinking = [last.thinking, ...pending].filter(Boolean).join('\n\n');
      } else {
        notes.add(noReply);
        messages.push({ role: 'assistant', id: 'thinking-' + messages.length,
          content: '〔未收到最终回复〕', thinking: pending.join('\n\n'), notes: [noReply] });
      }
      pending.length = 0;
    }
    for (const { key, message: m } of path) {
      const role = m.author?.role, meta = m.metadata || {}, c = m.content || {};
      if ((role === 'tool' || c.content_type === 'tool_result') && (!m.channel || m.channel === 'final') &&
          !meta.is_hidden && !meta.is_visually_hidden_from_conversation) {
        tools.push(...descriptors([c, meta, m.citations], m.id || key));
      }
      if (!visible(m)) continue;
      const live = meta.is_streaming === true || m.is_streaming === true;
      if (role === 'assistant' && thoughts.has(c.content_type)) {
        // A live recap may have no final message to carry its issue yet.
        if (live) warnings.add(streaming);
        const value = reasoning(c);
        if (value) pending.push(value);
        else { notes.add(unreadable); missingThought = true; }
        continue;
      }
      const rowNotes = new Set(), rowIssues = new Set();
      if (role === 'assistant' && missingThought) rowNotes.add(unreadable);
      missingThought = false;
      // A saved in_progress status alone does not prove a stream is active.
      if (live) rowIssues.add(streaming);
      else if (m.status && !['finished_successfully', 'completed'].includes(m.status)) rowNotes.add(interrupted);
      if (role === 'user') {
        flushTools();
        flush();
      }
      const parts = Array.isArray(c.parts) && c.parts.length ? c.parts : [c];
      const body = [];
      for (const part of parts) {
        if (role === 'assistant' && thoughts.has(part?.content_type || part?.type)) {
          const value = reasoning(part);
          if (value) pending.push(value);
          else rowNotes.add(unreadable);
        } else {
          body.push(partText(part, rowIssues));
        }
      }
      let content = body.join('\n').replace(/\r\n?/g, '\n');
      if (c.content_type === 'code' && c.parts?.length) content = codeBlock(content, c.language);
      const refs = descriptors([meta.content_references, meta.citations, c.citations, m.citations], m.id || key);
      if (role === 'assistant') refs.push(...tools.splice(0));
      content = scanProse(cleanText(content, role, meta.content_references), role, refs);
      const files = (Array.isArray(meta.attachments) ? meta.attachments : []).map(f => {
        const name = typeof f === 'string' ? f : f?.name || f?.filename || f?.file_name;
        return typeof name === 'string' && name ? name : '未命名文件';
      });
      if (!content.trim() && !files.length && !refs.length) {
        content = '〔本条消息没有可提取的正文〕';
        rowIssues.add('存在空正文，已保留消息位置。');
      }
      const row = { id: m.id || key, role, content };
      if (rowNotes.size) row.notes = [...rowNotes];
      if (rowIssues.size) row.issues = [...rowIssues];
      for (const note of rowNotes) notes.add(note);
      for (const issue of rowIssues) warnings.add(issue);
      if (typeof m.id === 'string' && m.id) identified.add(row);
      if (seen.has(row.id)) throw Error('主线中存在重复的消息 ID，已停止导出。');
      seen.add(row.id);
      if (files.length) row.attachments = files;
      previous = { parts, files: meta.attachments, refs };
      sources.set(row, previous);
      messages.push(row);
      if (role === 'assistant') flush();
    }
    flush();
    if (!messages.length) throw Error('没有读到消息，请等待会话加载完毕后重试。');
    flushTools();
    for (const [row, { parts, files, refs }] of sources) {
      collectMedia(row, parts, files, media?.get(row.id), refs, conversationId, !!media);
    }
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
    const title = tidyTitle(doc.title) || tidyTitle(document.title) || target.id;
    const media = options.archive ? visibleMedia() : null;
    const warnings = new Set(), notes = new Set();
    const messages = fromPath(path, warnings, media, notes, target.id);
    const result = { source: 'api', title, messages };
    if (selected) result.branchLabel = selected.label;
    if (branchMode === 'all') {
      result.branches = branches.map(b => ({
        ...metadata(b), messages: b.isCurrent ? messages : fromPath(b.path, warnings, media, notes, target.id),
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
          const rows = fromPath(parentRows, warnings, media, notes, id);
          const name = tidyTitle(parent.title) || id;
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
    return { ...result, partial: warnings.size > 0, issues: [...warnings], notes: [...notes], warnings: [...warnings, ...notes] };
  }

  // Use the already selected DOM rows. Do not read the API conversation or
  // reinterpret DOM indices against a different branch.
  function prepareDOM(data, target, archive) {
    data.title = tidyTitle(data.title) || target.id;
    for (const row of data.messages) {
      const refs = [];
      row.content = scanProse(row.content, row.role, refs);
      if (refs.length || row.media?.some(item => libraryId(item.src))) {
        collectMedia(row, [], [], row.media && row, refs, target.id, archive);
      }
    }
    return data;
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
    const { snapshot } = options;
    if (snapshot) {
      prepareDOM(snapshot, target, options.archive);
      if (!options.archive || !snapshot.messages.some(row => row.media?.some(m => m.fileId || m.sandboxPath))) return snapshot;
    }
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
        // Pass a request capability to this ZIP task, never credentials to
        // conversation data, storage, output pages or the service worker.
        if (options.archive) options.bindFileFetch?.(async (url, init) => {
          checkPage();
          const u = new URL(url);
          const authenticated = u.origin === location.origin &&
            /^\/backend-api\/(?:files\/(?:[\w-]+\/download|download\/[\w-]+)$|conversation\/[\w-]+\/interpreter\/download$)/.test(u.pathname);
          const response = await fetch(url, authenticated ? { ...init, headers } : init);
          checkPage();
          return response;
        });
        if (snapshot) return snapshot;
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
    if (snapshot) return snapshot;
    if (inspectOnly || branchMode !== 'current' || traceUpstream) {
      throw Error('分支和上游追溯需要可用的会话接口，请检查登录状态后重试。');
    }
    await progress('正在读取当前页面可见的消息…');
    checkPage();
    const warnings = new Set(['本次通过页面 DOM 降级导出，超长会话建议核对首尾']);
    const messages = readMessages(document,
      '[data-message-author-role],[data-turn="user"],[data-turn="assistant"],[data-testid^="conversation-turn-"]',
      warnings);
    return prepareDOM({ source: 'dom', title: document.title, messages, partial: true,
      issues: [...warnings], notes: [], warnings: [...warnings] }, target, options.archive);
  };
})();
