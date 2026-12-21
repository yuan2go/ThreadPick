'use strict';
const allowed = (u) => {
  try {
    const url = new URL(u);
    return (
      /^https:\/\/(?:(?:www\.)?chatgpt\.com|chat\.openai\.com)$/.test(url.origin) &&
      /\/(?:c|share|chat|conversation|thread)\/[a-zA-Z0-9_-]+\/?$/.test(url.pathname)
    );
  } catch {
    return false;
  }
};
if (chrome.runtime?.onConnect) importScripts('checkpoints.js');
async function badge(tabId, text, title) {
  await chrome.action.setBadgeText({ tabId, text });
  await chrome.action.setTitle({ tabId, title });
}
async function launch(tab, audit) {
  if (!Number.isInteger(tab?.id)) return;
  if (!allowed(tab.url)) {
    await badge(tab.id, '?', '请打开有独立链接的 ChatGPT 会话后再点击');
    return chrome.runtime?.openOptionsPage();
  }
  try {
    await badge(tab.id, '', '拾谈 · 导出此会话');
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => location.origin + location.pathname,
    });
    const u = new URL(tab.url);
    if (!result?.documentId || result.result !== u.origin + u.pathname) {
      return badge(tab.id, '!', '页面发生变化，请重新点击');
    }
    const files = audit
      ? ['page.js', 'audit.js', 'start-audit.js', 'scan.js']
      : ['page.js', 'audit.js', 'scan.js'];
    await chrome.scripting.executeScript({
      target: { tabId: tab.id, documentIds: [result.documentId] },
      files,
    });
    return true;
  } catch {
    await badge(tab.id, '!', '无法启动，请刷新会话并检查扩展权限').catch(() => {});
  }
}
chrome.action.onClicked.addListener((tab) => launch(tab, false));
// With default_popup Chrome no longer emits onClicked. Keep the original panel accessible.
chrome.runtime?.onMessage?.addListener((msg, sender, respond) => {
  if (msg?.type !== 'threadpick-panel' || sender.id !== chrome.runtime.id ||
      sender.url !== chrome.runtime.getURL('popup.html') || !Number.isInteger(msg.tabId)) return;
  chrome.tabs.get(msg.tabId).then(tab => {
    if (!tab.active || !allowed(tab.url)) return false;
    const u = new URL(tab.url);
    if (u.origin + u.pathname.replace(/\/$/, '') !== msg.url) return false;
    return launch(tab, false);
  }).then(ok => respond(!!ok), () => respond(false));
  return true;
});
async function launchTrace(tab) {
  const url = new URL(tab.url);
  const id = url.pathname.match(/^\/(?:[\w-]+\/)*c\/([\w-]{1,150})\/?$/)?.[1];
  if (url.origin !== 'https://chatgpt.com' || !id)
    return badge(tab.id, '?', '请在 ChatGPT 会话中启动追溯');
  await chrome.tabs.create({ url: chrome.runtime.getURL('trace.html#' + tab.id + '/' + id) });
}
chrome.commands?.onCommand.addListener((command, tab) => {
  if (command === 'trace' && tab?.url) return launchTrace(tab);
  if (command === 'audit') return launch(tab, true);
});

// A local extension page owns the file input. Never send backup data to a website.
chrome.runtime?.onMessage?.addListener((message, sender, reply) => {
  if (
    !['threadpick-recover', 'threadpick-branches', 'threadpick-trace'].includes(message?.type) ||
    sender.id !== chrome.runtime.id ||
    sender.frameId !== 0 ||
    !sender.tab ||
    !allowed(sender.url)
  )
    return;
  if (message.type === 'threadpick-trace') {
    launchTrace({ id: sender.tab.id, url: sender.url }).then(
      () => reply(true),
      () => reply(false),
    );
    return true;
  }
  if (message.type === 'threadpick-branches') {
    chrome.tabs.create({ url: chrome.runtime.getURL('inspect.html#branches') });
    return;
  }
  const id = new URL(sender.url).pathname.split('/').filter(Boolean).at(-1);
  chrome.tabs.create({ url: chrome.runtime.getURL('inspect.html#recover=' + id) });
});

// Hand off once in memory. Closing the popup must not close the system print dialog.
const jobs = new Map();
chrome.runtime?.onMessage?.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return;
  const page = chrome.runtime.getURL('print.html#');
  if (message?.type === 'threadpick-take' && sender.url === page + message.id) {
    const job = jobs.get(message.id);
    jobs.delete(message.id);
    respond(job);
  }
  if (message?.type !== 'threadpick-output') return;
  const id = crypto.randomUUID();
  jobs.set(id, { conv: message.conv, includeThinking: message.includeThinking, vault: message.vault });
  setTimeout(() => jobs.delete(id), 30000);
  chrome.tabs.create({ url: page + id }).then(() => respond(true), () => {
    jobs.delete(id);
    respond(false);
  });
  return true;
});

// The document owns the job. The worker may suspend between status requests.
const copies = new Map();
chrome.tabs?.onRemoved?.addListener(id => copies.delete(id));
chrome.tabs?.onUpdated?.addListener((id, change) => {
  if (change.url || change.status === 'loading') copies.delete(id);
});

function canonical(raw) {
  const url = new URL(raw);
  return url.origin + url.pathname.replace(/\/$/, '');
}

// Chrome keeps sender.url at initial document creation after SPA pushState.
// Use the latest tab URL when available and recheck the route in the document.
function matchesSender(sender, url) {
  return !!sender.url && new URL(sender.url).origin === new URL(url).origin &&
    !sender.tab.pendingUrl && (!sender.tab.url || canonical(sender.tab.url) === url);
}

async function dispatchExport(msg, documentId) {
  const { tabId, target, format, options, requestId } = msg;
  if (msg.type === 'threadpick-start-export') {
    const job = { target, format, options, requestId };
    // These documents have already loaded the isolated adapters and dock.
    if (documentId || options.batch) {
      return chrome.tabs.sendMessage(tabId, { type: 'threadpick-run-task', job }, documentId ? { documentId } : { frameId: 0 });
    }
    const tab = await chrome.tabs.get(tabId);
    if (tab.pendingUrl || !tab.url || canonical(tab.url) !== target.url) throw Error('会话已切换，请重新打开扩展。');
    const files = ['adapters/dom.js', ...(target.platform === 'chatgpt' ?
      ['adapters/tree.js', 'adapters/upstream.js', 'adapters/chatgpt.js'] : ['adapters/gemini.js'])];
    const [frame] = await chrome.scripting.executeScript({ target: { tabId }, world: 'ISOLATED', files });
    if (!frame?.documentId) throw Error('无法定位会话，请刷新后重试。');
    const [reply] = await chrome.scripting.executeScript({
      target: { tabId, documentIds: [frame.documentId] }, world: 'ISOLATED',
      func: async job => (await import(chrome.runtime.getURL('task.js'))).start(job),
      args: [job],
    });
    if (!reply?.result) throw Error('无法启动导出，请刷新会话页后重试。');
    return reply.result;
  }
  const cached = copies.get(tabId);
  const status = await chrome.tabs.sendMessage(tabId, {
    type: msg.type, url: target.url, requestId, recover: !cached || cached.requestId !== requestId,
  }, { frameId: 0 }).catch(() => null);
  if (status?.ready && cached?.url === target.url && cached.requestId === requestId &&
      status.requestId === requestId && msg.type === 'threadpick-export-status') {
    status.payload = cached.payload;
  }
  return status;
}

chrome.runtime?.onMessage?.addListener((msg, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return;
  if (msg?.type === 'threadpick-dock-export') {
    // Only dispatch to the sender's own top frame. The page task verifies the
    // canonical URL again and checks all feature gates before reading anything.
    if (sender.frameId !== 0 || !sender.tab || !sender.documentId || !msg.target?.url ||
        !matchesSender(sender, msg.target.url) || !['md','html','pdf','zip','copy'].includes(msg.format)) return;
    dispatchExport({ ...msg, type: 'threadpick-start-export', tabId: sender.tab.id }, sender.documentId)
      .then(respond, error => respond({ error: error.message }));
    return true;
  }
  if (msg?.type === 'threadpick-copy-cache' && sender.frameId === 0 && sender.tab) {
    const id = sender.tab.id;
    if (msg.payload && matchesSender(sender, msg.url)) {
      copies.set(id, { requestId: msg.requestId, url: msg.url, payload: msg.payload });
    } else if (copies.get(id)?.requestId === msg.requestId) copies.delete(id);
    respond(true);
    return;
  }
  if (!['threadpick-start-export', 'threadpick-export-status', 'threadpick-export-stop',
        'threadpick-export-copied'].includes(msg?.type) ||
      sender.url !== chrome.runtime.getURL('popup.html') || !Number.isInteger(msg.tabId)) return;
  dispatchExport(msg).then(respond, error => respond({ error: error.message }));
  return true;
});
