// Gemini can replace a fixed-size window while keeping the same count and height.
// Keep plain message snapshots, never detached DOM subtrees or position-based IDs.
globalThis.threadPickGemini = (() => {
  const { messageNodes, readNodes, assignIds } = globalThis.threadPickDOM;
  const selector = 'user-query,user-query-content,model-response,message-content,[data-message-id],[data-message-author-role],' +
    '.user-query,.model-response,.user-message,.assistant-message,.query-text,.response-content,' +
    '[data-role="user"],[data-role="model"],[data-role="assistant"]';
  const loading = '[aria-busy="true"],[role="progressbar"],mat-spinner,mat-progress-spinner,' +
    '.loading,.loading-indicator,[data-loading="true"]';
  const maxRounds = 200, maxDuration = 180000;
  function wait(ms, signal) {
    return new Promise((resolve, reject) => {
      function cancel() {
        clearTimeout(timer);
        reject(new DOMException('已停止导出', 'AbortError'));
      }
      let timer;
      if (signal?.aborted) return cancel();
      signal?.addEventListener('abort', cancel, { once: true });
      timer = setTimeout(() => {
        signal?.removeEventListener('abort', cancel);
        resolve();
      }, ms);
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
    return Array.from(region.querySelectorAll(loading)).filter(n => {
      if (n.closest('[hidden],[inert],[aria-hidden="true"],nav,aside,header,footer,form,textarea,' +
          '[role="navigation"],[role="complementary"],[role="toolbar"],[role="textbox"],[contenteditable="true"]')) return false;
      const rect = n.getBoundingClientRect();
      if (!rect.width && !rect.height) return false;
      for (let el = n; el; el = el.parentElement) {
        const style = getComputedStyle(el);
        if (style.display === 'none' || /hidden|collapse/.test(style.visibility) ||
            style.opacity === '0' || style.position === 'fixed') return false;
      }
      return true;
    });
  }

  return async function capture(target, progress, current = () =>
    location.origin + location.pathname.replace(/\/$/, '') === target.url, { signal } = {}) {
    const deadline = Date.now() + maxDuration;
    const root = document.querySelector('main,[role="main"]') || document;
    const nodes = () => messageNodes(root, selector);
    const initial = nodes();
    if (!initial.length) throw Error('未找到 Gemini 消息，请等待会话加载完毕。');
    const scroller = container(initial);
    const top = scroller.scrollTop, viewport = scroller.clientHeight;
    const viewTop = () => scroller === document.scrollingElement ? 0 : scroller.getBoundingClientRect().top;
    const anchor = initial.find(n => n.getBoundingClientRect().bottom > viewTop()) || initial[0];
    const y = anchor.getBoundingClientRect().top;
    const warnings = new Set();
    let height = scroller.scrollHeight, stable = 0;
    let page = readNodes(initial, warnings), history = page;
    let indicators = busy(initial), loadingPage;
    let first = initial[0], last = initial.at(-1);
    // If the viewport has virtual spacers, walk with overlap instead of jumping over unseen rows.
    const bottomGap = () => height - scroller.scrollTop - (last.getBoundingClientRect().bottom - viewTop());
    let descending = last.getClientRects().length && bottomGap() > viewport;
    try {
      for (let round = 1; round <= maxRounds && stable < 3 && Date.now() < deadline; round++) {
        signal?.throwIfAborted();
        if (!current()) throw Error('会话已切换，请重新打开扩展。');
        await progress('正在滚动加载 Gemini 历史消息… 第 ' + round + ' 次，已找到 ' + history.length + ' 条');
        const step = Math.max(1, Math.floor(viewport * 0.75));
        const gap = scroller.scrollTop + first.getBoundingClientRect().top - viewTop();
        if (descending && (bottomGap() <= viewport || scroller.scrollTop + viewport >= height - 1)) descending = false;
        const incremental = first.getClientRects().length && gap > viewport;
        const before = scroller.scrollTop;
        if (!loadingPage) {
          if (descending) scroller.scrollTop += step;
          else scroller.scrollTop = incremental ? Math.max(0, scroller.scrollTop - step) : 0;
        }
        await wait(Math.min(800, Math.max(0, deadline - Date.now())), signal);
        signal?.throwIfAborted();
        if (!current() || !root.isConnected || !scroller.isConnected) {
          throw Error('会话已切换或重新加载，请重新打开扩展。');
        }
        const list = nodes(), h = scroller.scrollHeight;
        if (!list.length) {
          stable = 0;
          continue;
        }
        const active = busy(list);
        const loadingChanged = active.length !== indicators.length || active.some((n, i) => n !== indicators[i]);
        indicators = active;
        const pending = new Set();
        const next = readNodes(list, pending);
        if (!next.length) {
          stable = 0;
          continue;
        }
        const unchanged = equal(page, next);
        // Keep overlap while a new window is still loading. A permanent spinner
        // must not block a second identical snapshot.
        if (active.length && !unchanged && (!loadingPage || !equal(loadingPage, next))) {
          loadingPage = next;
          stable = 0;
          continue;
        }
        loadingPage = undefined;
        for (const warning of pending) warnings.add(warning);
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
        stable = atTop && unchanged && previous === history.length && h === height && !loadingChanged ?
          stable + 1 : 0;
        if (!unchanged) page = next;
        height = h;
      }
      if (stable < 3) warnings.add('已达到 ' + (Date.now() >= deadline ? '180 秒' : '200 次') +
        '加载上限，可能缺少历史消息，请核对会话首尾。');
      return { source: 'dom', title: document.title, messages: assignIds(history),
        partial: warnings.size > 0, warnings: [...warnings] };
    } finally {
      // Never change the viewport of a different conversation.
      if (current() && scroller.isConnected) {
        scroller.scrollTop = anchor.isConnected && anchor.getClientRects().length ?
          scroller.scrollTop + anchor.getBoundingClientRect().top - y : top;
      }
    }
  };
})();
