// One module instance per top-frame isolated world. No ports or popup heartbeat.
import { identify, validate, capture, toHTML, toMarkdown, download, openOutput,
  report, selectMessages, roundCount, writeClipboard } from './export.js';
import { diagnostics, downloadSummary } from './adapters/schema.js';
import { toNotionHTML } from './popup-html.js';
import { canUse, EXPORT_FEATURES, PRESET_FEATURES, readEntitlements } from './entitlements.js';

let active, pageUrl;

function progressPill(stop, dismiss, copy) {
  const host = document.createElement('div');
  host.style.cssText = 'all:initial!important;position:fixed!important;right:16px!important;bottom:16px!important;z-index:2147483647!important';
  const root = host.attachShadow({ mode: 'closed' });
  const style = document.createElement('style');
  style.textContent = `
    section {display:flex;align-items:center;gap:10px;background:#152e31;color:white;
      padding:10px 14px;border-radius:20px;box-shadow:0 3px 20px #0003;font:13px/1.5 system-ui}
    span {max-width:min(320px,55vw);max-height:min(96px,22vh);overflow:auto;overscroll-behavior:contain;
      white-space:pre-line;overflow-wrap:anywhere;line-height:1.4}
    small {display:block;color:#c5e5df;font-size:12px;margin-top:3px}
    button {background:#ffffff1c;border:0;color:white;padding:5px 9px;border-radius:12px;cursor:pointer;white-space:nowrap}
    button:hover {background:#ffffff38}
    .busy::before {content:"";width:12px;height:12px;border-radius:50%;border:2px solid #9ce6cf;
      border-right-color:transparent;animation:turn 1s linear infinite}
    @keyframes turn {to{transform:rotate(360deg)}}`;
  const bar = document.createElement('section'), text = document.createElement('span');
  const action = document.createElement('button'), clipboard = document.createElement('button');
  text.setAttribute('role', 'status');
  clipboard.textContent = '一键复制';
  clipboard.onclick = copy;
  bar.append(text, clipboard, action);
  root.append(style, bar);
  document.documentElement.append(host);
  return {
    remove: () => host.remove(),
    show(value, running = false, ready = false, notes = []) {
      bar.className = running ? 'busy' : '';
      text.textContent = value;
      if (notes.length) {
        const info = document.createElement('small');
        info.textContent = '说明 · ' + notes.join('\n');
        text.append(info);
      }
      clipboard.hidden = !ready;
      action.textContent = running ? '停止' : '关闭';
      action.onclick = running ? stop : dismiss;
    },
  };
}

function permitted(format, options, state) {
  const feature = { range: 'range_filter', inspect: 'branch_select', ...EXPORT_FEATURES }[format];
  const preset = options.preset ?? 'standard';
  if (!Object.hasOwn(PRESET_FEATURES, preset)) return false;
  return !!feature && [feature, preset !== 'standard' && PRESET_FEATURES[preset],
    format === 'notes' && options.destination !== 'notion' && 'export_obsidian',
    options.batch && 'batch_export', options.includeThinking && 'include_thinking',
    (options.assistant || options.assistantOnly) && 'assistant_filter',
    ['start', 'end', 'startRound', 'endRound'].some(key => options[key] !== undefined) && 'range_filter',
    options.branchMode === 'selected' && 'branch_select', options.branchMode === 'all' && 'branch_all_export',
    options.traceUpstream && 'upstream_trace'].every(key => !key || canUse(key, state));
}

export async function runExport({ target, format, options }, signal, progress, snapshot) {
  const { includeThinking } = options;
  const check = () => {
    signal.throwIfAborted();
    if (identify(location.href)?.url !== target.url) throw Error('会话已切换，请重新打开扩展。');
  };
  if (!permitted(format, options, await readEntitlements())) throw Error('请激活 Pro 后重试。');
  check();
  let fileFetch;
  const data = snapshot && target.platform !== 'chatgpt' ? snapshot : await capture(target, includeThinking, null, progress, {
    ...options, snapshot, includeThinking: !!includeThinking, signal, archive: format === 'zip', inspectOnly: format === 'inspect',
    bindFileFetch: fn => { fileFetch = fn; },
  });
  check();
  if (data.error) throw Error(data.error);
  if (format === 'inspect') return { info: data, text: '已读取分支列表' };
  const conv = validate(data);
  const users = conv.messages.filter(m => m.role === 'user').length;
  const stats = { users, assistants: conv.messages.length - users, rounds: roundCount(conv.messages),
    title: conv.title, source: conv.source };
  if (format === 'range') {
    const { issues, notes, partial } = diagnostics(conv);
    return { stats, issues, notes, text: issues.join('\n'), warn: partial };
  }

  const selected = selectMessages(conv, options);
  const count = selected.messages.length;
  const preset = format === 'notes' ? 'notion' : options.preset ?? 'standard';
  let payload;
  if (format === 'pdf' || (format === 'notes' && options.destination !== 'notion')) {
    await openOutput(selected, includeThinking, format === 'notes');
  } else if (format === 'zip') {
    const { archive } = await import('./archive.js');
    check();
    // A separate Canvas panel has no reliable message ID. Never attach it to a
    // filtered export, alternate branch, or unrelated turn.
    if (!selected.filtered && !selected.branches && !selected.branchLabel && !selected.assistantOnly && !selected.rangeRequested) {
      selected.panels = globalThis.threadPickDOM.canvasPanels();
    }
    const blob = await archive(selected, { includeThinking, signal, progress, fileFetch });
    check();
    download(selected, format, blob);
  } else if (format === 'html') {
    download(selected, format, toHTML(selected, { includeThinking }));
  } else {
    const md = toMarkdown(selected, { includeThinking, preset, indexed: format === 'md' && preset === 'standard' });
    if (format === 'md') download(selected, format, md);
    else {
      payload = { md };
      if (preset === 'notion') payload.html = toNotionHTML(selected, { includeThinking });
    }
  }
  const exportedUsers = selected.messages.filter(m => m.role === 'user').length;
  stats.users = exportedUsers;
  stats.assistants = count - exportedUsers;
  const { issues, notes, partial: warn } = diagnostics(selected);
  const text = warn ? report({ ...conv, issues, notes: [] }, count) :
    '✓ 导出完成（完整）· ' + count + ' 条（用户 ' + exportedUsers + ' / 助手 ' + stats.assistants + '）· 来源：' +
    selected.source.toUpperCase() + (selected.filtered ? ' · 已筛选' : '') +
    (selected.branches ? ' · 共 ' + selected.branches.length + ' 条分支，统计当前分支' : '') +
    (selected.lineage ? ' · 上游 ' + (selected.lineage.length - 1) + ' 层' : '');
  const summary = downloadSummary(selected);
  if (summary) stats.downloadStats = selected.downloadStats;
  return { stats, count, payload, text: summary ? text + '\n' + summary : text, warn, issues, notes };
}

export function start({ target, format, options, requestId }) {
  const actual = identify(location.href);
  if (!actual || actual.url !== target.url) return { error: '会话已切换，请重新打开扩展。' };
  navigated();
  if (active?.state.running) return { error: '正在读取会话，请稍后再试。' };
  active?.dismiss();
  const controller = new AbortController();
  const state = { requestId, url: actual.url, running: true, text: '正在读取当前会话…' };
  const stop = () => controller.abort();
  let payload;
  const cache = () => chrome.runtime.sendMessage({
    type: 'threadpick-copy-cache', url: actual.url, requestId, payload,
  }).catch(() => {});
  function forget() {
    if (!payload) return;
    payload = undefined;
    state.ready = false;
    cache();
  }
  function dismiss() {
    stop();
    forget();
    pill.remove();
    if (active?.state === state) active = null;
  }
  function copied() {
    forget();
    pill.show('已复制' + (state.warn ? '\n' + state.text : ''), false, false, state.notes);
    if (!state.warn) setTimeout(pill.remove, 4000);
  }
  async function copy() {
    if (!payload || identify(location.href)?.url !== state.url) return dismiss();
    try {
      await writeClipboard(payload);
      copied();
    } catch {
      pill.show('复制受限，请在当前页面重试。', false, true);
    }
  }
  const pill = progressPill(stop, dismiss, copy);
  active = { state, stop, dismiss, copied, payload: () => payload };
  function progress(text) {
    state.text = text;
    pill.show(text, true);
  }
  progress(state.text);
  runExport({ target: actual, format, options }, controller.signal, progress).then(({ payload: copyData, ...result }) => {
    controller.signal.throwIfAborted();
    payload = copyData;
    Object.assign(state, result, { running: false, ready: !!payload });
    if (payload) cache();
    const label = result.count && !state.warn && !result.stats.downloadStats ?
      (payload ? '导出完成（完整）· 可复制' : '导出完成（完整）') + ' · 共 ' + result.count + ' 条' : state.text;
    pill.show(label, false, !!payload, state.notes);
    if (!payload && !state.warn) setTimeout(pill.remove, state.notes?.length ? 9000 : 4000);
  }).catch(error => {
    const stopped = controller.signal.aborted;
    Object.assign(state, { running: false, error: stopped ? '已停止导出' : error.message });
    pill.show(state.error);
    if (stopped) setTimeout(pill.remove, 4000);
  });
  return { ...state };
}

function navigated() {
  // Status polling also calls this guard. Only a changed conversation invalidates the snapshot.
  const url = identify(location.href)?.url;
  if (pageUrl === url) return;
  pageUrl = url;
  globalThis.threadPickGemini?.clearCache?.();
  if (active && url !== active.state.url) active.dismiss();
}
globalThis.navigation?.addEventListener('currententrychange', navigated);
globalThis.addEventListener('popstate', navigated);
globalThis.addEventListener('pagehide', () => {
  globalThis.threadPickGemini?.clearCache?.();
  active?.dismiss();
});
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (sender.id !== chrome.runtime.id || !msg.type?.startsWith('threadpick-export-')) return;
  navigated();
  if (!active || msg.url !== active.state.url) return respond(null);
  const { state } = active;
  if (state.requestId === msg.requestId) {
    if (msg.type === 'threadpick-export-stop' && state.running) active.stop();
    if (msg.type === 'threadpick-export-copied' && state.ready) active.copied();
  }
  respond({ ...state, ...(state.ready && msg.recover && state.requestId === msg.requestId &&
    { payload: active.payload() }) });
});
