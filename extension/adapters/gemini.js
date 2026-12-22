// Gemini can replace a fixed-size window while keeping the same count and height.
// Keep plain message snapshots, never detached DOM subtrees or position-based IDs.
// Popup launches can re-inject this script. Keep a single isolated-world instance.
globalThis.threadPickGemini ??= (() => {
  const { messageNodes, readNodes, assignIds } = globalThis.threadPickDOM;
  const selector = 'user-query,user-query-content,model-response,message-content,[data-message-id],[data-message-author-role],' +
    '.user-query,.model-response,.user-message,.assistant-message,.query-text,.response-content,' +
    '[data-role="user"],[data-role="model"],[data-role="assistant"]';
  const loading = '[aria-busy="true"],[role="progressbar"],mat-spinner,mat-progress-spinner,' +
    '.loading,.loading-indicator,[data-loading="true"]';
  const maxRounds = 200, maxDuration = 180000, maxIdleBusy = 40, cacheTTL = 60000;
  function waitForPage(root, scroller, deadline, signal, scroll) {
    return new Promise((resolve, reject) => {
      let timer, height = scroller.scrollHeight;
      const limit = Math.min(deadline, Date.now() + 800);
      const observer = new MutationObserver(records => {
        const resized = height !== scroller.scrollHeight;
        height = scroller.scrollHeight;
        if (resized || records.some(record => Array.from(record.addedNodes).some(node =>
          node.nodeType === 1 && (node.matches(selector) || node.querySelector(selector))))) {
          schedule(180);
        }
      });
      function schedule(ms) {
        clearTimeout(timer);
        timer = setTimeout(finish, Math.min(ms, Math.max(0, limit - Date.now())));
      }
      function cleanup() {
        clearTimeout(timer);
        observer.disconnect();
        signal?.removeEventListener('abort', cancel);
      }
      function finish() {
        cleanup();
        resolve();
      }
      function cancel() {
        cleanup();
        reject(new DOMException('已停止导出', 'AbortError'));
      }
      if (signal?.aborted) return cancel();
      signal?.addEventListener('abort', cancel, { once: true });
      // Observe before scrolling so synchronous prepends are also debounced.
      observer.observe(root, { childList: true, subtree: true, characterData: true, attributes: true,
        attributeFilter: ['style', 'class', 'aria-busy', 'data-loading'] });
      try {
        scroll();
        schedule(height === scroller.scrollHeight ? 350 : 180);
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }
  const same = (a, b) => a.role === b.role && a.id === b.id &&
    a.content === b.content && a.thinking === b.thinking &&
    JSON.stringify(a.attachments) === JSON.stringify(b.attachments);
  const equal = (a, b) => a.length === b.length && a.every((m, i) => same(m, b[i]));

  function positions(rows) {
    const result = new Map();
    rows.forEach((m, i) => {
      const key = m.role + (m.id ? ':id:' + m.id : ':text:' + m.content);
      result.set(key, result.has(key) ? -1 : i);
    });
    return result;
  }

  function merge(history, page) {
    if (!history.length) return page;
    // Only align a window on an unambiguous anchor. Check every overlapping row,
    // including repeated questions. A gap or a branch change cannot be inferred.
    const old = positions(history);
    let start, hasId = false;
    for (const [key, index] of positions(page)) {
      const previous = old.get(key);
      if (index < 0 || !(previous >= 0)) continue;
      if (start !== undefined && start !== previous - index) {
        throw Error('Gemini 消息顺序发生变化，请等待回复完成后重新导出。');
      }
      start = previous - index;
      if (page[index].id) hasId = true;
    }
    if (start === undefined) {
      // A growing non-virtual list may consist entirely of identical prompts.
      if (page.length > history.length && equal(page.slice(-history.length), history)) return page;
      throw Error('Gemini 历史消息缺少可靠的重叠位置，无法确认是否漏导。请重新加载会话后重试。');
    }
    const overlap = Math.min(page.length, history.length - start) - Math.max(0, -start);
    if (!hasId && overlap < 2 && page.length > overlap && history.length > overlap) {
      throw Error('Gemini 仅找到一条无 ID 的重叠消息，无法确认是否漏导。请重新加载会话后重试。');
    }
    for (let i = Math.max(0, -start); i < page.length && start + i < history.length; i++) {
      if (!same(history[start + i], page[i])) {
        throw Error('Gemini 消息内容发生变化，请等待加载完成后重试。');
      }
    }
    return [...history.slice(0, Math.max(0, start)), ...page, ...history.slice(start + page.length)];
  }

  function container(nodes) {
    for (let n = nodes[0].parentElement; n; n = n.parentElement) {
      if (n.scrollHeight > n.clientHeight && n.contains(nodes.at(-1)) &&
          !/^(hidden|clip|visible)$/.test(getComputedStyle(n).overflowY)) return n;
    }
    return document.scrollingElement || document.documentElement;
  }

  function busy(nodes) {
    let region = nodes[0].parentElement;
    while (!region.contains(nodes.at(-1))) region = region.parentElement;
    const indicators = Array.from(region.querySelectorAll(loading));
    if (region.matches(loading)) indicators.push(region);
    return indicators.some(n => {
      if (n.closest('[hidden],[inert],[aria-hidden="true"],nav,aside,header,footer,form,textarea,' +
          '[role="navigation"],[role="complementary"],[role="toolbar"],[role="textbox"],[contenteditable="true"]')) return false;
      const rect = n.getBoundingClientRect();
      if ((!rect.width && !rect.height) || (n.matches('[role="progressbar"]') && rect.height <= 3)) return false;
      // A footer spinner after the final message is unrelated to loading older turns.
      if (!nodes.at(-1).contains(n) && (nodes.at(-1).compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
      for (let el = n; el; el = el.parentElement) {
        const style = getComputedStyle(el);
        if (style.display === 'none' || /hidden|collapse/.test(style.visibility) ||
            style.opacity === '0' || style.position === 'fixed') return false;
      }
      return true;
    });
  }

  function hasSpacer(edge, scroller, viewport, bottom = false) {
    for (let node = edge; node && node !== scroller; node = node.parentElement) {
      const spacer = bottom ? node.nextElementSibling : node.previousElementSibling;
      if (spacer && spacer.getBoundingClientRect().height > viewport &&
          (!spacer.textContent.trim() || spacer.matches('[aria-hidden="true"],[class*="spacer" i]'))) return true;
      const style = getComputedStyle(node);
      if (parseFloat(bottom ? style.paddingBottom : style.paddingTop) > viewport ||
          node.matches('.cdk-virtual-scroll-content-wrapper,cdk-virtual-scroll-viewport')) return true;
      if (globalThis.DOMMatrixReadOnly && style.transform && style.transform !== 'none' &&
          Math.abs(new DOMMatrixReadOnly(style.transform).m42) > viewport) return true;
    }
    return false;
  }

  let snapshot;
  function clearCache() {
    snapshot = undefined;
  }
  function remember(url, thinking, history, windows) {
    const expiry = AbortSignal.timeout(cacheTTL);
    snapshot = { url, thinking, history, windows, expiry, expires: Date.now() + cacheTTL };
    expiry.addEventListener('abort', () => {
      if (snapshot?.expiry === expiry) clearCache();
    }, { once: true });
  }
  function matchesWindow(saved, page) {
    return equal(saved, page) && page.every((row, i) =>
      JSON.stringify(row.media) === JSON.stringify(saved[i].media));
  }
  // Use plain data only. Export filters delete fields, and ZIP adds assets to rows.
  function result(messages, warnings) {
    const copy = messages.map(row => ({ ...row,
      ...(row.attachments && { attachments: [...row.attachments] }),
      ...(row.media && { media: row.media.map(item => ({ ...item })) }),
    }));
    return { source: 'dom', title: document.title, messages: assignIds(copy),
      partial: warnings.size > 0, warnings: [...warnings] };
  }

  async function capture(target, progress, current = () =>
    location.origin + location.pathname.replace(/\/$/, '') === target.url, { signal, includeThinking } = {}) {
    signal?.throwIfAborted();
    if (!current()) throw Error('会话已切换，请重新打开扩展。');
    const deadline = Date.now() + maxDuration;
    const root = document.querySelector('main,[role="main"]') || document;
    const nodes = () => messageNodes(root, selector);
    const initial = nodes();
    if (!initial.length) {
      clearCache();
      throw Error('未找到 Gemini 消息，请等待会话加载完毕。');
    }
    const warnings = new Set();
    const read = list => {
      const rows = readNodes(list, warnings);
      if (includeThinking === false) for (const row of rows) delete row.thinking;
      return rows;
    };
    const startPage = read(initial);
    let page = startPage, history = page;
    let loadingHistory = busy(initial);
    // Compare every mounted row (including same-length edits and changed URLs).
    if (snapshot && snapshot.url === target.url && snapshot.thinking === includeThinking &&
        Date.now() < snapshot.expires && !warnings.size && !loadingHistory &&
        snapshot.windows.some(saved => matchesWindow(saved, page))) {
      return result(snapshot.history, warnings);
    }
    clearCache();
    const scroller = container(initial);
    const top = scroller.scrollTop, viewport = scroller.clientHeight;
    const viewTop = () => scroller === document.scrollingElement ? 0 : scroller.getBoundingClientRect().top;
    const anchor = initial.find(n => n.getBoundingClientRect().bottom > viewTop()) || initial[0];
    const y = anchor.getBoundingClientRect().top;
    let height = scroller.scrollHeight, stable = 0;
    let virtual = false, idleBusy = 0;
    let first = initial[0], last = initial.at(-1);
    // If the viewport has virtual spacers, walk with overlap instead of jumping over unseen rows.
    const bottomGap = () => height - scroller.scrollTop - (last.getBoundingClientRect().bottom - viewTop());
    let descending = last.getClientRects().length && bottomGap() > viewport && hasSpacer(last, scroller, viewport, true);
    try {
      for (let round = 1; round <= maxRounds && stable < 3 && Date.now() < deadline; round++) {
        signal?.throwIfAborted();
        if (!current()) throw Error('会话已切换，请重新打开扩展。');
        await progress('正在滚动加载 Gemini 历史消息… 第 ' + round + ' 次，已找到 ' + history.length + ' 条');
        const step = Math.max(1, Math.floor(viewport * 0.75));
        const gap = scroller.scrollTop + first.getBoundingClientRect().top - viewTop();
        if (descending && (bottomGap() <= viewport || scroller.scrollTop + viewport >= height - 1)) descending = false;
        if (!virtual && viewport && gap > viewport) virtual = hasSpacer(first, scroller, viewport);
        const before = scroller.scrollTop;
        await waitForPage(root, scroller, deadline, signal, () => {
          if (idleBusy) return;
          if (descending) scroller.scrollTop += step;
          else scroller.scrollTop = virtual ? Math.max(0, before - step) : 0;
        });
        signal?.throwIfAborted();
        if (!current() || !root.isConnected || !scroller.isConnected) {
          throw Error('会话已切换或重新加载，请重新打开扩展。');
        }
        const list = nodes(), h = scroller.scrollHeight;
        if (!list.length) {
          stable = 0;
          continue;
        }
        if (!first.isConnected || (list[0] !== first && !list.includes(first))) virtual = true;
        const wasLoading = loadingHistory;
        loadingHistory = busy(list);
        // An unchanged spinner can represent a slow request. Never certify or
        // cache an incomplete window, even if the indicator is replaced each tick.
        if (loadingHistory) {
          stable = 0;
          idleBusy = h === height ? idleBusy + 1 : 1;
          height = h;
          if (idleBusy >= maxIdleBusy) {
            warnings.add('Gemini 仍在加载，无法确认历史消息是否完整，请稍后重试。');
            break;
          }
          continue;
        }
        idleBusy = 0;
        const next = read(list);
        if (!next.length) {
          stable = 0;
          continue;
        }
        const unchanged = equal(page, next);
        if (unchanged && list[0] !== first && list.at(-1) !== last && !next.some(m => m.id)) {
          warnings.add('消息节点已替换且缺少 ID，无法确认重复内容的条数。');
        }
        first = list[0];
        last = list.at(-1);
        const previous = history.length;
        if (!unchanged) history = merge(history, next);
        else next.forEach((row, i) => {
          // A lazy preview URL can resolve without changing the message text.
          if (row.media) page[i].media = row.media;
        });
        // Scroll snapping can clamp the first reachable position above zero.
        const atTop = !descending && (scroller.scrollTop <= 1 || scroller.scrollTop === before);
        stable = atTop && unchanged && previous === history.length && h === height && !wasLoading ?
          stable + 1 : 0;
        if (!unchanged) page = next;
        height = h;
      }
      if (stable < 3 && idleBusy < maxIdleBusy) warnings.add('已达到 ' + (Date.now() >= deadline ? '180 秒' : '200 次') +
        '加载上限，可能缺少历史消息，请核对会话首尾。');
      if (!warnings.size && history.length) {
        // Restoring the viewport may remount the starting virtual window.
        remember(target.url, includeThinking, history, virtual ? [page, startPage] : [page]);
      }
      return result(history, warnings);
    } finally {
      // Never change the viewport of a different conversation.
      if (current() && scroller.isConnected) {
        scroller.scrollTop = anchor.isConnected && anchor.getClientRects().length ?
          scroller.scrollTop + anchor.getBoundingClientRect().top - y : top;
      }
    }
  }
  capture.clearCache = clearCache;
  return capture;
})();
