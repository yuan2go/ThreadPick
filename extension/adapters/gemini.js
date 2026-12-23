// Gemini can replace a fixed-size window while keeping the same count and height.
// Keep plain message snapshots, never detached DOM subtrees or position-based IDs.
// Popup launches can re-inject this script. Keep a single isolated-world instance.
globalThis.threadPickGemini ??= (() => {
  const { messageNodes, parentOf, queryBody, readNodes, assignIds } = globalThis.threadPickDOM;
  const selector = globalThis.threadPickDOM.geminiSelector;
  const chatHistory = 'infinite-scroller.chat-history';
  const loading = '[aria-busy="true"],[role="progressbar"],mat-spinner,mat-progress-spinner,' +
    '.loading,.loading-indicator,mat-progress-bar,.spinner,[data-loading="true"],[data-streaming="true"],[data-is-streaming="true"]';
  const maxRounds = 200, maxDuration = 180000, maxIdleBusy = 40, cacheTTL = 60000;
  function waitForPage(root, scroller, deadline, signal, scroll, delay = 350) {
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
        schedule(height === scroller.scrollHeight ? delay : 180);
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }
  const same = (a, b) => a.role === b.role && a.id === b.id && a.pending === b.pending &&
    a.content === b.content && a.thinking === b.thinking &&
    JSON.stringify(a.attachments) === JSON.stringify(b.attachments);
  const equal = (a, b) => a.length === b.length && a.every((m, i) => same(m, b[i]));

  function positions(rows) {
    const result = new Map();
    rows.forEach((m, i) => {
      if (m.pending && !m.id) return;
      const key = m.role + (m.id ? ':id:' + m.id : ':text:' + JSON.stringify([m.content, m.attachments]));
      result.set(key, result.has(key) ? -1 : i);
    });
    return result;
  }

  function combine(a, b) {
    if (a.role !== b.role || (a.id && b.id && a.id !== b.id)) return null;
    if (a.pending || b.pending) return a.pending ? b : a;
    // A file chip can hydrate before its accompanying prompt.
    if (a.role === 'user' && a.content !== b.content && (!a.content || !b.content) &&
        JSON.stringify(a.attachments) === JSON.stringify(b.attachments)) return a.content ? a : b;
    if (!same(a, b)) return null;
    return b.media ? b : a;
  }

  function merge(history, page) {
    if (!history.length) return page;
    const old = positions(history), anchors = [];
    for (const [key, index] of positions(page)) {
      const previous = old.get(key);
      if (index < 0 || !(previous >= 0)) continue;
      if (anchors.length && previous <= anchors.at(-1)[0]) {
        throw Error('Gemini 消息顺序发生变化，请等待回复完成后重新导出。');
      }
      anchors.push([previous, index]);
    }
    if (!anchors.length) {
      // Hydration may be the only change in an otherwise anonymous window.
      if (page.length === history.length && (history.some(m => m.pending) || page.some(m => m.pending)) &&
          page.every((m, i) => combine(history[i], m))) return page.map((m, i) => combine(history[i], m));
      if (page.length > history.length && equal(page.slice(-history.length), history)) return page;
      return null;
    }
    const [h, p] = anchors[0];
    if (anchors.length === 1 && !page[p].id && Math.min(h, p) === 0 &&
        Math.min(history.length - h, page.length - p) === 1 && page.length > 1 && history.length > 1) {
      throw Error('Gemini 仅找到一条无 ID 的重叠消息，无法确认是否漏导。请重新加载会话后重试。');
    }
    // Align relative to stable neighbours. A user row can be mounted or
    // unmounted between two answers without changing either answer's identity.
    const merged = [];
    function append(left, right, backwards = false) {
      if (backwards) { left.reverse(); right.reverse(); }
      const rows = [];
      let i = 0, j = 0;
      while (i < left.length && j < right.length) {
        const row = combine(left[i], right[j]);
        if (row) { rows.push(row); i++; j++; }
        else if (left[i].role === 'user' && right[j].role === 'assistant') rows.push(left[i++]);
        else if (right[j].role === 'user' && left[i].role === 'assistant') rows.push(right[j++]);
        else throw Error('Gemini 消息内容发生变化，请等待加载完成后重试。');
      }
      const all = rows.concat(left.slice(i), right.slice(j));
      merged.push(...(backwards ? all.reverse() : all));
    }
    append(history.slice(0, h), page.slice(0, p), true);
    let i = h, j = p;
    for (const [a, b] of anchors) {
      if (i < a || j < b) append(history.slice(i, a), page.slice(j, b));
      const row = combine(history[a], page[b]);
      if (!row) throw Error('Gemini 消息内容发生变化，请等待加载完成后重试。');
      merged.push(row);
      i = a + 1;
      j = b + 1;
    }
    append(history.slice(i), page.slice(j));
    return merged;
  }

  function ancestors(node) {
    const result = [];
    for (let el = parentOf(node); el; el = parentOf(el)) result.push(el);
    return result;
  }

  function container(nodes) {
    const end = ancestors(nodes.at(-1));
    const shared = ancestors(nodes[0]).filter(el => end.includes(el));
    // The custom element owns pagination even when an inner panel overflows,
    // or its first page is too short to have a scrollbar yet.
    const history = shared.find(el => el.matches(chatHistory));
    if (history) return { scroller: history, region: history };
    const scroller = shared.find(el => el.scrollHeight > el.clientHeight &&
      !/^(hidden|clip|visible)$/.test(getComputedStyle(el).overflowY));
    return { scroller: scroller || document.scrollingElement || document.documentElement, region: shared[0] };
  }

  function busy(region, nodes) {
    // A document-level scroll fallback must never turn into a page-wide
    // loading query. With no chat wrapper, inspect just the message subtrees.
    const scopes = region === document.body || region === document.documentElement ? nodes : [region];
    const indicators = new Set();
    for (const scope of scopes) {
      if (scope.matches(loading)) indicators.add(scope);
      for (const el of (scope.shadowRoot || scope).querySelectorAll(loading)) indicators.add(el);
    }
    for (const node of nodes) {
      if (node.shadowRoot) for (const el of node.shadowRoot.querySelectorAll(loading)) indicators.add(el);
    }
    return Array.from(indicators).some(n => {
      if (n.closest('[hidden],[inert],[aria-hidden="true"],nav,aside,header,footer,form,textarea,' +
          '[role="navigation"],[role="complementary"],[role="toolbar"],[role="textbox"],[contenteditable="true"]')) return false;
      const rect = n.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0) ||
          (n.matches('[role="progressbar"],mat-progress-bar') && rect.height <= 3)) return false;
      const path = [n, ...ancestors(n)];
      const inMessage = nodes.some(node => path.includes(node));
      // Only the message stream and its own pagination indicator can block capture.
      if (!inMessage && n !== region && !n.contains(nodes[0])) {
        if ((!region.matches(chatHistory) && parentOf(n) !== region) ||
            n.matches('[aria-busy="true"]:not([role="progressbar"]):not([data-loading="true"])')) return false;
      }
      // A footer spinner after the final message is unrelated to loading older turns.
      if (!inMessage && !nodes.at(-1).contains(n) && (nodes.at(-1).compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
      for (const el of path) {
        const style = getComputedStyle(el);
        const opacity = Number.parseFloat(style.opacity || '1');
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' ||
            !(opacity > 0) || style.position === 'fixed') return false;
      }
      return true;
    });
  }

  function hasSpacer(edge, scroller, viewport, bottom = false) {
    for (let node = edge; node && node !== scroller; node = parentOf(node)) {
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
  function result(messages, warnings, emptyShells = []) {
    const copy = messages.map(row => ({ ...row,
      ...(row.attachments && { attachments: [...row.attachments] }),
      ...(row.media && { media: row.media.map(item => ({ ...item })) }),
    }));
    return { source: 'dom', title: document.title, messages: assignIds(copy),
      partial: warnings.size > 0, issues: [...warnings], notes: [], warnings: [...warnings], emptyShells };
  }

  async function capture(target, progress, current = () =>
    location.origin + location.pathname.replace(/\/$/, '') === target.url, { signal, includeThinking } = {}) {
    signal?.throwIfAborted();
    if (!current()) throw Error('会话已切换，请重新打开扩展。');
    const deadline = Date.now() + maxDuration;
    const pageRoot = document.querySelector('main,[role="main"]') || document;
    const chat = Array.from(document.querySelectorAll(chatHistory)).find(el =>
      !el.closest('[hidden],[inert],[aria-hidden="true"],nav,aside,header,footer,form') && getComputedStyle(el).display !== 'none');
    const initial = messageNodes(chat || pageRoot, selector, true);
    if (!initial.length) {
      clearCache();
      throw Error('未找到 Gemini 消息，请等待会话加载完毕。');
    }
    const warnings = new Set();
    const { scroller, region } = container(initial);
    const paginated = scroller.matches(chatHistory);
    const root = paginated ? scroller : pageRoot;
    const nodes = () => messageNodes(root, selector, true);
    // Only the current capture keeps handles for unresolved rows. Never cache DOM nodes.
    const shells = new WeakMap();
    const read = list => {
      const rows = readNodes(list, warnings, true);
      rows.forEach((row, i) => {
        if (row.pending) shells.set(row, {
          node: list[i], top: scroller.scrollTop, index: i, size: rows.length,
          before: rows[i - 1], after: rows[i + 1],
        });
      });
      if (includeThinking === false) for (const row of rows) delete row.thinking;
      return rows;
    };
    const startPage = read(initial);
    let page = startPage, history = page;
    let loadingHistory = busy(region, initial);
    // Compare every mounted row (including same-length edits and changed URLs).
    if (snapshot && snapshot.url === target.url && snapshot.thinking === includeThinking &&
        Date.now() < snapshot.expires && !warnings.size && !loadingHistory &&
        snapshot.windows.some(saved => matchesWindow(saved, page))) {
      return result(snapshot.history, warnings);
    }
    clearCache();
    const top = scroller.scrollTop, viewport = scroller.clientHeight;
    const viewTop = () => scroller === document.scrollingElement ? 0 : scroller.getBoundingClientRect().top;
    const anchor = initial.find(n => n.getBoundingClientRect().bottom > viewTop()) || initial[0];
    const y = anchor.getBoundingClientRect().top;
    let height = scroller.scrollHeight, stable = 0;
    let virtual = false, idleBusy = 0, stalled = 0;
    let first = initial[0], last = initial.at(-1);
    // If the viewport has virtual spacers, walk with overlap instead of jumping over unseen rows.
    const bottomGap = height - scroller.scrollTop - (last.getBoundingClientRect().bottom - viewTop());
    const unseenTail = viewport && bottomGap > viewport && hasSpacer(last, scroller, viewport, true);
    let descending = false, retryTop;
    try {
      for (let round = 1; round <= maxRounds && stable < 3 && Date.now() < deadline; round++) {
        signal?.throwIfAborted();
        if (!current()) throw Error('会话已切换，请重新打开扩展。');
        const phase = descending ? '正在分段核对 Gemini 消息' : '正在滚动加载 Gemini 历史消息';
        await progress(phase + '… 第 ' + round + ' 次，已找到 ' + history.filter(m => !m.pending).length + ' 条');
        const step = Math.max(1, Math.floor(viewport * 0.75));
        const gap = scroller.scrollTop + first.getBoundingClientRect().top - viewTop();
        if (!virtual && viewport && gap > viewport) virtual = hasSpacer(first, scroller, viewport);
        const before = scroller.scrollTop;
        const direct = !descending && !virtual;
        const jumping = direct && viewport && before > step;
        // Allow a network-backed history page to start. A prepend shortens
        // the wait via the observer; quiet top checks never trigger a jump.
        const delay = paginated && direct ? (stable ? 350 : 800) : (stable && direct ? 120 : 350);
        await waitForPage(root, scroller, deadline, signal, () => {
          // Keep three observations, but do not re-issue a top jump when
          // nothing changed. Some lists treat every write as pagination.
          if (idleBusy || (stable && direct)) return;
          if (descending) scroller.scrollTop = Math.min(height - viewport, before + step);
          else if (virtual) scroller.scrollTop = Math.max(0, (retryTop ?? before) - step);
          else {
            // A prepend can leave scrollTop at zero. A second write of zero
            // alone would then produce no scroll event for the next page.
            if (paginated && !before && height > viewport) scroller.scrollTop = 1;
            scroller.scrollTop = 0;
          }
          retryTop = undefined;
        }, delay);
        signal?.throwIfAborted();
        if (!current() || !root.isConnected || !scroller.isConnected) {
          throw Error('会话已切换或重新加载，请重新打开扩展。');
        }
        const list = nodes(), h = scroller.scrollHeight;
        if (!first.isConnected || (list.length && list[0] !== first && !list.includes(first))) virtual = true;
        const wasLoading = loadingHistory;
        loadingHistory = !list.length || busy(region, list);
        // An unchanged spinner can represent a slow request. Never certify or
        // cache an incomplete window, even if the indicator is replaced each tick.
        if (loadingHistory) {
          stable = stalled = 0;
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
        const unchanged = equal(page, next);
        if (unchanged && list[0] !== first && list.at(-1) !== last && !next.some(m => m.id)) {
          warnings.add('消息节点已替换且缺少 ID，无法确认重复内容的条数。');
        }
        first = list[0];
        last = list.at(-1);
        const previous = history.length;
        if (!unchanged) {
          const combined = merge(history, next);
          if (!combined) {
            // A spacer-free virtualizer can reveal itself only after the jump.
            // Retry from the last known window, never concatenate across a gap.
            if (!jumping) throw Error('Gemini 历史消息缺少可靠的重叠位置，无法确认是否漏导。请重新加载会话后重试。');
            virtual = true;
            retryTop = before;
            stable = 0;
            continue;
          }
          history = combined;
        } else next.forEach((row, i) => {
          // A lazy preview URL can resolve without changing the message text.
          if (row.media) page[i].media = row.media;
        });
        // A snapped fallback pane may have a small minimum offset. On the
        // history element an unchanged offset far from zero is not the top.
        const atTop = scroller.scrollTop <= 1 || (!paginated && scroller.scrollTop === before);
        const settled = !descending && unchanged && previous === history.length && h === height && !wasLoading;
        stable = settled && atTop ? stable + 1 : 0;
        stalled = settled && !atTop && scroller.scrollTop === before ? stalled + 1 : 0;
        if (stalled === 3) {
          warnings.add('未能滚动到 Gemini 历史顶部，可能缺少较早的消息。');
          break;
        }
        if (!unchanged) page = next;
        height = h;
        if (descending) {
          const atBottom = scroller.scrollTop + viewport >= height - 1;
          stable = atBottom || (!wasLoading && scroller.scrollTop === before) ? 3 : 0;
        } else if (stable === 3 && viewport && height > viewport &&
            (unseenTail || history.some((row, i) => row.pending ||
              (row.role === 'assistant' && history[i - 1]?.role === 'assistant')))) {
          // Only revisit the viewport when the jump may have skipped lazy rows.
          descending = true;
          stable = 0;
        }
      }
      if (stable < 3 && idleBusy < maxIdleBusy && stalled < 3) warnings.add('已达到 ' + (Date.now() >= deadline ? '180 秒' : '200 次') +
        '加载上限，可能缺少历史消息，请核对会话首尾。');
      // Intersection-driven queries may only hydrate near the viewport center.
      const checkPage = () => {
        signal?.throwIfAborted();
        if (!current() || !root.isConnected || !scroller.isConnected) throw Error('会话已切换，请重新打开扩展。');
      };
      const locate = row => {
        const { node, index, size, before, after } = shells.get(row);
        const list = nodes();
        const inspect = el => readNodes([el], new Set(), true)[0];
        if (row.id) {
          if (list.includes(node) && inspect(node).id === row.id) return node;
          const matches = list.filter(el => {
            const candidate = inspect(el);
            return candidate.role === row.role && candidate.id === row.id;
          });
          return matches.length === 1 ? matches[0] : null;
        }
        // A remounted anonymous node is safe only in the same window with
        // matching neighbours. Never infer its identity from an index alone.
        if (list.includes(node) && !virtual) return node;
        if (list.length !== size || !list[index] || inspect(list[index]).role !== row.role) return null;
        const anchored = (saved, i) => saved && !saved.pending && same(saved, inspect(list[i]));
        return anchored(before, index - 1) || anchored(after, index + 1) ? list[index] : null;
      };
      const targets = history.filter(row => row.pending && row.role === 'user');
      for (const [index, row] of targets.entries()) {
        checkPage();
        if (Date.now() >= deadline) break;
        await progress('正在核对未加载的提问 ' + (index + 1) + ' / ' + targets.length);
        checkPage();
        let node = locate(row);
        if (!node) {
          await waitForPage(root, scroller, deadline, signal, () => { scroller.scrollTop = shells.get(row).top; }, 200);
          checkPage();
          node = locate(row);
        }
        if (!node) continue;
        await waitForPage(root, scroller, deadline, signal, () => node.scrollIntoView?.({ block: 'center' }), 240);
        checkPage();
        const mounted = locate(row);
        if (!mounted) continue;
        shells.get(row).node = mounted;
        const [retry] = read([mounted]);
        if (retry.role === row.role && !retry.pending) history[history.indexOf(row)] = retry;
      }
      checkPage();
      if (targets.length && !loadingHistory) {
        const finalNodes = nodes();
        if (!finalNodes.length || busy(region, finalNodes)) warnings.add('Gemini 仍在加载，请等待生成完成后重新导出。');
        else {
          // Centering may remount a subset of the history. Every visible row
          // must still match the captured sequence before we certify or cache it.
          let cursor = 0;
          for (const row of read(finalNodes)) {
            while (cursor < history.length && !combine(history[cursor], row)) cursor++;
            if (cursor === history.length) {
              warnings.add('核对期间 Gemini 消息发生变化，请等待回复完成后重新导出。');
              break;
            }
            cursor++;
          }
        }
      }
      if (targets.length && Date.now() >= deadline && stable >= 3) warnings.add('已达到 180 秒加载上限，请核对会话首尾。');
      const missing = history.filter(row => row.pending);
      const emptyShells = missing.map(row => {
        const { node } = shells.get(row);
        const tagName = ['user-query', 'user-query-content', 'model-response', 'message-content', 'div', 'span']
          .includes(node.localName) ? node.localName : 'other';
        return { role: row.role, tagName, childCount: node.childElementCount };
      });
      if (missing.length) {
        warnings.add('页面中存在未加载的消息（空壳 ' + missing.length + ' 条，其中用户 ' +
          missing.filter(row => row.role === 'user').length + ' 条），请核对原文。');
        // Mark the nearest exported neighbour for quick inspection without
        // inserting a synthetic user turn into the conversation or index.
        let gap = false;
        history = history.filter(row => {
          if (row.pending) { gap = true; return false; }
          if (gap) row.gapBefore = true;
          gap = false;
          return true;
        });
        if (gap && history.length) history.at(-1).gapAfter = true;
      }
      if (!warnings.size && history.length) {
        // Restoring the viewport may remount the starting virtual window.
        remember(target.url, includeThinking, history, virtual || descending ? [page, startPage] : [page]);
      }
      return result(history, warnings, emptyShells);
    } finally {
      // Never change the viewport of a different conversation.
      if (current() && scroller.isConnected) {
        const restore = anchor.isConnected && anchor.getClientRects().length ?
          scroller.scrollTop + anchor.getBoundingClientRect().top - y : top;
        if (scroller.scrollTop !== restore) scroller.scrollTop = restore;
      }
    }
  }
  capture.clearCache = clearCache;
  return capture;
})();
