import { identify, validate, toMarkdown, filename } from './adapters/schema.js';
import { toHTML } from './page.js';

const el = id => document.getElementById(id);
const status = text => { el('status').textContent = text; };

// Chrome serializes this function. It runs in the same isolated world as the adapter files.
async function capture(target, includeThinking, requestId) {
  const href = location.href;
  const current = () => location.href === href &&
    location.origin + location.pathname.replace(/\/$/, '') === target.url;
  const changed = { error: '会话已切换，请重新打开扩展。' };
  if (!current()) return changed;
  if (globalThis.threadPickReading) return { error: '正在读取会话，请稍后再试。' };
  globalThis.threadPickReading = true;
  try {
    const read = target.platform === 'chatgpt' ? globalThis.threadPickChatGPT : globalThis.threadPickGemini;
    const data = await read(target, async text => {
      // A popup can disappear mid-read. Do not continue scrolling or start another
      // authenticated request if the initiating popup is no longer listening.
      const alive = await chrome.runtime.sendMessage({ type: 'threadpick-progress', requestId, text })
        .catch(() => false);
      if (alive !== true) throw Error('导出弹窗已关闭。');
      if (!current()) throw Error(changed.error);
    }, current);
    if (!current()) return changed;
    if (!includeThinking) for (const row of data.messages) delete row.thinking;
    return { ...data, title: data.title || target.id, platform: target.platform,
      id: target.id, url: target.url, exportedAt: new Date().toISOString() };
  } catch (e) {
    return { error: e.message || '读取会话失败。' };
  } finally {
    globalThis.threadPickReading = false;
  }
}

async function assertActive(tab) {
  const [now] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (now?.id !== tab.id || now.url !== tab.url || now.pendingUrl) {
    throw Error('会话已切换，请重新打开扩展。');
  }
}

async function readTab(tab, target, includeThinking) {
  const tabId = tab.id;
  const files = ['adapters/dom.js'];
  if (target.platform === 'chatgpt') files.push('recovery.js');
  files.push('adapters/' + target.platform + '.js');
  const [frame] = await chrome.scripting.executeScript({ target: { tabId }, world: 'ISOLATED', files })
    .catch(() => { throw Error('无法访问此标签页，请刷新会话并检查扩展权限。'); });
  if (!frame?.documentId) throw Error('无法定位会话，请刷新后重试。');
  const requestId = crypto.randomUUID();
  function progress(msg, sender, respond) {
    if (msg?.type !== 'threadpick-progress' || msg.requestId !== requestId ||
        sender.id !== chrome.runtime.id || sender.tab?.id !== tabId ||
        sender.documentId !== frame.documentId || sender.frameId !== 0) return;
    status(msg.text);
    respond(true);
  }
  chrome.runtime.onMessage.addListener(progress);
  try {
    const [reply] = await chrome.scripting.executeScript({
      target: { tabId, documentIds: [frame.documentId] }, world: 'ISOLATED',
      func: capture, args: [target, includeThinking, requestId],
    }).catch(() => { throw Error('页面已变化或读取中断，请重新打开扩展。'); });
    if (reply?.result?.error) throw Error(reply.result.error);
    await assertActive(tab);
    return validate(reply?.result);
  } finally {
    chrome.runtime.onMessage.removeListener(progress);
  }
}

function download(conv, format, text) {
  const type = format === 'md' ? 'text/markdown' : 'text/html';
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([text], { type: type + ';charset=utf-8' }));
  link.download = filename(conv, format);
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

async function start() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const target = identify(tab?.url);
  if (!target) {
    el('unsupported').hidden = false;
    status('');
    return;
  }
  const chat = target.platform === 'chatgpt';
  el('conversation').hidden = el('platform').hidden = false;
  el('platform').textContent = chat ? 'ChatGPT' : 'Gemini';
  el('title').textContent = tab.title || target.id;
  el('id').textContent = 'ID · ' + target.id;
  status('导出期间请保持弹窗打开。');
  el('legacy').hidden = !chat;
  el('legacy').onclick = async () => {
    const ok = await chrome.runtime.sendMessage({ type: 'threadpick-panel', tabId: tab.id, url: target.url }).catch(() => false);
    if (ok) window.close();
    else status('无法打开扫描面板，请刷新会话后重试。');
  };
  let pendingCopy;
  chrome.tabs.onUpdated?.addListener((id, info) => {
    if (id === tab.id && (info.url || info.status === 'loading')) pendingCopy = null;
  });
  el('thinking').onchange = () => { pendingCopy = null; };
  for (const format of ['md', 'html', 'copy']) {
    el(format).onclick = async () => {
      const controls = document.querySelectorAll('button,input');
      controls.forEach(n => n.disabled = true);
      try {
        // A retry must also check the active page before using cached conversation text.
        try {
          await assertActive(tab);
        } catch (error) {
          pendingCopy = null;
          throw error;
        }
        if (format !== 'copy' || !pendingCopy) {
          pendingCopy = null;
          el('stats').textContent = el('warnings').textContent = '';
          status('正在读取当前会话…');
          const includeThinking = el('thinking').checked;
          const conv = await readTab(tab, target, includeThinking);
          const n = conv.messages.length, users = conv.messages.filter(m => m.role === 'user').length;
          el('title').textContent = conv.title;
          el('stats').textContent = `共 ${n} 条（用户 ${users} / 助手 ${n-users}）· 来源：${conv.source.toUpperCase()}`;
          el('warnings').textContent = conv.warnings.join('\n');
          const text = format === 'html' ? toHTML(conv, { includeThinking }) :
            toMarkdown(conv, { includeThinking, indexed: format === 'md' });
          if (format !== 'copy') {
            download(conv, format, text);
            status('已请求下载，请查看浏览器下载列表。');
            return;
          }
          pendingCopy = text;
        }
        // If transient activation expired during a long read, retry on a fresh click.
        await navigator.clipboard.writeText(pendingCopy);
        pendingCopy = null;
        status('已复制 Markdown。');
      } catch (e) {
        status(pendingCopy ? '复制受限，请再次点击复制，或下载 Markdown。' : e.message);
      } finally {
        controls.forEach(n => n.disabled = false);
      }
    };
  }
}

start().catch(() => status('无法识别标签页，请重新打开扩展。'));
