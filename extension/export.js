import { identify, validate, toMarkdown as renderMarkdown, filename } from './adapters/schema.js';
import { toHTML } from './popup-html.js';
import { readExport } from './reader.js';

export { identify, validate, toHTML };
export { EXPORT_FEATURES, getEntitlementState, canUse, showProBadge } from './entitlements.js';

// Chrome serializes this function. It runs in the same isolated world as the adapter files.
export async function capture(target, includeThinking, requestId, onProgress, options = {}) {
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
      options.signal?.throwIfAborted();
      if (onProgress) onProgress(text);
      else if (requestId) chrome.runtime.sendMessage({ type: 'threadpick-progress', requestId, text }).catch(() => {});
      if (!current()) throw Error(changed.error);
    }, current, options);
    if (!current()) return changed;
    if (options.inspectOnly) return data;
    for (const rows of [data.messages, ...(data.branches || []).map(b => b.messages)]) {
      for (const row of rows) {
        if (!includeThinking) delete row.thinking;
        if (!options.archive) delete row.media;
      }
    }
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
  link.href = URL.createObjectURL(text instanceof Blob ? text : new Blob([text], { type: type + ';charset=utf-8' }));
  link.download = filename(conv, format);
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

// A user message starts a round. Keep any leading assistant messages as their own round.
export function roundCount(messages) {
  return Number(messages[0]?.role === 'assistant') + messages.filter(m => m.role === 'user').length;
}

export function selectMessages(conv, options) {
  const { start = 1, end = roundCount(conv.messages), assistant = false } = options;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || start > end ||
      end > roundCount(conv.messages)) throw Error('指定轮次超出当前会话范围。');
  if (!assistant && options.start === undefined && options.end === undefined) return conv;
  function filter(rows) {
    let round = 0;
    return rows.filter(m => {
      if (!round || m.role === 'user') round++;
      return round >= start && round <= (options.end ?? Infinity) && (!assistant || m.role === 'assistant');
    });
  }
  const messages = filter(conv.messages);
  if (!messages.length) throw Error('所选范围内没有可导出的消息。');
  const branches = conv.branches?.map(b => {
    const rows = b.isCurrent ? messages : filter(b.messages);
    if (!rows.length) throw Error('分支 ' + b.index + ' 在当前筛选范围内没有消息，请调整筛选条件。');
    return { ...b, messages: rows, messageCount: rows.length };
  });
  if (messages.length === conv.messages.length &&
      !branches?.some((b, i) => b.messages.length !== conv.branches[i].messages.length)) return conv;
  const scope = assistant && options.end === undefined ? '仅导出助手回复。' :
    '仅导出第 ' + start + ' 至 ' + end + ' 轮' + (assistant ? '的助手回复' : '') + '。';
  const selected = { ...conv, messages, filtered: true, warnings: [...conv.warnings, scope] };
  if (branches) selected.branches = branches;
  if (selected.branchLabel) selected.branchLabel = selected.branchLabel.split('「')[0].split(' · 共')[0];
  return selected;
}

export function report(conv, count) {
  const n = conv.messages.length;
  const problems = [...conv.warnings];
  if (conv.partial && !problems.length) problems.push('可能缺少历史消息，请核对首尾。');
  const summary = (conv.branches ? conv.branches.length + ' 条分支 · 当前分支 ' : '') +
    count + ' / ' + n + ' 条 · 来源：' + conv.source.toUpperCase() +
    (conv.lineage ? ' · 上游 ' + (conv.lineage.length - 1) + ' 层' : '');
  return problems.length ? '需核对：' + summary + '\n' + problems.join('\n') :
    (count === n ? '✓ 完整性校验通过：' : '✓ 已筛选：') + summary;
}

export function openOutput(conv, includeThinking, vault = false) {
  return chrome.runtime.sendMessage({ type: 'threadpick-output', conv, includeThinking, vault })
    .then(ok => { if (!ok) throw Error('无法打开离线导出视图，请重试。'); });
}

export function writeClipboard({ md, html }) {
  if (!html) return navigator.clipboard.writeText(md);
  return navigator.clipboard.write([new ClipboardItem({
    'text/html': new Blob([html], { type: 'text/html' }),
    'text/plain': new Blob([md], { type: 'text/plain' }),
  })]);
}
