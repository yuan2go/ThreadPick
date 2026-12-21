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
