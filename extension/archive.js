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

async function readAsset(item, origin, signal, remaining, fileFetch, metadata = false) {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timer = setTimeout(cancel, 15000);
  signal?.addEventListener('abort', cancel, { once: true });
  let status;
  try {
    let url;
    if (metadata) url = new URL(item.src, origin);
    else {
      const direct = new URL(item.src, origin);
      // Signed file CDN URLs must pass ordinary browser CORS. Never send
      // cookies or the ChatGPT authorization headers to another origin.
      const cdn = fileFetch && direct.protocol === 'https:' && !direct.username && !direct.password &&
        !direct.port && /^(?:[\w-]+\.)*oaiusercontent\.com$/i.test(direct.hostname);
      url = cdn ? direct : source(item.src, origin);
    }
    const local = url.protocol === 'data:' || url.protocol === 'blob:';
    const sameOrigin = !local && url.origin === origin;
    const response = await (fileFetch || fetch)(url.href, {
      credentials: sameOrigin ? 'same-origin' : 'omit', mode: sameOrigin ? 'same-origin' : 'cors',
      redirect: 'error', cache: 'no-store', signal: controller.signal, referrerPolicy: 'no-referrer',
    });
    status = response.status;
    if (!response.ok || !response.body || status === 206) throw new AssetError('HTTP ' + status);
    const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() || '';
    if (/html|xml/.test(type)) throw new AssetError('响应不是可用文件');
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
    const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
    const prefix = new TextDecoder().decode(bytes.subarray(0, 1024)).trimStart();
    if (/^(?:<!doctype\s+html|<html\b|<head\b|<body\b|<form\b)/i.test(prefix)) throw new AssetError('响应不是可用文件');
    if (metadata && (/json/.test(type) || prefix.startsWith('{'))) {
      let data;
      try { data = JSON.parse(new TextDecoder().decode(bytes)); } catch { /* Invalid envelope. */ }
      if (typeof data?.download_url !== 'string' || !data.download_url.trim()) throw new AssetError('未返回文件下载地址');
      const filename = [data.file_name, data.filename, data.name].find(n => typeof n === 'string' && n.trim());
      return { download: data.download_url, filename };
    }
    if ((/json/.test(type) || /^\{\s*"(?:error|detail|download_url)"\s*:/.test(prefix)) &&
        !/\.json$/i.test(item.name)) throw new AssetError('响应不是可用文件');
    if (item.kind === 'image' && !imageTypes[type] && type !== 'application/octet-stream') throw new AssetError('图片格式不可用');
    return { bytes, type };
  } catch (error) {
    if (error instanceof AssetError) error.status = status;
    throw error;
  } finally {
    clearTimeout(timer);
    controller.abort();
    signal?.removeEventListener('abort', cancel);
  }
}

async function getAsset(item, origin, signal, remaining, fileFetch) {
  if (item.kind === 'canvas' && typeof item.text === 'string') {
    if (item.text.length > single) throw limit();
    const bytes = encoder.encode(item.text);
    if (bytes.length > single) throw limit();
    return { bytes, type: 'text/plain' };
  }
  const candidates = [];
  if (item.src) candidates.push([item.src, false]);
  if (fileFetch) {
    const { fileId, conversationId, messageId, sandboxPath } = item;
    if (/^(?:file-|libfile_)[\w-]{1,180}$/.test(fileId)) {
      candidates.push(['/backend-api/files/' + fileId + '/download', true],
        ['/backend-api/files/download/' + fileId, true]);
    }
    if (/^[\w-]{1,150}$/.test(conversationId || '') && /^[\w-]{1,150}$/.test(messageId || '') &&
        /^\/mnt\/data\/[^\\?#%\x00-\x1f]+$/.test(sandboxPath) && !sandboxPath.split('/').includes('..')) {
      const query = new URLSearchParams({ conversation_id: conversationId, message_id: messageId, sandbox_path: 'sandbox:' + sandboxPath });
      candidates.push(['/backend-api/conversation/' + conversationId + '/interpreter/download?' + query, true]);
    }
  }
  let failure = new AssetError(noAddress);
  for (const [src, metadata] of candidates) {
    signal?.throwIfAborted();
    try {
      const result = await readAsset({ ...item, src }, origin, signal, remaining, fileFetch, metadata);
      if (!result.download) return result;
      const filename = result.filename && !/[\\/:\x00-\x1f]/.test(result.filename) ? result.filename : undefined;
      const binary = await readAsset({ ...item, name: filename || item.name, src: result.download }, origin, signal, remaining, fileFetch);
      return { ...binary, filename };
    } catch (error) {
      signal?.throwIfAborted();
      if ([401, 403, 429].includes(error.status) || /超过/.test(error.message)) throw error;
      failure = error;
    }
  }
  throw failure;
}

async function sha256(bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, n => n.toString(16).padStart(2, '0')).join('');
}

function basename(name, type, generated) {
  const stem = safe(name);
  const ext = imageTypes[type];
  if (ext) return stem.replace(/\.(png|jpe?g|webp|gif|avif|bmp)$/i, '') + '.' + ext;
  if (generated && /\.(?:sh|py|js|ts|jsonl|sql|yaml|yml|toml|log|tar|gz|7z|webp|png|jpe?g|gif|mp3|mp4|wav)$/i.test(stem)) return stem;
  // HTML and unrecognized active formats stay inert.
  return /\.(?:pdf|txt|md|csv|docx|xlsx|pptx|zip|json)$/i.test(stem) ? stem : stem + '.txt';
}

export async function archive(conv, { includeThinking = false, signal, progress = () => {}, fileFetch } = {}) {
  const { platform, id, url, source, exportedAt, lineage, warnings } = conv;
  const title = conv.title.replace(/\s+/g, ' ').trim();
  if (platform !== 'chatgpt' || source !== 'api') fileFetch = undefined;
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
      messageIndex: index + 1, ...(conv.branches && { branchIndex: branch.index }),
    }));
  }
  // Aggregate after branch/range selection. A later occurrence may supply
  // the original filename or direct URL missing from the first reference.
  const groups = new Map();
  for (const row of locations.keys()) {
    for (const item of row.media || []) {
      if (!item.fileId || (!item.libraryUrl && !fileFetch)) continue;
      const key = item.fileId;
      let group = groups.get(key);
      if (!group) {
        group = { item: { ...item }, indices: new Set(), refs: [] };
        groups.set(key, group);
      }
      const best = group.item;
      if (!best.src && item.src) best.src = item.src;
      if (!best.sandboxPath && item.sandboxPath) {
        const { sandboxPath, messageId, conversationId } = item;
        Object.assign(best, { sandboxPath, messageId, conversationId });
      }
      if (!best.libraryUrl && item.libraryUrl) best.libraryUrl = item.libraryUrl;
      if (/^(媒体|未命名文件|下载文件|图片)$/.test(best.name) || (!/\.\w+$/.test(best.name) && /\.\w+$/.test(item.name))) best.name = item.name;
      group.indices.add(locations.get(row).messageIndex);
      if (item.refIndex == null) item.refIndex = (row.fileRefs ??= []).push({ name: item.name, fileId: key }) - 1;
      group.refs.push(row.fileRefs[item.refIndex]);
    }
  }
  for (const { item, refs } of groups.values()) {
    for (const ref of refs) Object.assign(ref, { name: item.name, url: item.libraryUrl || ref.url });
  }
  for (const row of new Set(rows)) {
    const items = [...(row.media || [])];
    const mediaNames = new Set(items.map(item => item.name));
    for (const name of new Set(row.attachments || [])) {
      if (!mediaNames.has(name)) items.push({ name, kind: 'file' });
    }
    for (const [index, item] of items.entries()) {
      signal?.throwIfAborted();
      const group = groups.get(item.fileId);
      const original = group?.item || item;
      let name = safe(original.name || '附件');
      const ref = row.fileRefs?.[item.refIndex];
      const info = group || ref ? {
        fileId: original.fileId || null, sourceUrl: original.libraryUrl || ref?.url || null,
        messageIndices: group ? [...group.indices] : [locations.get(row).messageIndex],
      } : {};
      // Known file IDs share one result. Anonymous failures remain per message.
      const sourceKey = group ? 'id:' + item.fileId : item.src ? 'url:' + item.src : item.text ? 'text:' + item.text : null;
      const key = group ? sourceKey : JSON.stringify(row.id ?? null) + ':' + (sourceKey || 'missing:' + index + ':' + name);
      if (sourceKey && downloaded.has(sourceKey)) seen.set(key, downloaded.get(sourceKey));
      if (!seen.has(key)) {
        progress('正在归档第 ' + (seen.size + 1) + ' 个文件…');
        try {
          const { bytes, type, filename } = await getAsset(original, new URL(url).origin, signal, total - used, fileFetch);
          if (filename && !/\.\w+$/.test(name)) {
            name = safe(filename);
            for (const link of group?.refs || (ref ? [ref] : [])) link.name = name;
          }
          const path = 'assets/' + String(entries.length + 1).padStart(2, '0') + '_' + basename(name, type, !!(group || original.generated || original.sandboxPath));
          if (used + cost(path, bytes) > total) throw full();
          const meta = { path, name, size: bytes.length, sha256: await sha256(bytes), ...info };
          const asset = { path, name, image: !!imageTypes[type] };
          entries.push({ meta, bytes, asset });
          used += cost(path, bytes);
          if (sourceKey) downloaded.set(sourceKey, asset);
          seen.set(key, asset);
        } catch (error) {
          signal?.throwIfAborted();
          // Do not expose a failing URL or signed query from a browser exception.
          const reason = error instanceof AssetError ? error.message : '地址失效、超时或无法读取';
          const label = String(original.name || '附件').replace(/(?:https?:|blob:|data:)\S+/gi, 'file');
          // Preserve independent anonymous assets without exposing message or file IDs.
          const location = label === '媒体' ? { ...locations.get(row), mediaIndex: index + 1 } : {};
          const detail = group || ref ? { fileId: info.fileId, url: info.sourceUrl, messageIndices: info.messageIndices,
            status: error instanceof AssetError ? error.status ?? null : null } : {};
          failed.push({ name: label, reason, ...location, ...detail });
          seen.set(key, { failure: reason });
        }
      }
      const asset = seen.get(key);
      if (asset.failure) {
        if (asset.failure === noAddress) row.hasNote = true;
        else row.hasIssue = true;
        if (ref) ref.failed = true;
      } else {
        if (ref) ref.path = asset.path;
        if (!row.assets?.includes(asset)) (row.assets ??= []).push(asset);
      }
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
      messageCount: conv.messages.length, roundRange: conv.roundRange, assistantOnly: conv.assistantOnly,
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
      for (const ref of row.fileRefs || []) {
        if (ref.path === removed.meta.path) { delete ref.path; ref.failed = true; }
      }
      row.assets = row.assets.filter(a => a !== removed.asset);
    }
    const { name, fileId, sourceUrl, messageIndices } = removed.meta;
    failed.push({ name, reason: full().message, ...(messageIndices && { fileId, url: sourceUrl, messageIndices, status: null }) });
  }
}
