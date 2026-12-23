import './audit.js';
import { diagnostics } from './adapters/schema.js';
import { toMarkdown, toHTML } from './export.js';

const encoder = new TextEncoder();
const single = 15 * 1024 * 1024, total = 100 * 1024 * 1024;
const imageTypes = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'image/avif': 'avif', 'image/bmp': 'bmp' };
const safe = s => Array.from(String(s).replace(/(?:https?:|blob:|data:)\S+/gi, 'file')
  .replace(/[^\p{L}\p{N}._-]/gu, '_')).slice(0, 60).join('') || 'file';
class AssetError extends Error {}
const noAddress = '没有可读取的文件地址';
const limit = () => new AssetError('单文件超过 15 MiB');
const full = () => new AssetError('归档超过 100 MiB');

function source(src, origin) {
  if (!src || typeof src !== 'string') throw new AssetError(noAddress);
  if (src.length > single * 4) throw limit();
  const url = new URL(src, origin);
  if (url.protocol === 'data:') return url;
  if (!['https:', 'http:', 'blob:'].includes(url.protocol) || url.origin !== origin ||
      url.username || url.password) throw new AssetError('跨域或不支持的地址');
  // A file link must never be able to download the session, conversations or account data.
  if (url.protocol !== 'blob:') {
    const path = decodeURIComponent(url.pathname);
    if (/[%\\]|\/\.\.?(\/|$)|\/(?:auth|session|account|conversation|settings|admin)(?:\/|$)/i.test(path) ||
        (/^\/(?:api|backend-api)\//i.test(path) && !/^\/(?:api|backend-api)\/(?:files?|assets?|images?)\//i.test(path))) {
      throw new AssetError('非资源地址');
    }
  }
  return url;
}

async function getAsset(item, origin, signal, remaining) {
  if (item.kind === 'canvas' && typeof item.text === 'string') {
    if (item.text.length > single) throw limit();
    const bytes = encoder.encode(item.text);
    if (bytes.length > single) throw limit();
    return { bytes, type: 'text/plain' };
  }
  const url = source(item.src, origin);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timer = setTimeout(cancel, 15000);
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const local = url.protocol === 'data:' || url.protocol === 'blob:';
    const response = await fetch(url.href, {
      credentials: local ? 'omit' : 'same-origin', mode: local ? 'cors' : 'same-origin',
      redirect: 'error', cache: 'no-store', signal: controller.signal, referrerPolicy: 'no-referrer',
    });
    if (!response.ok || !response.body) throw new AssetError('HTTP ' + response.status);
    const type = response.headers.get('content-type')?.split(';')[0].toLowerCase() || '';
    if (item.kind === 'image' && !imageTypes[type]) throw new AssetError('图片格式不可用');
    if (!local && /html|xml/.test(type)) throw new AssetError('响应不是可用文件');
    function check(size) {
      if (size > single) throw limit();
      if (size > remaining) throw full();
    }
    check(Number(response.headers.get('content-length')));
    const reader = response.body.getReader(), chunks = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      check(size);
      chunks.push(value);
    }
    if (!size) throw new AssetError('文件为空');
    return { bytes: new Uint8Array(await new Blob(chunks).arrayBuffer()), type };
  } finally {
    clearTimeout(timer);
    controller.abort();
    signal?.removeEventListener('abort', cancel);
  }
}

async function sha256(bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, n => n.toString(16).padStart(2, '0')).join('');
}

function basename(name, type) {
  const stem = safe(name);
  const ext = imageTypes[type];
  if (ext) return stem.replace(/\.(png|jpe?g|webp|gif|avif|bmp)$/i, '') + '.' + ext;
  // Store active formats (including Canvas HTML) as inert source text.
  return /\.(?:pdf|txt|md|csv|docx|xlsx|pptx|zip|json)$/i.test(stem) ? stem : stem + '.txt';
}

export async function archive(conv, { includeThinking = false, signal, progress = () => {} } = {}) {
  const { platform, id, title, url, source, exportedAt, lineage, warnings } = conv;
  const root = safe(title) + '-' + safe(id) + '/';
  const rows = conv.branches ? conv.branches.flatMap(b => b.messages) : [...conv.messages];
  const panels = { media: conv.panels };
  if (conv.panels?.length) rows.push(panels);
  const entries = [], failed = [], seen = new Map(), downloaded = new Map();
  // Stored ZIP, no compression. Include both directory headers in the byte budget.
  const cost = (name, bytes) => bytes.length + 76 + encoder.encode(root + name).length * 2;
  let used = 22;
  const originalWarnings = warnings.length;
  const original = diagnostics(conv);
  const locations = new Map();
  for (const branch of conv.branches || [{ messages: conv.messages }]) {
    branch.messages.forEach((row, index) => locations.set(row, {
      messageIndex: row.originalNumber ?? index + 1, ...(conv.branches && { branchIndex: branch.index }),
    }));
  }
  for (const row of new Set(rows)) {
    const items = [...(row.media || [])];
    const mediaNames = new Set(items.map(item => item.name));
    for (const name of new Set(row.attachments || [])) {
      if (!mediaNames.has(name)) items.push({ name, kind: 'file' });
    }
    for (const [index, item] of items.entries()) {
      signal?.throwIfAborted();
      const name = safe(item.name || '附件');
      // Share successfully downloaded bytes, but count failures per message.
      const sourceKey = item.src ? 'url:' + item.src : item.text ? 'text:' + item.text : null;
      const key = JSON.stringify(row.id ?? null) + ':' + (sourceKey || 'missing:' + index + ':' + name);
      if (sourceKey && downloaded.has(sourceKey)) seen.set(key, downloaded.get(sourceKey));
      if (!seen.has(key)) {
        progress('正在归档第 ' + (seen.size + 1) + ' 个文件…');
        try {
          const { bytes, type } = await getAsset(item, new URL(url).origin, signal, total - used);
          const path = 'assets/' + String(entries.length + 1).padStart(2, '0') + '_' + basename(name, type);
          if (used + cost(path, bytes) > total) throw full();
          const meta = { path, name, size: bytes.length, sha256: await sha256(bytes) };
          const asset = { path, name, image: !!imageTypes[type] };
          entries.push({ meta, bytes, asset });
          used += cost(path, bytes);
          if (sourceKey) downloaded.set(sourceKey, asset);
          seen.set(key, asset);
        } catch (error) {
          signal?.throwIfAborted();
          // Do not expose a failing URL or signed query from a browser exception.
          const reason = error instanceof AssetError ? error.message : '地址失效、超时或无法读取';
          const label = String(item.name || '附件').replace(/(?:https?:|blob:|data:)\S+/gi, 'file');
          // Preserve independent anonymous assets without exposing message or file IDs.
          const location = label === '媒体' ? { ...locations.get(row), mediaIndex: index + 1 } : {};
          failed.push({ name: label, reason, ...location });
          if (reason === noAddress) row.hasNote = true;
          else row.hasIssue = true;
          seen.set(key, null);
        }
      }
      const asset = seen.get(key);
      if (asset && !row.assets?.includes(asset)) (row.assets ??= []).push(asset);
    }
  }
  while (true) {
    signal?.throwIfAborted();
    // Rebuild summaries if the final size budget evicts another asset.
    warnings.length = originalWarnings;
    const issues = [...original.issues], notes = [...original.notes];
    const counts = new Map();
    for (const { reason } of failed) counts.set(reason, (counts.get(reason) || 0) + 1);
    if (counts.has(noAddress)) {
      const note = '另有 ' + counts.get(noAddress) + ' 个附件无页面直链，已保留文件名占位（详见 manifest.json）';
      notes.push(note);
      warnings.push(note);
      counts.delete(noAddress);
    }
    for (const [reason, count] of counts) {
      const issue = '未取回 ' + count + ' 个附件（' + reason + '）';
      issues.push(issue);
      warnings.push(issue);
    }
    Object.assign(conv, { issues, notes, partial: issues.length > 0 });
    conv.panelAssets = panels.assets;
    const docs = [['conversation.md', encoder.encode(toMarkdown(conv, { includeThinking, indexed: true }))],
      ['conversation.html', encoder.encode(toHTML(conv, { includeThinking }))]];
    const files = await Promise.all(docs.map(async ([path, bytes]) =>
      ({ path, size: bytes.length, sha256: await sha256(bytes) })));
    files.push(...entries.map(e => e.meta));
    const manifest = { platform, id, title, url, source, exportedAt, lineage,
      messageCount: conv.messages.length, selection: conv.selection, roundRange: conv.roundRange, assistantOnly: conv.assistantOnly,
      rangeRequested: conv.rangeRequested, files, failed, warnings, issues, notes, partial: conv.partial,
      status: conv.partial ? '导出完成（需核对）' : '导出完成（完整）', emptyShells: conv.emptyShells };
    docs.push(['manifest.json', encoder.encode(JSON.stringify(manifest, null, 2))]);
    const size = docs.reduce((n, [path, bytes]) => n + cost(path, bytes), used);
    if (size <= total && files.length < 65535) {
      signal?.throwIfAborted();
      progress('正在生成离线归档…');
      return globalThis.threadPickAudit.pack([...docs, ...entries.map(e => [e.meta.path, e.bytes])]
        .map(([path, bytes]) => [root + path, bytes]));
    }
    if (!entries.length) throw new AssetError('会话正文超过 ZIP 容量上限，请按轮次分段导出。');
    const removed = entries.pop();
    used -= cost(removed.meta.path, removed.bytes);
    for (const row of rows) if (row.assets?.includes(removed.asset)) {
      row.hasIssue = true;
      row.assets = row.assets.filter(a => a !== removed.asset);
    }
    failed.push({ name: removed.meta.name, reason: full().message });
  }
}
