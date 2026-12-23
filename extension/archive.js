import './audit.js';
import { diagnostics, identify } from './adapters/schema.js';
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
    if (url.pathname === '/backend-api/estuary/content' && url.origin === 'https://chatgpt.com' &&
        url.searchParams.get('id')) return url;
    if (/[%\\]|\/\.\.?(\/|$)|\/(?:auth|session|account|conversation|settings|admin)(?:\/|$)/i.test(path) ||
        (/^\/(?:api|backend-api)\//i.test(path) && !/^\/(?:api|backend-api)\/(?:files?|assets?|images?)\//i.test(path))) {
      throw new AssetError('非资源地址');
    }
  }
  return url;
}

// Diagnostics contain only fixed labels, never values or arbitrary response keys.
const mimeTypes = new Set(['application/json', 'application/problem+json', 'text/html', 'text/plain',
  'application/octet-stream', 'application/zip', 'application/pdf', ...Object.keys(imageTypes)]);
const urlFields = ['download_url', 'downloadUrl', 'signed_url', 'signedUrl', 'url', 'href'];
const envelopes = ['data', 'result', 'file', 'download', 'links', 'metadata', 'response', 'payload'];
const knownFields = [...urlFields, ...envelopes, 'file_id', 'fileId', 'id', 'status', 'success', 'error', 'detail', 'message'];
const backingId = id => typeof id === 'string' && /^file[_-][\w-]{1,180}$/.test(id);
const has = (obj, key) => Object.hasOwn(obj, key);

function resolveMetadata(data, trace) {
  const queue = [data], keys = new Set();
  const result = {};
  trace.shape = Array.isArray(data) ? 'array' : data === null ? 'null' : typeof data;
  let rejected = false, emptyUrl = false;
  for (const node of queue) {
    if (typeof node === 'string' && /^(?:https:\/\/|\/)/.test(node)) result.fallback ||= node;
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node)) {
      // Never pick a random file from a list.
      if (node.length === 1 && queue.length < 24) queue.push(node[0]);
      continue;
    }
    for (const key of knownFields) if (has(node, key)) keys.add(key);
    if (node.error || node.success === false || ['error', 'failed', 'failure'].includes(node.status) ||
        (typeof node.status === 'number' && node.status >= 400)) {
      rejected = true;
      continue;
    }
    result.filename ||= [node.file_name, node.filename, node.name].find(n =>
      typeof n === 'string' && n.trim() && !/[\\/:\x00-\x1f?&#]/.test(n));
    result.downloadId ||= [node.file_id, node.fileId, node.id].find(backingId);
    for (const key of urlFields) {
      const value = node[key];
      if (typeof value === 'string' && value.trim()) {
        if (key === 'url' || key === 'href') result.fallback ||= value.trim();
        else result.download ||= value.trim();
      } else if (value && typeof value === 'object' && queue.length < 24) queue.push(value);
      else if (has(node, key)) emptyUrl = true;
    }
    for (const key of envelopes) {
      const value = node[key];
      if (key === 'download' && typeof value === 'string' && value.trim()) result.download ||= value.trim();
      if (value && (typeof value === 'object' || key === 'data' || key === 'result') && queue.length < 24) queue.push(value);
    }
  }
  trace.fields = [...keys];
  if (rejected) throw new AssetError('下载接口返回错误状态');
  result.download ||= result.fallback;
  if (result.download) trace.outcome = 'url';
  else if (result.downloadId) trace.outcome = 'file-id';
  else throw new AssetError(emptyUrl ? '文件下载地址为空' : '未返回文件下载地址');
  return result;
}

async function readAsset(item, origin, signal, remaining, fileFetch, metadata, trace) {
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
      if (trace.endpoint === 'content' && !cdn && (url.origin !== origin || url.protocol !== 'https:' ||
          !/^\/(?:(?:backend-api\/|api\/)?(?:files?|assets?|images?)\/|backend-api\/estuary\/content$)/.test(url.pathname))) {
        throw new AssetError('非资源地址');
      }
    }
    const local = url.protocol === 'data:' || url.protocol === 'blob:';
    const sameOrigin = !local && url.origin === origin;
    const response = await (fileFetch || fetch)(url.href, {
      credentials: sameOrigin ? 'same-origin' : 'omit', mode: sameOrigin ? 'same-origin' : 'cors',
      redirect: 'error', cache: 'no-store', signal: controller.signal, referrerPolicy: 'no-referrer',
    });
    status = trace.status = response.status;
    const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() || '';
    trace.contentType = mimeTypes.has(type) ? type : type ? 'other' : 'missing';
    if (!response.ok || status === 206) throw new AssetError('HTTP ' + status);
    if (!response.body) throw new AssetError('文件为空');
    if (/html|(?:\/|\+)xml$/.test(type)) throw new AssetError('响应不是可用文件');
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
    const isJSON = /json/.test(type) || /^(?:\{|\[)/.test(prefix);
    const attachment = /^attachment\b/i.test(response.headers.get('content-disposition') || '');
    const jsonFile = /\.json$/i.test(item.name);
    if (metadata && isJSON && !(attachment && jsonFile)) {
      let data;
      try { data = JSON.parse(new TextDecoder().decode(bytes)); }
      catch { throw new AssetError('文件元数据 JSON 不完整'); }
      return resolveMetadata(data, trace);
    }
    if (metadata && /^text\/plain/.test(type) && !attachment && !/\.(?:txt|md|csv|tsv)$/i.test(item.name)) {
      throw new AssetError('未返回文件下载地址');
    }
    // A signed URL can itself return a 200 error envelope as octet-stream.
    if ((!jsonFile && (/json/.test(type) || (fileFetch && /^\{\s*"/.test(prefix) && !attachment))) ||
        /^\{\s*"(?:error|detail|download_url|downloadUrl)"\s*:/.test(prefix)) throw new AssetError('响应不是可用文件');
    if (item.kind === 'image' && !imageTypes[type] && type !== 'application/octet-stream') throw new AssetError('图片格式不可用');
    trace.outcome = 'bytes';
    return { bytes, type };
  } catch (error) {
    if (error instanceof AssetError) {
      error.status = status;
      trace.outcome = error.message;
    } else if (controller.signal.aborted) trace.outcome = 'timeout';
    throw error;
  } finally {
    clearTimeout(timer);
    controller.abort();
    signal?.removeEventListener('abort', cancel);
  }
}

async function getAsset(item, origin, signal, remaining, fileFetch, session, attempts) {
  if (item.kind === 'canvas' && typeof item.text === 'string') {
    if (item.text.length > single) throw limit();
    const bytes = encoder.encode(item.text);
    if (bytes.length > single) throw limit();
    return { bytes, type: 'text/plain' };
  }
  const { fileId, conversationId, messageId, sandboxPath } = item;
  const contextual = /^[\w-]{1,150}$/.test(conversationId || '');
  const candidates = [], ids = new Set();
  function enqueue(id, first = false) {
    if (!fileFetch || !/^(?:file[_-]|libfile_)[\w-]{1,180}$/.test(id) || ids.has(id) || ids.size >= 2) return;
    ids.add(id);
    const base = '/backend-api/files/download/' + id;
    const routes = [
      ['file', '/backend-api/files/' + id + '/download'],
      ...(contextual ? [['conversation-file', base + '?conversation_id=' + conversationId + '&inline=false']] : []),
      ['download', base],
    ];
    const kind = id.startsWith('libfile_') ? 'library' : 'file';
    routes.sort(([a], [b]) => Number(b === session[kind]) - Number(a === session[kind]));
    const next = routes.map(([endpoint, src]) => ({ endpoint, src, kind }));
    if (first) candidates.unshift(...next);
    else candidates.push(...next);
  }
  if (item.src) candidates.push({ endpoint: 'direct', src: item.src });
  enqueue(item.downloadId);
  enqueue(fileId);
  if (fileFetch && contextual && /^[\w-]{1,150}$/.test(messageId || '') &&
      /^\/mnt\/data\/[^\\?#%\x00-\x1f]+$/.test(sandboxPath) && !sandboxPath.split('/').includes('..')) {
    const query = new URLSearchParams({ conversation_id: conversationId, message_id: messageId, sandbox_path: 'sandbox:' + sandboxPath });
    candidates.push({ endpoint: 'interpreter', src: '/backend-api/conversation/' + conversationId + '/interpreter/download?' + query, kind: 'sandbox' });
  }
  let failure, contentFailure;
  while (candidates.length) {
    const { endpoint, src, kind } = candidates.shift();
    signal?.throwIfAborted();
    if (kind && session.blocked) {
      attempts.push({ endpoint, outcome: 'skipped', status: null, blockedBy: session.blocked.status });
      throw session.blocked;
    }
    const read = (src, endpoint, metadata, name = item.name) => {
      const trace = { endpoint, status: null, outcome: 'unavailable' };
      attempts.push(trace);
      return readAsset({ ...item, src, name }, origin, signal, remaining, fileFetch, metadata, trace);
    };
    let content = false;
    try {
      let result = await read(src, endpoint, !!kind);
      if (result.downloadId && fileId?.startsWith('libfile_')) enqueue(result.downloadId, true);
      if (result.download) {
        content = true;
        const { filename, download } = result;
        result = { ...await read(download, 'content', false, filename || item.name), filename };
      }
      if (!result.bytes) {
        const missing = new AssetError('未返回文件下载地址');
        missing.status = attempts.at(-1).status;
        throw missing;
      }
      // Remember route preference only within this archive, never URLs or credentials.
      if (kind) session[kind] = endpoint;
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      if (kind && !content && [401, 429].includes(error.status)) session.blocked = error;
      if ([401, 403, 429].includes(error.status) || /超过/.test(error.message)) throw error;
      if (content) contentFailure ||= error;
      else failure ||= error;
    }
  }
  throw contentFailure || failure || new AssetError(noAddress);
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

function downloadStats(entries, failed) {
  const counts = (downloaded, failed) => {
    const total = downloaded + failed;
    return { total, downloaded, failed, successRate: total ? Math.round(downloaded / total * 1000) / 10 : null };
  };
  const library = file => file.fileId?.startsWith('libfile_');
  return {
    ...counts(entries.length, failed.length),
    noAddress: failed.filter(f => f.reason === noAddress).length,
    library: counts(entries.filter(e => library(e.meta)).length, failed.filter(library).length),
  };
}

export async function archive(conv, { includeThinking = false, signal, progress = () => {}, fileFetch } = {}) {
  const { platform, id, url, source, exportedAt, lineage, warnings } = conv;
  const title = conv.title.replace(/\s+/g, ' ').trim();
  if (platform !== 'chatgpt' || !identify(url)?.api || !['api', 'dom'].includes(source)) fileFetch = undefined;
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
  // Aggregate after branch/range selection. A later occurrence may supply
  // the original filename or direct URL missing from the first reference.
  const groups = new Map(), aliases = new Map();
  const session = {}, traces = [];
  // Only a descriptor containing both IDs proves the backing file identity.
  // Do not collapse independent revisions just because their filenames match.
  if (fileFetch) for (const row of locations.keys()) {
    for (const { fileId, downloadId } of row.media || []) {
      if (!downloadId) continue;
      if (aliases.has(downloadId) && aliases.get(downloadId) !== fileId) aliases.set(downloadId, null);
      else aliases.set(downloadId, fileId);
    }
  }
  const identity = item => aliases.get(item.fileId) || item.fileId;
  for (const row of locations.keys()) {
    for (const item of row.media || []) {
      if (!item.fileId || (!item.libraryUrl && !fileFetch)) continue;
      const key = identity(item);
      let group = groups.get(key);
      if (!group) {
        group = { item: { ...item, fileId: key }, indices: new Set(), refs: [] };
        groups.set(key, group);
      }
      const best = group.item;
      if (item.downloadId) best.downloadId ||= item.downloadId;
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
    for (const ref of refs) Object.assign(ref, { name: item.name, fileId: item.fileId, url: item.libraryUrl || ref.url });
  }
  // A re-upload with only a filename is a possible match, never proof of a download.
  const previousFiles = new Map();
  if (fileFetch) for (const branch of conv.branches || [{ messages: conv.messages }]) {
    branch.messages.forEach((row, i) => {
      const previous = branch.messages[i - 1];
      if (row.role === 'user' && previous?.role === 'assistant') {
        previousFiles.set(row, previous.media?.filter(m => m.libraryUrl) || []);
      }
    });
  }
  for (const row of new Set(rows)) {
    const items = [...(row.media || [])];
    const mediaNames = new Set(items.map(item => item.name));
    for (const name of new Set(row.attachments || [])) {
      if (!mediaNames.has(name)) items.push({ name, kind: 'file' });
    }
    for (const [index, item] of items.entries()) {
      signal?.throwIfAborted();
      const group = groups.get(identity(item));
      const original = group?.item || item;
      let name = safe(original.name || '附件');
      const ref = row.fileRefs?.[item.refIndex];
      const info = group || ref ? {
        fileId: original.fileId || null, sourceUrl: original.libraryUrl || ref?.url || null,
        messageIndices: group ? [...group.indices] : [locations.get(row).messageIndex],
      } : {};
      // Known file IDs share one result. Anonymous failures remain per message.
      const sourceKey = group ? 'id:' + original.fileId : item.src ? 'url:' + item.src : item.text ? 'text:' + item.text : null;
      const key = group ? sourceKey : JSON.stringify(row.id ?? null) + ':' + (sourceKey || 'missing:' + index + ':' + name);
      if (sourceKey && downloaded.has(sourceKey)) seen.set(key, downloaded.get(sourceKey));
      if (!seen.has(key)) {
        progress('正在归档第 ' + (seen.size + 1) + ' 个文件…');
        const attempts = [];
        if (fileFetch) traces.push({ index: traces.length + 1,
          kind: original.fileId?.startsWith('libfile_') ? 'library' : 'attachment', attempts });
        try {
          const { bytes, type, filename } = await getAsset(original, new URL(url).origin, signal, total - used, fileFetch, session, attempts);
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
          if (reason === noAddress && previousFiles.get(row)?.filter(m => m.name === label).length === 1) {
            Object.assign(location, locations.get(row), { possibleDuplicateOfMessage: locations.get(row).messageIndex - 1 });
          }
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
    const stats = downloadStats(entries, failed);
    Object.assign(conv, { issues, notes, partial: issues.length > 0, downloadStats: stats });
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
    manifest.downloadStats = stats;
    if (traces.length) {
      const path = 'download-diagnostics.json';
      const version = globalThis.chrome?.runtime?.getManifest?.().version;
      const bytes = encoder.encode(JSON.stringify({ version, stats, files: traces }, null, 2));
      manifest.downloadDiagnostics = { path, size: bytes.length, sha256: await sha256(bytes) };
      docs.push([path, bytes]);
    }
    docs.push(['manifest.json', encoder.encode(JSON.stringify(manifest, null, 2))]);
    const size = docs.reduce((n, [path, bytes]) => n + cost(path, bytes), used);
    if (size <= total && docs.length + entries.length < 65535) {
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
