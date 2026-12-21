import { trace, exportTrace } from './lineage.js';

const site = 'https://chatgpt.com';
const access = { origins: [site + '/*'] };
const q = (s) => document.querySelector('#' + s);
const args = location.hash.match(/^#(\d+)\/([\w-]{1,150})$/);
const source = Number(args?.[1]),
  leaf = args?.[2];
const own = await chrome.tabs.getCurrent();
let stopped = false,
  active = null,
  temp = null,
  skipHTTP = false;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function abort() {
  throw new DOMException('已停止追溯。', 'AbortError');
}
function guard() {
  if (stopped) abort();
}
function isTarget(url, id) {
  try {
    const u = new URL(url);
    return u.origin === site && u.pathname.match(/^\/(?:[\w-]+\/)*c\/([\w-]{1,150})\/?$/)?.[1] === id;
  } catch {
    return false;
  }
}
async function release() {
  const t = temp;
  temp = null;
  if (!t) return;
  try {
    const tab = await chrome.tabs.get(t.tabId);
    if (isTarget(tab.url, t.id) && (!tab.pendingUrl || isTarget(tab.pendingUrl, t.id)))
      await chrome.tabs.remove(t.tabId);
  } catch {}
}
const inject = async (target, func, ...args) => {
  const [out] = await chrome.scripting.executeScript({ target, func, args });
  if (!out) throw Error('目标标签页已关闭。');
  return out;
};
async function stopScan() {
  stopped = true;
  if (active) await inject(active, () => globalThis.threadPickTraceStop?.()).catch(() => {});
  await release();
}
q('cancel').onclick = stopScan;
window.addEventListener('pagehide', stopScan);
async function load(id) {
  guard();
  let tabId = source;
  if (id !== leaf) {
    const tab = await chrome.tabs.create({ url: site + '/c/' + id, active: true });
    tabId = tab.id;
    temp = { tabId, id };
  } else await chrome.tabs.update(tabId, { active: true });
  try {
    let ready = false;
    for (let i = 0; i < 120; i++) {
      guard();
      const t = await chrome.tabs.get(tabId);
      if (t.status === 'complete' && !t.pendingUrl && isTarget(t.url, id) && (id === leaf || i > 0)) {
        ready = true;
        break;
      }
      if (
        i > 3 &&
        t.status === 'complete' &&
        t.url &&
        t.url !== 'about:blank' &&
        !isTarget(t.url, id) &&
        !t.pendingUrl
      )
        break;
      await wait(500);
    }
    if (!ready) throw Error('会话未加载或地址已变化。请检查登录状态及访问权限。');
    const probe = await inject({ tabId }, () => location.href);
    if (!isTarget(probe.result, id) || !probe.documentId) throw Error('会话已切换。');
    const target = { tabId, documentIds: [probe.documentId] };
    // The isolated world may make one ordinary same-origin request for THIS
    // conversation. No auth extraction, network interception or redirect following.
    const { result: status } = await inject(
      target,
      async (id, site, skip) => {
        const here = location.pathname;
        if (location.origin !== site || !here.replace(/\/$/, '').endsWith('/c/' + id)) return -1;
        if (document.getElementById('local-chat-export-v2') || globalThis.threadPickTraceData) return -2;
        const job = (globalThis.threadPickTraceData = { here });
        // A closed controller must not leave raw data attached to a long-lived SPA.
        job.ttl = setTimeout(
          () => {
            if (globalThis.threadPickTraceData === job) {
              globalThis.threadPickTraceStop?.();
              delete globalThis.threadPickTraceData;
            }
          },
          2 * 60 * 60 * 1000,
        );
        if (skip) return 0;
        try {
          const response = await fetch('/backend-api/conversation/' + encodeURIComponent(id), {
            method: 'GET',
            credentials: 'same-origin',
            redirect: 'error',
            cache: 'no-store',
            signal: AbortSignal.timeout(15000),
          });
          if (!response.ok) return response.status;
          if (!response.headers.get('content-type')?.includes('json')) return 0;
          const reader = response.body.getReader(),
            decoder = new TextDecoder('utf-8', { fatal: true });
          let bytes = 0,
            raw = '';
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if ((bytes += value.length) > 64 * 1024 * 1024) {
              await reader.cancel();
              return 0;
            }
            raw += decoder.decode(value, { stream: true });
          }
          const obj = JSON.parse(raw + decoder.decode());
          if ((obj?.conversation_id || obj?.id) !== id || !obj.mapping) return 0;
          job.raw = raw;
          return 200;
        } catch {
          return 0;
        }
      },
      id,
      site,
      skipHTTP,
    );
    if (status < 0) throw Error(status === -2 ? '请先关闭当前页面上的旧扫描面板。' : '原会话已切换。');
    active = target;
    if ([401, 403, 429].includes(status)) skipHTTP = true;
    guard();
    const init = await inject(target, () => {
      const job = globalThis.threadPickTraceData;
      if (!job || job.here !== location.pathname) return false;
      job.result = new Promise((resolve) => {
        globalThis.threadPickCapture = {
          finish(data) {
            if (job.done) return;
            job.done = true;
            job.dom = JSON.stringify(data);
            resolve({ dom: job.dom.length, raw: job.raw?.length || 0 });
          },
        };
      });
      return true;
    });
    if (!init.result) abort();
    guard();
    await chrome.scripting.executeScript({ target, files: ['audit.js', 'scan.js'] });
    const { result: sizes } = await inject(target, () => globalThis.threadPickTraceData?.result);
    guard();
    if (!sizes) abort();
    async function read(key) {
      const parts = [];
      for (let offset = 0; offset < sizes[key]; ) {
        guard();
        const { result } = await inject(
          target,
          (key, start) => {
            const job = globalThis.threadPickTraceData;
            if (job?.here !== location.pathname) return null;
            const chunk = job[key].slice(start, start + 512 * 1024);
            // Never send an unpaired UTF-16 surrogate over the extension boundary.
            return /[\uD800-\uDBFF]$/.test(chunk) ? chunk.slice(0, -1) : chunk;
          },
          key,
          offset,
        );
        if (typeof result !== 'string' || !result.length) abort();
        offset += result.length;
        parts.push(result);
      }
      return parts.length ? JSON.parse(parts.join('')) : null;
    }
    const dom = await read('dom');
    if (dom?.cancelled) abort();
    const doc = await read('raw');
    if (!doc && dom?.error) throw Error(dom.error);
    return { doc, dom: dom?.error ? null : dom, status };
  } finally {
    if (active)
      await inject(active, () => {
        globalThis.threadPickTraceStop?.();
        const job = globalThis.threadPickTraceData;
        if (job) {
          clearTimeout(job.ttl);
          delete job.raw;
          delete job.dom;
        }
        delete globalThis.threadPickTraceData;
        delete globalThis.threadPickCapture;
        delete globalThis.threadPickTraceStop;
      }).catch(() => {});
    active = null;
    await release();
  }
}
function download(name, content, mime) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content], { type: mime + ';charset=utf-8' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
async function run() {
  stopped = false;
  skipHTTP = false;
  q('grant').hidden = q('again').hidden = q('save').hidden = q('report').hidden = true;
  q('cancel').hidden = false;
  q('result').textContent = '';
  try {
    const result = await trace(
      leaf,
      load,
      (id, n) => {
        q('stage').textContent = '正在核对第 ' + n + ' 层';
        q('result').textContent += '第 ' + n + ' 层 · ' + id + '\n';
      },
      async (from, to, row) => {
        guard();
        await chrome.tabs.update(own.id, { active: true });
        guard();
        return window.confirm(
          '区块 ' +
            row +
            ' 有独立的接续链接，但页面未确认其来源。请仅在确认是上游时继续。\\n当前会话 ' +
            from +
            '\\n拟读取 ' +
            site +
            '/c/' +
            to +
            '\\n取消将保留现有内容并标记追溯中断。',
        );
      },
    );
    guard();
    const { html, report } = await exportTrace(result);
    guard();
    const review = report.state === 'review';
    const base = 'ThreadPick-' + leaf.slice(0, 8) + '-追溯' + (review ? '_待核对' : '');
    q('stage').textContent = review ? '已生成待核对稿' : '已核对可见路径';
    q('info').textContent =
      '读取 ' +
      report.layers.length +
      ' 层，合并 ' +
      report.mergedLayers +
      ' 层，共 ' +
      report.final +
      ' 个区块。打开 HTML 阅读，可另存 Markdown 和核对报告。';
    q('result').textContent += report.warnings.join('\n');
    q('report').hidden = q('save').hidden = false;
    q('report').onclick = () =>
      download(base + '.json', JSON.stringify(report, null, 2), 'application/json');
    q('save').onclick = () => download(base + '.html', html, 'text/html');
    await chrome.tabs.update(own.id, { active: true });
    q('save').onclick();
  } catch (e) {
    q('stage').textContent = e.name === 'AbortError' ? '已停止' : '追溯未完成';
    q('info').textContent = e.message;
    await chrome.tabs.update(own.id, { active: true }).catch(() => {});
  } finally {
    q('again').hidden = false;
    q('cancel').hidden = true;
  }
}
q('again').onclick = () => location.reload();
q('grant').onclick = async () => {
  if (await chrome.permissions.request(access)) return run();
  q('stage').textContent = '未授权，未启动扫描';
};
if (!args) q('stage').textContent = '请在原会话按 Alt + Shift + L';
else {
  q('target-id').textContent = '起点 · ' + leaf;
  if (await chrome.permissions.contains(access)) run();
  else {
    q('stage').textContent = '首次追溯需要网站权限';
    q('grant').hidden = false;
  }
}
