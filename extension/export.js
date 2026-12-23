import { identify, validate, diagnostics, filterConversation, toMarkdown as renderMarkdown, filename } from './adapters/schema.js';
import { toHTML } from './popup-html.js';
import { readExport } from './reader.js';

export { identify, validate, toHTML };
export { roundCount } from './adapters/schema.js';
export { EXPORT_FEATURES, PRESET_FEATURES, getEntitlementState, canUse, showProBadge } from './entitlements.js';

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
  if (options?.indexed && options.preset !== 'notion') {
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

// Accept legacy callers with start/end/assistant and the schema's public option names.
export function selectMessages(conv, options = {}) {
  return filterConversation(conv, {
    selectedIndices: options.selectedIndices,
    selectedMessageIds: options.selectedMessageIds,
    preserveOriginalNumbers: options.preserveOriginalNumbers,
    startRound: options.startRound ?? options.start,
    endRound: options.endRound ?? options.end,
    assistantOnly: options.assistantOnly ?? options.assistant,
  });
}

export function report(conv, count) {
  const n = conv.messages.length;
  const { issues, notes } = diagnostics(conv);
  const summary = (conv.branches ? conv.branches.length + ' 条分支 · 当前分支 ' : '') +
    count + ' / ' + n + ' 条 · 来源：' + conv.source.toUpperCase() +
    (conv.lineage ? ' · 上游 ' + (conv.lineage.length - 1) + ' 层' : '');
  const status = issues.length ? '需核对：' : notes.length ? '✓ 导出完成（完整）· ' :
    count === n ? '✓ 完整性校验通过：' : '✓ 已筛选：';
  return [status + summary, ...issues, ...notes.map(note => '说明 · ' + note)].join('\n');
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
