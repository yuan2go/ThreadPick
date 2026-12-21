import { liveArchive, validateRoute } from './live.js';
import { startTrace, TRACE_LIMIT } from './trace-store.js';
import { canUse, readEntitlements } from './entitlements.js';

const site = 'https://chatgpt.com';
const access = { origins: [site + '/*'] };
const q = (s) => document.querySelector('#' + s);
const args = location.hash.match(/^#(\d+)\/([\w-]{1,150})$/);
const source = Number(args?.[1]),
  leaf = args?.[2];
const own = await chrome.tabs.getCurrent();
const defaults = await (await fetch(new URL('./route.json', import.meta.url))).json();
const storedPlan = JSON.parse(localStorage.getItem('threadpick.route') || 'null');
const plan =
  storedPlan?.ids?.[0] === leaf ? storedPlan : defaults.ids?.[0] === leaf ? defaults : { ids: [] };
const route = validateRoute(plan);
const owner = crypto.randomUUID();
let remaining = TRACE_LIMIT;
let session, account;
let reason = '';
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
  session?.close().catch(() => {});
  if (active)
    await inject(active, cleanPage, owner).catch(() => {});
  await release();
}
function cleanPage(owner) {
  const job = globalThis.threadPickTraceData;
  if (!job || job.owner !== owner) return;
  job.abort?.abort();
  job.media?.stop();
  globalThis.threadPickTraceStop?.();
  clearTimeout(job.ttl);
  delete globalThis.threadPickTraceData;
  delete globalThis.threadPickCapture;
  delete globalThis.threadPickTraceStop;
}
q('cancel').onclick = stopScan;
window.addEventListener('pagehide', stopScan);
// Fingerprint only visible account UI and the last identifiable turn. Never read
// auth state. With no account label limit reuse to the original document.
async function evidence(target) {
  const out = await inject(target, async () => {
    const hash = async text => Array.from(new Uint8Array(await crypto.subtle.digest(
      'SHA-256', new TextEncoder().encode(text))), n => n.toString(16).padStart(2,'0')).join('');
    const profile = document.querySelector('[data-testid="accounts-profile-button"],[data-testid="profile-button"]');
    const label = profile?.textContent.trim() || profile?.querySelector('img')?.alt;
    const last = Array.from(document.querySelectorAll('main [data-message-id]')).filter(
      el => el.getClientRects().length && el.textContent.trim()).at(-1);
    const anchor = last ? await hash(JSON.stringify([location.pathname, last.dataset.messageId,
      last.textContent.trim()])) : null;
    return { account: label ? await hash(label) : null, anchor, url: location.origin + location.pathname };
  });
  return { ...out.result, documentId: out.documentId };
}
async function scope() {
  if (!await chrome.permissions.contains(access)) return null;
  const sourcePage = await evidence({ tabId: source });
  if (!isTarget(sourcePage.url, leaf)) return null;
  return sourcePage.account || sourcePage.documentId;
}
async function load(id, point, prepare, verifyAnchor) {
  guard();
  if (session) {
    remaining = session.remaining;
    reason = session.reason;
    skipHTTP = !!reason;
  }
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
    if (verifyAnchor) {
      let item;
      for (let i = 0; i < 10; i++) {
        guard();
        item = await evidence(target);
        if (item.anchor) break;
        await wait(300);
      }
      return isTarget(item.url, id) && (!item.account || item.account === account) &&
        item.anchor === verifyAnchor;
    }
    active = target;
    guard();
    // The isolated world may make one ordinary same-origin request for THIS
    // conversation. No auth extraction, network interception or redirect following.
    const pageReason = reason;
    const { result: status } = await inject(
      target,
      async (id, site, skip, remaining, owner) => {
        const here = location.pathname;
        if (location.origin !== site || !here.replace(/\/$/, '').endsWith('/c/' + id)) return -1;
        if (document.getElementById('local-chat-export-v2') || globalThis.threadPickTraceData) return -2;
        const job = (globalThis.threadPickTraceData = { owner, here, remaining, abort: new AbortController() });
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
            signal: AbortSignal.any([job.abort.signal, AbortSignal.timeout(15000)]),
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
      remaining,
      owner,
    );
    if (status < 0) {
      active = null;
      throw Error(status === -2 ? '请先关闭当前页面上的旧扫描面板。' : '原会话已切换。');
    }
    if ([401, 403, 404, 429].includes(status)) {
      skipHTTP = true;
      reason = 'HTTP ' + status;
      await session?.refuse(status);
    }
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
    await chrome.scripting.executeScript({ target, files: ['audit.js', 'media.js', 'scan.js'] });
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
    async function transfer(ref) {
      if (ref.state !== 'saved') return;
      try {
        if (
          !Number.isSafeInteger(ref.size) ||
          ref.size < 1 ||
          ref.size > remaining ||
          ref.size > 64 * 1024 * 1024
        )
          throw Error();
        const bytes = new Uint8Array(ref.size);
        for (let start = 0; start < bytes.length; start += 192 * 1024) {
          guard();
          const { result: chunk } = await inject(
            target,
            (slot, start) => {
              const job = globalThis.threadPickTraceData;
              if (job?.here !== location.pathname) return null;
              const bytes = job.payloads[slot].subarray(start, start + 192 * 1024);
              let raw = '';
              for (let i = 0; i < bytes.length; i += 8192)
                raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
              return btoa(raw);
            },
            ref.slot,
            start,
          );
          if (typeof chunk !== 'string') throw Error();
          const binary = atob(chunk);
          if (binary.length !== Math.min(192 * 1024, bytes.length - start)) throw Error();
          for (let i = 0; i < binary.length; i++) bytes[start + i] = binary.charCodeAt(i);
        }
        ref.bytes = bytes;
        remaining -= bytes.length;
      } catch (e) {
        guard();
        ref.state = 'transfer_error';
      }
    }
    for (const ref of dom?.assets?.refs || []) await transfer(ref);
    const data = await prepare({ doc, dom: dom?.error ? null : dom, status, pageReason }, async file => {
      guard();
      const { result } = await inject(target, file => {
        const job = globalThis.threadPickTraceData;
        if (job?.here !== location.pathname || !job.media) return;
        job.payloads ??= [];
        return job.media.structured(file);
      }, file);
      guard();
      if (!result) return { state: 'unavailable' };
      await transfer(result);
      return result;
    });
    if (session) {
      const item = await evidence(target);
      if (!isTarget(item.url, id) || (item.account && item.account !== account)) abort();
      data.anchor = item.anchor;
    }
    return data;
  } finally {
    if (active) await inject(active, cleanPage, owner).catch(() => {});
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
  skipHTTP = route.pageOnly;
  reason = route.pageOnly ? 'page_only' : '';
  remaining = TRACE_LIMIT;
  q('html').hidden =
    q('grant').hidden =
    q('again').hidden =
    q('save').hidden =
    q('report').hidden =
      true;
  q('cancel').hidden = false;
  q('result').textContent = '';
  try {
    if (globalThis.indexedDB) {
      account = await scope();
      session = await startTrace({
        leaf, route, account, guard, authorize: async () => await scope() === account,
        verify: (id, anchor) => load(id, null, null, anchor),
        event: phase => {
          if (phase.endsWith('.reused')) q('result').textContent += '已核验并复用本地断点。\n';
        },
      });
    }
    const { html, report, summary, blob } = await liveArchive({
      session,
      leaf,
      load,
      route,
      guard,
      cached: plan.cached || [],
      progress: (id, n) => {
        q('stage').textContent = '正在核对第 ' + n + ' 层';
        q('result').textContent += '第 ' + n + ' 层\n';
      },
      confirm: async (from, to, row) => {
        guard();
        await chrome.tabs.update(own.id, { active: true });
        guard();
        return window.confirm(
          '区块 ' +
            row +
            ' 有独立接续链接，请核对上游。\n当前 ' +
            from +
            '\n拟读取 ' +
            site +
            '/c/' +
            to +
            '\n取消将保留现有内容并标记中断。',
        );
      },
    });
    guard();
    if (session && await scope() !== account) abort();
    const review = report.state === 'review';
    const base = 'ThreadPick-' + leaf.slice(0, 8) + '-追溯' + (review ? '_待核对' : '');
    q('stage').textContent = review ? '已生成待核对稿' : '已核对可见路径';
    q('info').textContent = summary.status + ' 解压 ZIP 后打开 index.html。';
    q('result').textContent += report.warnings.join('\n');
    q('html').hidden = q('report').hidden = q('save').hidden = false;
    q('report').onclick = () =>
      download(base + '.json', JSON.stringify(report, null, 2), 'application/json');
    q('html').onclick = () => download(base + '.html', html, 'text/html');
    q('save').onclick = () => download(base + '.zip', blob, 'application/zip');
    await chrome.tabs.update(own.id, { active: true });
    guard();
    q('save').onclick();
    if (!report.live.failed.length) await session?.close(true);
  } catch (e) {
    q('stage').textContent = e.name === 'AbortError' ? '已停止' : '追溯未完成';
    q('info').textContent = e.message;
    await chrome.tabs.update(own.id, { active: true }).catch(() => {});
  } finally {
    await session?.close().catch(() => {});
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
else if (!canUse('upstream_trace', await readEntitlements())) {
  q('stage').textContent = '上游追溯需要 Pro';
  q('info').textContent = '请在扩展弹窗中点击「升级 Pro」，激活后重新打开追溯。';
}
else {
  q('target-id').textContent =
    '起点 · ' + leaf + (route.ids.length ? ' · 已配置 ' + route.ids.length + ' 层' : ' · 自动识别');
  if (await chrome.permissions.contains(access)) run();
  else {
    q('stage').textContent = '首次追溯需要网站权限';
    q('grant').hidden = false;
  }
}
