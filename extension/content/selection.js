import { identify, writeClipboard } from '../export.js';
import { runExport } from '../task.js';

let closeActive;

// Keep the controls outside the site's render tree. This also keeps checkbox
// labels and styles out of Markdown, Gemini's mutation detector and copy actions.
export function openSelection(url) {
  const target = identify(location.href);
  if (!target || target.url !== url) return false;
  closeActive?.();
  const dom = globalThis.threadPickDOM;
  const gemini = target.platform === 'gemini';
  const selector = gemini ? dom.geminiSelector : '[data-message-author-role],[data-turn],[data-role]';
  const controller = new AbortController();
  const { signal } = controller;
  const host = document.createElement('div');
  host.dataset.threadpickSelection = '1';
  const root = host.attachShadow({ mode: 'closed' });
  function add(parent, tag, text, id) {
    const el = document.createElement(tag);
    if (text) el.textContent = text;
    if (id) el.id = id;
    parent.append(el);
    return el;
  }
  add(root, 'style', `
    :host { all:initial!important; position:fixed!important; inset:0!important; pointer-events:none!important;
      z-index:2147483647!important; color-scheme:light dark!important }
    [hidden], output:empty { display:none!important }
    * { box-sizing:border-box }
    section { position:absolute; bottom:12px; left:50%; transform:translateX(-50%); pointer-events:auto;
      display:flex; flex-wrap:wrap; justify-content:center; align-items:center; gap:5px;
      width:max-content; max-width:calc(100% - 16px); max-height:50vh; overflow:auto; background:#fff;
      color:#0F172A; border:1px solid #94a3b866; border-radius:16px; box-shadow:0 5px 30px #0f172a30;
      font:13px/1.5 system-ui,sans-serif; padding:10px }
    strong { padding:0 8px; font-variant-numeric:tabular-nums; color:#0F766E }
    label { display:flex; align-items:center; gap:4px; margin:0 6px }
    button, select { font:inherit; color:inherit; background:transparent; border:0; cursor:pointer;
      padding:7px 9px; border-radius:8px }
    button:hover { background:#14B8A620 }
    #copy, select { border:1px solid #94a3b877 }
    option { background:Canvas; color:CanvasText }
    #export { background:#0D9488; color:white; font-weight:600 }
    button:disabled { opacity:.5; cursor:default }
    input { cursor:pointer; accent-color:#0D9488; margin:0 }
    .box { position:absolute; pointer-events:auto; width:18px; height:18px; border-radius:4px;
      outline:1px solid #14b8a6; box-shadow:0 0 0 3px Canvas }
    .box:focus-visible { outline:3px solid #14b8a6 }
    output { flex-basis:100%; text-align:center; font-size:12px; overflow-wrap:anywhere }
    @media(prefers-color-scheme:dark) { section { background:#1e293b; color:#f8fafc } strong { color:#5eead4 } }
  `);
  const boxes = add(root, 'div');
  const bar = add(root, 'section');
  bar.setAttribute('aria-label', '页内勾选消息导出');
  const count = add(bar, 'strong');
  count.setAttribute('aria-live', 'polite');
  count.title = '仅统计当前页面已加载的消息，按住 Shift 可连续勾选';
  let entries = [], anchor, busy = false;
  function button(id, text, action) {
    const el = add(bar, 'button', text, id);
    el.addEventListener('click', action);
    return el;
  }
  function batch(match) {
    refresh();
    for (const item of entries) item.box.checked = match(item);
    anchor = null;
    update();
  }
  button('assistant', '仅选助手', () => batch(item => item.role === 'assistant'));
  button('all', '全选', () => batch(() => true));
  button('invert', '反选', () => batch(item => !item.box.checked));
  button('clear', '清空', () => batch(() => false));
  const label = add(bar, 'label');
  const keep = add(label, 'input', '', 'keep');
  keep.type = 'checkbox';
  keep.checked = true;
  label.append('保留原序号');
  const format = add(bar, 'select', '', 'format');
  format.setAttribute('aria-label', '导出格式');
  for (const [value, text] of Object.entries({ md: 'Markdown', obsidian: 'Obsidian', notion: 'Notion',
    html: '离线 HTML', pdf: '出版级 PDF', zip: 'ZIP' })) add(format, 'option', text).value = value;
  const copy = button('copy', '复制选中', () => submit(true));
  copy.title = '复制 Markdown，Notion 预设同时复制富文本';
  const save = button('export', '导出选中', () => submit(false));
  button('exit', '退出 · Esc', close);
  const status = add(bar, 'output');
  document.documentElement.append(host);

  function update() {
    const n = entries.filter(item => item.box.checked).length;
    count.textContent = '已选 ' + n + ' / ' + entries.length + ' 条';
    copy.disabled = save.disabled = !n || busy;
    for (const item of entries) {
      // Virtualized lists sometimes reuse an anonymous node for another turn.
      if (!item.id) item.checkedText = item.box.checked ? item.node.textContent : undefined;
    }
    if (!busy) status.textContent = '';
  }
  function createBox() {
    const box = add(boxes, 'input');
    box.type = 'checkbox';
    box.className = 'box';
    box.addEventListener('click', event => {
      const from = entries.findIndex(item => item.box === anchor);
      const to = entries.findIndex(item => item.box === box);
      if (event.shiftKey && from >= 0 && to >= 0) {
        for (let i = Math.min(from, to); i <= Math.max(from, to); i++) entries[i].box.checked = box.checked;
      }
      anchor = box;
      update();
    });
    return box;
  }

  // Edge-to-edge mobile turns have no outside gutter. Reserve only the
  // missing padding and restore the site's own declaration on removal.
  function gutter(item, needed) {
    const { node } = item;
    if (needed && !item.restore) {
      if (parseFloat(getComputedStyle(node).paddingLeft) >= 26) return;
      const before = node.style.paddingLeft;
      const priority = node.style.getPropertyPriority('padding-left');
      const hadStyle = node.hasAttribute('style');
      node.style.setProperty('padding-left', '26px', 'important');
      item.restore = () => {
        if (node.style.paddingLeft === '26px') node.style.setProperty('padding-left', before, priority);
        if (!hadStyle && !node.style.cssText) node.removeAttribute('style');
        item.restore = null;
      };
    } else if (!needed) item.restore?.();
  }
  let frame, timer;
  const layout = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      const rects = entries.map(({ node }) => node.getBoundingClientRect());
      entries.forEach((item, i) => {
        const { box } = item;
        const { top, left, right, width, height } = rects[i];
        box.hidden = !width || !height || top < -18 || top > innerHeight;
        if (box.hidden) return;
        gutter(item, left < 26 && right + 26 > innerWidth);
        const x = left >= 26 ? left - 25 : right + 26 <= innerWidth ? right + 6 : 3;
        box.style.left = x + 'px';
        box.style.top = (top + 2) + 'px';
      });
    });
  };
  const resize = new ResizeObserver(layout);
  const observer = new MutationObserver(() => {
    if (!timer) timer = setTimeout(refresh, 120);
  });
  function current() {
    if (signal.aborted) return false;
    if (!chrome.runtime?.id || identify(location.href)?.url !== url || !host.isConnected) close();
    return !signal.aborted;
  }
  function refresh() {
    clearTimeout(timer);
    timer = null;
    if (!current()) return;
    const scope = document.querySelector('main,[role="main"]') || document;
    const nodes = dom.messageNodes(scope, selector, gemini);
    const prior = new Map(entries.map(item => [item.node, item]));
    const next = nodes.map((node, i) => {
      const role = dom.roleOf(node);
      const id = dom.messageId(node, role, gemini);
      const old = prior.get(node);
      if (old && old.role === role && old.id === id &&
          (old.checkedText === undefined || old.checkedText === node.textContent)) {
        prior.delete(node);
        return old;
      }
      return { node, role, id, box: createBox() };
    });
    for (const item of prior.values()) {
      item.restore?.();
      resize.unobserve(item.node);
      item.box.remove();
    }
    if (next.length !== entries.length || next.some((item, i) => entries[i] !== item)) {
      entries = next;
      entries.forEach(({ node, role, box }, i) => {
        if (boxes.children[i] !== box) boxes.insertBefore(box, boxes.children[i]);
        resize.observe(node);
        box.title = '第 ' + (i + 1) + ' 条 · ' + (role === 'user' ? '用户' : '助手') + ' · Shift 连选';
        box.setAttribute('aria-label', box.title);
      });
      update();
    }
    layout();
  }
  async function submit(clipboard) {
    if (busy || !current()) return;
    const selected = entries.filter(item => item.box.checked);
    refresh();
    if (!selected.length || selected.some(item => !item.box.isConnected)) {
      status.textContent = '页面消息已更新，请核对后重新勾选。';
      return;
    }
    busy = true;
    update();
    const progress = text => { status.textContent = text; };
    let result;
    try {
      // Snapshot synchronously. Never use a DOM position against an API branch
      // or a Gemini history window fetched after the user made the selection.
      const warnings = new Set(), selectedIndices = [];
      const messages = dom.assignIds(entries.map(({ node, role, box }, i) => {
        if (!box.checked) return { role, content: '' };
        selectedIndices.push(i);
        const [row] = dom.readNodes([node], warnings, true);
        if (row.pending) throw Error('第 ' + (i + 1) + ' 条尚未加载，请稍后重试。');
        return row;
      }));
      const snapshot = { ...target, source: 'dom', title: document.title.trim() || target.id, messages,
        exportedAt: new Date().toISOString(), warnings: [...warnings], issues: [...warnings], notes: [] };
      const kind = format.value;
      const preset = ['obsidian', 'notion'].includes(kind) ? kind : 'standard';
      const options = { selectedIndices, preserveOriginalNumbers: keep.checked, preset };
      options.includeThinking = (await chrome.storage.local.get('thinking')).thinking === true;
      if (!current()) return;
      const job = { target, options, format: clipboard ? 'copy' : preset === 'standard' ? kind : 'md' };
      const { payload, warn, text, notes } = await runExport(job, signal, progress, snapshot);
      if (!current()) return;
      if (payload) await writeClipboard(payload);
      result = [clipboard ? '已复制' : '已导出', selectedIndices.length + ' 条', warn && text, ...notes]
        .filter(Boolean).join(' · ');
    } catch (error) {
      result = error.message;
    } finally {
      busy = false;
      update();
      status.textContent = result || '';
    }
  }

  function close() {
    controller.abort();
    observer.disconnect();
    resize.disconnect();
    clearInterval(poll);
    clearTimeout(timer);
    cancelAnimationFrame(frame);
    for (const item of entries) item.restore?.();
    host.remove();
    entries = [];
    anchor = closeActive = null;
  }
  closeActive = close;
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); close(); }
  }, { capture: true, signal });
  window.addEventListener('pagehide', close, { signal });
  window.addEventListener('popstate', current, { signal });
  window.navigation?.addEventListener('currententrychange', current, { signal });
  window.addEventListener('scroll', layout, { capture: true, passive: true, signal });
  window.addEventListener('resize', layout, { signal });
  observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ['hidden', 'aria-hidden', 'data-message-id', 'data-turn-id', 'data-message-author-role'] });
  const poll = setInterval(current, 500);
  update();
  refresh();
  root.getElementById('assistant').focus({ preventScroll: true });
  return true;
}
