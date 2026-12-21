import { identify, validate, toMarkdown as renderMarkdown, filename } from './adapters/schema.js';
import { toHTML } from './popup-html.js';
import { readExport } from './reader.js';

export { identify, validate, toHTML };
export { isPro } from './license.js';

// Chrome serializes this function. It runs in the same isolated world as the adapter files.
export async function capture(target, includeThinking, requestId, onProgress) {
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
      const alive = onProgress ? onProgress(text) : await chrome.runtime.sendMessage({ type: 'threadpick-progress', requestId, text })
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

// Check the exact offset table that inspection and handoff will consume.
export function toMarkdown(conv, options) {
  const text = renderMarkdown(conv, options);
  if (options?.indexed) {
    const { rows } = readExport(text, conv.id);
    if (rows.length !== conv.messages.length || rows.some((row, i) => row.role !== conv.messages[i].role)) {
      throw Error('Markdown 消息索引与会话不一致，已停止导出。');
    }
  }
  return text;
}

export function download(conv, format, text) {
  const type = format === 'md' ? 'text/markdown' : 'text/html';
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([text], { type: type + ';charset=utf-8' }));
  link.download = filename(conv, format);
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

// A user message starts a round. Keep any leading assistant messages as their own round.
export function roundCount(messages) {
  return Number(messages[0]?.role === 'assistant') + messages.filter(m => m.role === 'user').length;
}

export function selectMessages(conv, { start = 1, end = roundCount(conv.messages), assistant = false }) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || start > end ||
      end > roundCount(conv.messages)) throw Error('指定轮次超出当前会话范围。');
  let round = 0;
  const messages = conv.messages.filter(m => {
    if (!round || m.role === 'user') round++;
    return round >= start && round <= end && (!assistant || m.role === 'assistant');
  });
  if (!messages.length) throw Error('所选范围内没有可导出的消息。');
  if (messages.length === conv.messages.length) return conv;
  const scope = '仅导出第 ' + start + ' 至 ' + end + ' 轮' + (assistant ? '的助手回复' : '') + '。';
  return { ...conv, messages, filtered: true, warnings: [...conv.warnings, scope] };
}

export function report(conv, count) {
  const n = conv.messages.length;
  const problems = [...conv.warnings];
  if (conv.partial && !problems.length) problems.push('可能缺少历史消息，请核对首尾。');
  const summary = count + ' / ' + n + ' 条 · 来源：' + conv.source.toUpperCase();
  return problems.length ? '需核对：' + summary + '\n' + problems.join('\n') :
    (count === n ? '✓ 完整性校验通过：' : '✓ 已筛选：') + summary;
}

export function openOutput(conv, includeThinking, vault = false) {
  return chrome.runtime.sendMessage({ type: 'threadpick-output', conv, includeThinking, vault })
    .then(ok => { if (!ok) throw Error('无法打开离线导出视图，请重试。'); });
}
