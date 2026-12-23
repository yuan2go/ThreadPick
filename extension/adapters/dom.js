// Classic scripts share the extension's isolated world across executeScript calls.
// Keep the standalone bookmark (scan.js) independent of these files.
globalThis.threadPickDOM = (() => {
  const hidden = '[hidden],[aria-hidden="true"],.sr-only,.cdk-visually-hidden,[inert],' +
    '[data-message-author-role="system"],[data-message-author-role="tool"],[data-channel="analysis"]';
  const controls = 'button,[role="button"]';
  const queryBody = 'user-query,user-query-content,.user-query-container,.user-query,.user-message,.query-text,' +
    '.query-text-line,[data-role="user"],[data-message-author-role="user"],[data-turn="user"],' +
    '[data-author="user"],[data-sender="user"]';
  const action = text =>
    /^(?:复制|编辑|朗读|点赞|点踩|重试|更多|分享|展开|收起|折叠|显示更多|显示更少)(?:代码|消息|提示词|问题|全文|内容|选项)?$/.test(text) ||
    /^(?:copy|edit|read aloud|like|dislike|retry|more|share|expand|collapse|show more|show less)(?: (?:prompt|message|text|options|code))?$/i.test(text);
  const queryAction = node => node.matches(controls) && !node.matches(queryBody) && !node.querySelector(queryBody) &&
    /^(复制|编辑|更多|朗读|点赞|点踩|copy\b|edit\b|more\b|read aloud\b|like\b|dislike\b)/i.test((node.getAttribute('aria-label') || '').trim());
  const fileCard = '[data-testid*="file"]:not([data-testid*="profile"]),[data-testid*="attachment"],.file-preview,.attachment-chip,.file-chip,.image-chip,.file-card,.attachment-card,' +
    'file-chip,attachment-chip,file-card,uploaded-file,[data-file-name],a[download]';
  const canvasSelector = 'canvas-editor,[data-canvas],.canvas-content,[data-testid="canvas"],immersive-editor';
  const noise = '[role="toolbar"],nav,form,textarea,script,style,svg,mat-icon,.material-icons,.material-symbols-outlined,' +
    '[data-testid="message-actions"],.response-actions,.code-block-decoration,.code-block-header';
  const thinking = 'model-thoughts,thinking-panel,thoughts-panel,[data-thinking],.thinking,.thoughts,' +
    'code-execution,.code-execution,tool-execution,tool-result,.tool-execution,.tool-result,' +
    '[data-testid*="code-execution"],[data-testid*="tool-result"],' +
    '.thinking-content,.thoughts-content,[data-testid*="thinking"],[data-testid*="reasoning"]';
  // Gemini skips painting offscreen prompts, including the entire question
  // subtree. Ignore inherited visibility only when reading those prompts;
  // display:none and the explicit hidden/aria/inert filters still apply.
  const deferredQuery = 'user-query,user-query-content,span.user-query-container';
  function invisible(node, deferred = false) {
    const style = getComputedStyle(node);
    return style.display === 'none' || (!deferred && style.visibility === 'hidden') || style.visibility === 'collapse';
  }

  function bareLink(n, label) {
    const visible = label.trim().replace(/\/$/, ''), href = n.href.replace(/\/$/, '');
    return visible === href || 'https://' + visible === href;
  }

  function link(n, label, citation = false) {
    const fallback = label.replace(/[[\]]/g, '\\$&');
    if (!n.hasAttribute('href') || !/^https?:$/.test(n.protocol)) return fallback;
    const url = new URL(n.href);
    const sensitive = /^(?:sig|signature|token|access_token|id_token|auth|key|api_key|x-amz-signature|x-goog-signature)$/i;
    const bare = bareLink(n, label);
    if (url.username || url.password || /^(?:files\.oaiusercontent\.com|.*\.blob\.core\.windows\.net)$/i.test(url.hostname) ||
        [url.searchParams, new URLSearchParams(url.hash.slice(1))].some(params =>
          Array.from(params.keys()).some(key => sensitive.test(key)))) {
      if (citation) return '';
      return bare || /https?:\/\//i.test(label) ? '〔临时链接〕' : fallback;
    }
    if (n.getAttribute('href').trim().startsWith('#')) return fallback;
    if (bare && !citation) return label;
    return '[' + (bare ? url.hostname : fallback || url.href) + '](' + url.href.replace(/\(/g, '%28').replace(/\)/g, '%29') + ')';
  }
  function ticks(s, min) {
    let size = min;
    for (const match of s.matchAll(/`+/g)) size = Math.max(size, match[0].length + 1);
    return '`'.repeat(size);
  }

  function codeBlock(value, language = '') {
    const text = value.replace(/\r\n?/g, '\n'), fence = ticks(text, 3);
    const lang = String(language).trim().match(/^[\w.+#-]+/)?.[0] || '';
    return fence + lang + '\n' + text + (text.endsWith('\n') ? '' : '\n') + fence;
  }

  function code(node, warnings) {
    const code = node.querySelector('code,.cm-content') || node.querySelector('pre') || node;
    const wrapper = node.closest('code-block,.code-block,[data-language]') || node;
    const language = code.dataset.language || node.dataset.language || wrapper.dataset.language ||
      (code.className + ' ' + node.className).match(/(?:lang|language)-([\w.+#-]+)/i)?.[1] ||
      wrapper.querySelector('.code-block-decoration span,.language,.code-language')?.textContent ||
      wrapper.querySelector('.code-block-decoration')?.textContent;
    function raw(n) {
      if (n.nodeType === 3) return n.nodeValue;
      if (n.nodeType !== 1 || n.matches(controls + ',' + noise + ',' + hidden + ',.code-language,.language')) return '';
      if (n.localName === 'br') return '\n';
      return Array.from(n.childNodes, raw).join('');
    }
    if (code.querySelector('.cm-gap')) warnings.add('部分代码行尚未加载。');
    const lines = code.querySelectorAll('.cm-line');
    return codeBlock(lines.length ? Array.from(lines, raw).join('\n') : raw(code), language);
  }

  const filename = /[^\\/:*?"<>|\r\n]+\.(?:pdf|png|jpe?g|webp|gif|zip|md|txt|csv|docx?|xlsx?|html?|json|pptx?|py|js|ts|svg)\b/i;
  function title(value, fallback) {
    return (value || '').replace(/(?:https?:|blob:|data:)\S+/gi, '').replace(/[<>[\]\r\n]/g, '')
      .trim().slice(0, 140) || fallback;
  }

  function canvasText(n) {
    const text = n.querySelector('textarea')?.value || n.innerText || n.textContent;
    if (!text.trim()) return null;
    const name = title(n.dataset.filename || n.title, 'Canvas') + '.txt';
    return { kind: 'canvas', name, text };
  }

  function canvasPanels() {
    const nodes = Array.from(document.querySelectorAll(canvasSelector));
    return nodes.filter(n => !n.closest(hidden + ',' + thinking +
      ',user-query,model-response,message-content,[data-message-id],[data-message-author-role],[data-turn],[data-role]') &&
      !n.parentElement?.closest(canvasSelector) && n.getClientRects().length && !invisible(n))
      .map(canvasText).filter(Boolean);
  }

  // Follow the rendered tree once, including assigned light children of open roots.
  const parentOf = n => n.assignedSlot || n.parentElement || n.getRootNode().host;
  function renderedChildren(n) {
    if (n.localName === 'slot') return n.assignedNodes({ flatten: true });
    return (n.shadowRoot || n).childNodes;
  }

  function markdown(root, warnings, excluded = new Set(), media = [], attachments = [], chips) {
    const query = roleOf(root) === 'user' && (root.matches(queryBody) || !!root.querySelector(queryBody));
    const deferred = query && root.matches(deferredQuery);
    function image(img, fallback) {
      if (img.closest('[class*="avatar" i],[data-testid*="avatar" i]') ||
          /avatar|profile picture|头像/i.test(img.alt)) return '';
      const src = img.currentSrc || (img.getAttribute('src') ? img.src : '') || img.dataset.src;
      const file = src && !/^(?:data|blob):/.test(src) && src.split('?')[0].split('/').at(-1).slice(0, 160).match(filename)?.[0];
      const name = title(img.alt || fallback || file, '图片');
      media.push({ kind: 'image', name, src });
      return '〔图片 · ' + name + '〕';
    }
    function card(n) {
      chips?.add(n);
      const chip = n.matches(fileCard) ? n : n.querySelector(fileCard);
      const anchor = n.closest('a[href]') || n.querySelector('a[href]');
      const raw = chip?.dataset.fileName || anchor?.download || n.getAttribute('aria-label') ||
        n.title || n.textContent;
      const file = raw.slice(0, 300).match(filename)?.[0] || n.textContent.slice(0, 300).match(filename)?.[0];
      const images = Array.from(n.querySelectorAll('img'), img => image(img, file)).join('');
      if (images && (!file || /\.(png|jpe?g|gif|webp)$/i.test(file))) return images;
      if (chip || file) {
        const name = title(file || raw, '未命名附件');
        const src = anchor?.href || chip?.dataset.url || n.dataset.url || n.dataset.downloadUrl;
        attachments.push(name);
        media.push({ kind: 'file', name, src });
      }
      return images;
    }
    const children = n => Array.from(renderedChildren(n), walk).join('');
    const block = s => s.trim() ? '\n\n' + s.trim() + '\n\n' : '';
    function walk(n) {
      if (n.nodeType === 3) {
        // Ignore markup whitespace between wrappers, never indentation inside a line.
        if (query && !n.nodeValue.trim() && (n.previousSibling?.matches?.('p,.query-text-line') ||
            n.nextSibling?.matches?.('p,.query-text-line'))) return '';
        // Pasted fences may span many sibling elements. Escape prose after joining.
        return query ? n.nodeValue : escapeText(n.nodeValue);
      }
      if (n.nodeType !== 1 || excluded.has(n) || n.matches(noise) ||
          (n !== root && n.matches(thinking) && !root.matches(thinking)) ||
          (n !== root && (n.matches(hidden) || invisible(n, deferred || (query && !!n.closest(deferredQuery)))))) return '';
      const tag = n.localName;
      if (query && queryAction(n)) return '';
      if (n.matches(canvasSelector)) {
        const item = canvasText(n);
        if (item) {
          media.push(item);
          attachments.push(item.name);
          return '';
        }
      }
      if (tag === 'canvas') {
        let src;
        try { src = n.toDataURL('image/png'); } catch { /* Tainted canvas. */ }
        media.push({ kind: 'image', name: 'Canvas.png', src });
        return '〔图片 · Canvas.png〕';
      }
      if (tag === 'img') return image(n);
      if (query && n.matches('.file-preview-container')) {
        // Gemini renders file labels and preview controls alongside .query-content.
        // Collect each chip once without treating the preview text as the prompt.
        chips?.add(n);
        const before = media.length;
        children(n);
        if (before === media.length && !n.querySelector(fileCard) && filename.test(n.textContent)) card(n);
        return '';
      }
      if (n.matches(fileCard) ||
          (tag === 'a' && !bareLink(n, n.textContent) && !/^https?:\/\//i.test(n.textContent.trim()) &&
           filename.test(n.textContent.slice(0, 300)) && /^(?:data:|blob:|https?:)/.test(n.href))) return card(n);
      if (n.matches(controls)) {
        if (!query) return card(n);
        // A clickable query may contain both the prompt and separate file chips.
        const text = n.textContent.trim();
        if (!n.matches(queryBody) && !n.querySelector(queryBody)) {
          const label = n.getAttribute('aria-label') || n.title;
          if (action(text) || (action(label) && !n.querySelector('img') &&
              !/展开|收起|折叠|expand|collapse/i.test(label))) return '';
          const file = filename.exec(text.slice(0, 300))?.[0];
          const fileButton = filename.test(label.slice(0, 300)) ||
            (file && (n.dataset.url || n.dataset.downloadUrl ||
              (tag === 'button' && file === text && !/\s/.test(text) && !n.querySelector('p,span'))));
          if (fileButton && !n.querySelector(fileCard)) return card(n);
        }
      }
      if (query && tag === 'span' && /^(展开|折叠|收起|显示更多|显示更少|show more|show less|expand|collapse)$/i.test(n.textContent.trim()) &&
          !n.closest('.query-text,.query-text-line') && n.parentElement?.matches(controls) &&
          n.parentElement.querySelector('.query-text,.query-text-line')) return '';
      if (n.matches('.katex-display,.katex,math,[data-math],math-block,math-inline')) {
        const tex = n.querySelector('annotation[encoding="application/x-tex"]')?.textContent ||
          n.dataset.math || n.querySelector('[data-math]')?.dataset.math;
        if (tex) return n.matches('.katex-display,[display="block"],math-block') ?
          block('$$\n' + tex.trim() + '\n$$') : '$' + tex.trim() + '$';
        warnings.add('部分公式缺少 TeX 原文。');
        return (n.querySelector('.katex-html') || n).textContent;
      }
      if (n.matches('pre,code-block,.cm-content')) return block(code(n, warnings));
      if (tag === 'br') return query ? '\n' : '  \n';
      if (tag === 'hr') return block('---');
      if (tag === 'code') {
        const s = n.textContent, f = ticks(s, 1), pad = /^[` ]|[` ]$/.test(s) ? ' ' : '';
        return f + pad + s + pad + f;
      }
      if (tag === 'table') {
        const rows = Array.from(n.rows, row => Array.from(row.cells, cell =>
          children(cell).trim().replace(/\n+/g, '<br>').replace(/\|/g, '\\|')));
        if (!rows.length) return '';
        const width = Math.max(...rows.map(r => r.length));
        if (!n.querySelector('th')) rows.unshift([]);
        rows.splice(1, 0, Array(width).fill('---'));
        return block(rows.map(r => '| ' + Array.from({ length: width }, (_, i) => r[i] || '').join(' | ') + ' |').join('\n'));
      }
      if (tag === 'ul' || tag === 'ol') {
        let start = n.start;
        return block(Array.from(n.children).filter(li => li.localName === 'li').map(li => {
          const marker = tag === 'ul' ? '- ' : start++ + '. ';
          return marker + children(li).trim().replace(/\n/g, '\n' + ' '.repeat(marker.length));
        }).join('\n'));
      }
      const text = children(n), s = text.trim();
      if (query && n.matches('p,.query-text-line')) return text.endsWith('\n') ? text : text + '\n';
      if (tag === 'a') return link(n, s);
      if (/^h[1-6]$/.test(tag)) return block('#'.repeat(+tag[1]) + ' ' + s);
      if (tag === 'strong' || tag === 'b') return '**' + s + '**';
      if (tag === 'em' || tag === 'i') return '*' + s + '*';
      if (tag === 'blockquote') return block('> ' + s.replace(/\n/g, '\n> '));
      return n.matches('div,p,section,article,message-content,.query-text-line') ? block(text) : text;
    }
    // Collapse spacing introduced by nested blocks, preserving blank lines inside fences.
    let fence = '', blank = false;
    const lines = [];
    for (let line of walk(root).trim().split('\n')) {
      if (fence) {
        if (line.trim() === fence) {
          fence = '';
          line = line.trim();
        }
        lines.push(line);
        continue;
      }
      if (query) line = escapeText(listLine.test(line) ? line.trimEnd() : line.trim());
      fence = line.match(/^\s*(`{3,}|~{3,})/)?.[1] || '';
      if (!blank || line.trim()) lines.push(line);
      blank = !line.trim();
    }
    return lines.join('\n');
  }

  const escapeText = text => text.replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const listLine = /^\s+(?:[-*+]|\d+[.)])\s+/;

  function fallbackPrompt(node, media, attachments, chips) {
    const skip = hidden + ',' + thinking + ',svg,mat-icon,.material-icons,.material-symbols-outlined,script,style,template,textarea,input,nav,aside,' +
      '[data-testid="message-actions"],.response-actions';
    const deferred = node.matches(deferredQuery);
    const clean = value => escapeText(value.replace(/\s+/g, ' ').trim());
    const mediaSelector = fileCard + ',img';
    const toolbar = '[role="toolbar"]:not(.user-query-container,.query-content,.query-text,.query-text-line)';
    if (deferred && node.textContent.trim() && !node.shadowRoot && !node.querySelector('slot,a[href],' + toolbar)) {
      const originals = [...node.querySelectorAll('*')];
      if (!originals.some(el => el.shadowRoot)) {
        // Inert document: cloning cannot trigger custom elements or page requests.
        const clone = document.implementation.createHTMLDocument('').importNode(node, true);
        clone.querySelectorAll('*').forEach((el, i) => {
          const source = originals[i];
          if (!clone.contains(el)) return;
          if (chips.has(source) || source.matches(skip) || invisible(source, true) || queryAction(source) ||
              (source.matches(controls) && !source.matches(queryBody) && !source.querySelector(queryBody) &&
               (action(source.getAttribute('aria-label') || source.title) || action(source.textContent.trim())))) {
            el.remove();
          } else if (source.matches(mediaSelector)) {
            // A toolbar may have hidden a chip from the Markdown pass.
            markdown(source, new Set(), new Set(), media, attachments);
            el.remove();
          } else if (el.localName === 'br') el.replaceWith(' ');
          else if (el.matches('p,div,.query-text-line')) el.after(' ');
        });
        return clean(clone.textContent);
      }
    }
    // Preserve slots, links and file cards without exposing unassigned light DOM.
    function text(el) {
      if (el.nodeType === 3) return el.nodeValue;
      if (el.nodeType !== 1 || el.matches(skip) || invisible(el, deferred || !!el.closest(deferredQuery))) return '';
      if (chips.has(el) || queryAction(el)) return '';
      if (el.localName === 'br') return '\n';
      // File cards can live inside a toolbar excluded by the normal Markdown pass.
      if (el.matches(mediaSelector)) return markdown(el, new Set(), new Set(), media, attachments);
      if (el.matches(toolbar)) {
        return Array.from(renderedChildren(el)).filter(child => child.nodeType === 1 &&
          (child.shadowRoot || child.localName.includes('-') || child.matches(queryBody + ',' + fileCard +
            ',slot,img,a[href],.collapsed-text,.expandable-text') || child.querySelector(queryBody + ',' + fileCard))).map(text).join('');
      }
      const value = Array.from(renderedChildren(el), text).join('');
      if (el.matches(controls) && !el.matches(queryBody) && !el.querySelector(queryBody) &&
          (action(el.getAttribute('aria-label') || el.title) || action(value.trim()))) return '';
      if (el.matches('a[href]') && link(el, value.trim()) === '〔临时链接〕') return '〔临时链接〕';
      return el.matches('p,.query-text-line') ? value + '\n' : value;
    }
    return clean(text(node));
  }

  function roleOf(n) {
    const role = n.dataset.messageAuthorRole || n.dataset.turn || n.dataset.role || n.dataset.author || n.dataset.sender;
    if (role === 'model' || role === 'assistant') return 'assistant';
    if (role === 'user') return 'user';
    if (role === 'system' || role === 'tool') return '';
    if (n.matches(queryBody)) return 'user';
    if (n.matches('model-response,.model-response,.assistant-message,message-content,.response-content')) return 'assistant';
    return '';
  }

  function messageNodes(root, selector, composed = false) {
    const result = [];
    const skip = hidden + ',nav,aside,' + thinking;
    // The same ancestor can hide painting for a question and suppress an
    // unrelated branch. Cache those decisions separately.
    const regular = new Map(), deferred = new Map();
    function suppressed(n, cache = n.matches(deferredQuery) ? deferred : regular) {
      if (!n) return false;
      if (!cache.has(n)) cache.set(n, n.matches(skip) || invisible(n, cache === deferred) || suppressed(parentOf(n), cache));
      return cache.get(n);
    }
    function visit(node) {
      if (node.nodeType !== 1 || node.matches(skip)) return;
      if (node.matches(selector) && roleOf(node)) {
        // Some layouts use message-content for both sides of a turn.
        const wrapper = node.matches('message-content,.response-content,.conversation-container') &&
          (node.shadowRoot || node).querySelector(queryBody);
        if (!wrapper) {
          if (!suppressed(node)) result.push(node);
          return;
        }
      }
      for (const child of renderedChildren(node)) visit(child);
    }
    if (composed) {
      for (const child of renderedChildren(root)) visit(child);
      return result;
    }
    for (const node of root.querySelectorAll(selector)) {
      if (result.at(-1)?.contains(node) || node.closest(skip) || suppressed(node)) continue;
      if (!['user', 'assistant'].includes(roleOf(node))) continue;
      result.push(node);
    }
    return result;
  }

  const geminiSelector = queryBody + ',model-response,message-content,[data-message-id],[data-message-author-role],' +
    '.model-response,.assistant-message,.response-content,[data-turn="assistant"],[data-role="model"],[data-role="assistant"]';
  function messageId(node, role, keepShells) {
    let id = node.dataset.messageId || node.querySelector('[data-message-id]')?.dataset.messageId ||
      node.closest('[data-message-id]')?.dataset.messageId || node.id;
    if (keepShells && !id) {
      for (let el = node; el; el = parentOf(el)) {
        const key = el.dataset.turnId || el.dataset.queryId || el.dataset.responseId || el.dataset.messageUuid ||
          (el.matches('.conversation-container') && (el.id || el.dataset.id));
        if (key) { id = role + '-' + key; break; }
        if (el.matches('.conversation-container,main,[role="main"]')) break;
      }
    }
    return id;
  }

  function readNodes(nodes, warnings, keepShells = false) {
    const messages = [];
    for (const node of nodes) {
      const role = roleOf(node);
      const thoughtNodes = new Set(role === 'assistant' ? node.querySelectorAll(thinking) : []);
      for (const summary of role === 'assistant' ? node.querySelectorAll('details > summary') : []) {
        if (/思考过程|思考中|show thinking|thoughts?|reasoning|代码执行|执行代码|工具调用|运行结果|code execution|tool (?:call|result)|ran code/i.test(summary.textContent)) {
          thoughtNodes.add(summary.parentElement);
        }
      }
      const thought = Array.from(thoughtNodes)
        .filter(n => !Array.from(thoughtNodes).some(p => p !== n && p.contains(n)))
        .map(n => markdown(n, warnings, new Set(n.querySelectorAll('summary')))).filter(Boolean).join('\n\n');
      // Track the exact nodes, not filenames. A second pass must not duplicate
      // a chip or merge two distinct uploads with the same name.
      const media = [], attachments = [], chips = new Set();
      let content = markdown(node, warnings, thoughtNodes, media, attachments, chips);
      if (!content && role === 'user' && (node.matches(queryBody) || node.querySelector(queryBody))) {
        content = fallbackPrompt(node, media, attachments, chips);
      }
      const empty = !content && !thought && !attachments.length && !media.length;
      if (empty && !keepShells) {
        warnings.add('页面中存在未加载的消息，请核对原文。');
        continue;
      }
      const id = messageId(node, role, keepShells);
      messages.push({ id, role, content, ...(empty && { pending: true }), ...(attachments.length && { attachments }),
        ...(media.length && { media }), ...(thought && { thinking: thought }) });
    }
    return messages;
  }
  function assignIds(messages) {
    messages.forEach((m, index) => { if (!m.id) m.id = 'dom-' + (index + 1); });
    return messages;
  }
  function readMessages(root, selector, warnings) {
    return assignIds(readNodes(messageNodes(root, selector), warnings));
  }
  return { codeBlock, link, roleOf, parentOf, queryBody, fileCard, geminiSelector, messageId, messageNodes, readNodes, assignIds, readMessages, canvasPanels };
})();
