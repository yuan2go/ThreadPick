// One live scan per conversation. Keep independent layer snapshots even when
// the evidence is insufficient to form a single trustworthy merged path.
import { atFork, confirmDetached, selectLayer, trace, exportTrace } from './lineage.js';
import { readExport } from './reader.js';

const api = globalThis.threadPickAudit;
const enc = new TextEncoder();
const valid = (id) => typeof id === 'string' && /^[\w-]{1,150}$/.test(id);
const escape = (s) =>
  String(s)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
const json = (data) => JSON.stringify(data, null, 2);
export async function sha256(bytes) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, '0')).join('');
}
export function validateRoute(config) {
  const { ids, focus = [], pageOnly = false } = config;
  if (
    !Array.isArray(ids) ||
    ids.length > 100 ||
    ids.some((id) => !valid(id)) ||
    new Set(ids).size !== ids.length ||
    !Array.isArray(focus) ||
    focus.length > 100 ||
    focus.some((n) => !Number.isInteger(n) || n < 1 || n > 99999) ||
    typeof pageOnly !== 'boolean'
  )
    throw Error('请按当前分支到原会话的顺序填写不重复的链接或 ID。');
  return { ids, focus: [...new Set(focus)], pageOnly };
}
export function parseRoute(input, { focus = [], pageOnly = true } = {}) {
  if (!input && typeof input !== 'string') throw Error('无效的追溯配置。');
  if (typeof input !== 'string') return validateRoute({ focus, pageOnly, ...input });
  if (input.trim().startsWith('{')) return parseRoute(JSON.parse(input), { focus, pageOnly });
  const ids = input
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(
      (s) =>
        s.match(/^(?:https:\/\/chatgpt\.com\/(?:[\w-]+\/)*c\/)?([\w-]{1,150})\/?(?:[?#]\S*)?$/)?.[1],
    );
  return validateRoute({ ids, focus, pageOnly });
}
function applyPlan(input, id, route) {
  const index = route.ids.indexOf(id);
  if (index < 0) return input;
  const plannedParent = route.ids[index + 1] || null;
  const copy = { ...input, plannedParent };
  const dom = input.dom;
  if (!dom) return copy;
  // Older pages interleave relative day labels with detached or inherited banners.
  // Exclude these decorations only in the planned comparison. Keep the captured view.
  const day = (r) =>
    !r.role &&
    !r.mid &&
    /^(?:今天|昨天|星期[一二三四五六日]|Today|Yesterday)(?:\s+\d{1,2}:\d{2})?$/i.test(r.text.trim());
  const rows = dom.rows.map((r) => (day(r) ? { ...r, marker: true, decoration: true } : r));
  const markers = [...(dom.markers || [])];
  if (plannedParent && !markers.length) {
    const candidates = [];
    for (const [i, r] of rows.entries()) {
      const target = api.sourceCandidate(r);
      if (!target || r.marker) continue;
      let next = i + 1;
      while (rows[next]?.decoration) next++;
      if (rows[next]?.role === 'user') candidates.push({ target, i });
    }
    const last = candidates.at(-1);
    if (last && last.target !== plannedParent) return { ...copy, sourceConflict: true };
    if (last && candidates.every((c) => route.ids.indexOf(c.target) > index)) {
      markers.push({ id: plannedParent, planned: true });
      for (const [i, r] of rows.entries()) {
        const target = api.sourceCandidate(r);
        if (i <= last.i && route.ids.indexOf(target) > index)
          rows[i] = {
            ...r,
            marker: true,
            markerId: i === last.i ? plannedParent : null,
            decoration: true,
          };
      }
    }
  }
  copy.dom = { ...dom, rows, markers };
  return copy;
}

function cleanName(name) {
  let s = String(name || 'file')
    .split(/[/\\]/)
    .pop()
    .replace(/[\x00-\x1f<>:"|?*\u202a-\u202e\u2066-\u2069]/g, '_')
    .replace(/[. ]+$/g, '');
  if (s.length > 86) s = s.slice(0, 48) + '_' + s.slice(-32);
  if (!s || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(s)) s = '_' + s;
  return s;
}
function indexPage(summary, files) {
  const link = (path, label, dl = false) =>
    '<a ' +
    (dl ? 'download ' : '') +
    'href="' +
    path.split('/').map(encodeURIComponent).join('/') +
    '">' +
    escape(label) +
    '</a>';
  const refs = summary.references
    .map(
      (r) =>
        '<li>第 ' +
        r.layer +
        ' 层　' +
        (r.path ? link(r.path, r.name, true) : escape(r.name)) +
        '　<small>' +
        escape(
          r.category + (r.path ? '' : ' · ' + r.state),
        ) +
        '</small></li>',
    )
    .join('');
  const layers = summary.snapshots
    .map(
      (s) =>
        '<li>第 ' +
        s.layer +
        ' 层　' +
        link(s.folder + '/ThreadPick.html', s.title) +
        '　' +
        s.count +
        ' 个区块　' +
        link(s.folder + '/ThreadPick.md', 'Markdown') +
        (s.page ? '　' + link(s.folder + '/page.html', '网页对照稿') : '') +
        '<br><small>行间公式 ' +
        s.coverage.formulas.display +
        '，行内公式 ' +
        s.coverage.formulas.inline +
        (s.coverage.missing.length ? '，未确认轮次 ' + escape(s.coverage.missing.join('、')) : '') +
        '</small></li>',
    )
    .join('');
  return (
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\';style-src \'unsafe-inline\';base-uri \'none\'"><title>ThreadPick · 离线会话</title><style>body{max-width:820px;margin:6vh auto;padding:0 20px;font:16px/1.75 system-ui;overflow-wrap:anywhere;color:#203a33;background:#f5f8f7}section{padding:20px 24px;margin:20px 0;background:white;border-radius:18px;border:1px solid #dae6e1}h2{font-size:19px;margin:0}li{margin:8px 0}a{color:#076a56;text-underline-offset:4px}small{color:#596968}strong{color:#8d4800}</style><body><b>ThreadPick　/　离线归档</b><h1>' +
    escape(summary.title) +
    '</h1><p>' +
    link('ThreadPick.html', '阅读合并稿') +
    '　' +
    link('ThreadPick.md', 'Markdown') +
    '　' +
    link('lineage.json', '追溯报告') +
    '　' +
    link('files.json', '文件清单') +
    '</p><strong>' +
    escape(summary.status) +
    '</strong><section><h2>各层独立副本</h2><ol>' +
    layers +
    '</ol>各层保留其当前路径，可能含分叉后的其他回复。合并稿仅按能核对的关系拼接。</section><section><h2>文件与未取回的引用</h2><p>共保存 ' +
    files +
    ' 份不同内容。只打开可信来源的文件。相同内容按 SHA-256 存一份。</p><ul>' +
    (refs || '未检测到可归档的文件引用，无法证明页面没有附件。') +
    '</ul></section><section><h2>待核对项</h2><ul>' +
    summary.warnings.map((w) => '<li>' + escape(w) + '</li>').join('') +
    '</ul></section></body></html>'
  );
}
function decode(data) {
  const binary = atob(data);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}
function sandboxPath(raw) {
  if (!raw) return;
  try {
    const path = new URL(raw);
    if (path.protocol === 'sandbox:' && path.pathname.startsWith('/mnt/data/'))
      return 'sandbox:' + path.pathname;
  } catch {}
}

// Persist only visible projection fields, never a response object, credential
// or short-lived asset URL embedded in Markdown.
function safeText(value) {
  return String(value || '').replace(/(?:https?:\/\/|blob:https?:\/\/|\/backend-api\/)[^\s<>"')]+/gi, raw => {
    try {
      const u = new URL(raw, 'https://chatgpt.com');
      if (u.username || u.password || u.protocol === 'blob:' ||
          /(^|\.)oaiusercontent\.com$/i.test(u.hostname) ||
          /^\/(?:backend-api\/(?:estuary|files)|files)\//.test(u.pathname) ||
          /[?&](?:sig|signature|token|access_token|x-amz-signature|x-goog-signature)=/i.test(u.search))
        return '〔临时地址已移除〕';
    } catch {}
    return raw;
  });
}

function visiblePage(dom, doc) {
  const excluded = new Set();
  if (doc && (doc.conversation_id || doc.id) === dom.id) {
    for (const [key, node] of Object.entries(doc.mapping || {})) {
      const msg = node?.message;
      if (msg && !globalThis.threadPickTurns.isTurn(msg)) excluded.add(msg.id ?? key);
    }
  }
  const positions = new Map(), rows = [];
  for (const [i, row] of dom.rows.entries()) {
    if (excluded.has(row.mid)) continue;
    positions.set(i + 1, rows.length + 1);
    const { role, mid, text, flags, marker, markerId, decoration } = row;
    rows.push({ role, mid, text, flags, marker, markerId, decoration });
  }
  const refs = (dom.assets?.refs || []).flatMap(ref => {
    const kept = ref.rows?.map(n => positions.get(n)).filter(Boolean) || [];
    if (ref.rows?.length && !kept.length) return [];
    return [{ ...ref, rows: kept, ambiguous: ref.ambiguous || ref.rows?.length > 1 }];
  });
  return { ...dom, rows, assets: { refs, math: dom.assets?.math || [] },
    extra: (dom.extra || []).map(r => ({ text: safeText(r.text) })) };
}

// A page row is authoritative only at its captured position. Across views of this
// layer allow a unique, typed message ID, never a filename or a prose match.
function indexRows(rows) {
  const index = new Map();
  for (const row of rows) {
    if (!valid(row.mid)) continue;
    index.set(row.mid, index.has(row.mid) ? null : row);
  }
  return row => {
    const match = index.get(row.mid);
    return match && match.role === row.role ? match : null;
  };
}

async function project(id, point, input, readFile, guard) {
  const current = selectLayer(id, input, null);
  let fork = null;
  if (point) {
    try { fork = selectLayer(id, input, point); }
    catch { current.warnings.push('未能确认分叉点，仅保留当前视图。'); }
  }
  const dom = input.dom;
  const web = (dom?.rows || []).filter(r => !r.marker || r.decoration);
  const page = web.length > 0 && (current.metrics.mode === 'mapping' || web.some(r => r.decoration));
  const currentById = indexRows(current.rows);
  const webById = indexRows(web);
  const refs = [], capturedPaths = new Map();
  const serial = new Map();
  const add = async (view, row, i, ref) => {
    const key = row?.origins[0] || id + '/unplaced';
    const ordinal = (serial.get(key) || 0) + 1;
    serial.set(key, ordinal);
    const item = {
      view, origin: key, ordinal, mid: row?.mid || ref.mid || '', name: cleanName(safeText(ref.name)),
      fileId: valid(ref.fileId) ? ref.fileId : undefined, reference: sandboxPath(ref.reference),
      rows: row ? [i + 1] : [], state: ref.state, ambiguous: ref.ambiguous || !row,
    };
    if (item.ambiguous) item.state = 'ambiguous';
    else if (ref.state === 'saved') {
      if (!(ref.bytes instanceof Uint8Array) || ref.bytes.length < 1 || ref.bytes.length > 64 * 1024 * 1024 ||
          ref.bytes.length !== ref.size || await sha256(ref.bytes) !== ref.sha256) item.state = 'integrity_error';
      else Object.assign(item, { bytes: ref.bytes, sha256: ref.sha256, size: ref.size });
    }
    if (item.reference) {
      if (!capturedPaths.has(key)) capturedPaths.set(key, []);
      capturedPaths.get(key).push(item.reference);
    }
    refs.push(item);
  };
  for (const [i, row] of current.rows.entries()) row.origins = [id + '/current/' + i];
  const selected = new Set(current.rows);
  for (const [i, row] of web.entries()) {
    if (!selected.has(row)) {
      const match = webById(row) === row && currentById(row);
      row.origins = match?.origins || [id + '/page/' + i];
    }
  }
  const duplicate = new Set(), messageKeys = new Set();
  for (const [key, node] of Object.entries(input.doc?.mapping || {})) {
    const mid = node?.message?.id ?? key;
    if (messageKeys.has(mid)) duplicate.add(mid);
    messageKeys.add(mid);
  }
  for (const [i, row] of (fork?.rows || []).entries()) {
    if (selected.has(row)) continue;
    const match = !duplicate.has(row.mid) && currentById(row);
    row.origins = match?.origins || [id + '/fork/' + i];
  }
  const pageRows = new Map((page ? web : current.rows).map((row, i) => [row, i]));
  for (const ref of dom?.assets?.refs || []) {
    const row = ref.rows?.length === 1 && dom.rows[ref.rows[0] - 1];
    const pos = pageRows.get(row);
    await add(page ? 'page' : 'current', pos !== undefined && (!ref.mid || ref.mid === row.mid) ? row : null, pos, ref);
  }
  const seen = new Set();
  for (const [view, layer] of [['current', current], ['fork', fork]]) {
    if (!layer) continue;
    const mapping = new Map();
    if (input.doc && layer.metrics.mode === 'mapping') {
      const doc = atFork(input.doc, view === 'fork' ? point : null);
      for (const { key, message } of globalThis.threadPickMainline(doc, id)) {
        if (globalThis.threadPickTurns.isTurn(message)) mapping.set(message.id ?? key, message);
      }
    }
    for (const [i, row] of layer.rows.entries()) {
      guard();
      const origin = row.origins[0];
      if (seen.has(origin)) continue;
      seen.add(origin);
      const msg = mapping.get(row.mid);
      const parts = msg?.content?.parts;
      const files = Array.isArray(msg?.metadata?.attachments) ? [...msg.metadata.attachments] : [];
      if (Array.isArray(parts)) for (const part of parts) {
        if (part && typeof part === 'object' && (part.download_url || part.file_id || part.asset_pointer ||
            part.image_url?.url || (part.url && (part.name || /file|image/.test(part.content_type || part.type)))))
          files.push(part);
      }
      for (const file of files) {
        guard();
        const url = file?.download_url || file?.url || file?.image_url?.url;
        const fileId = file?.id || file?.file_id ||
          (typeof file?.asset_pointer === 'string' && file.asset_pointer.replace(/^file-service:\/\//, ''));
        const name = cleanName(typeof file === 'string' ? file : file?.name || file?.filename || fileId || '未命名');
        const ref = { name, fileId, reference: sandboxPath(url || file?.asset_pointer), state: 'reference_only' };
        if (typeof url === 'string' && !ref.reference && readFile) {
          const image = /image/.test(file.content_type || file.type);
          Object.assign(ref, await readFile({ name, url, image }));
        }
        await add(view, row, i, ref);
      }
      const captured = [...(capturedPaths.get(origin) || [])];
      for (const m of row.text.matchAll(/sandbox:\/mnt\/data\/([^)\s?#\]>"']+)|〔附件 · ([^〕]+)〕/g)) {
        if (m[2] && files.length) continue;
        const reference = m[1] && sandboxPath(m[0]);
        const at = reference ? captured.indexOf(reference) : -1;
        if (at >= 0) { captured.splice(at, 1); continue; }
        let name = m[1] || m[2];
        try { name = decodeURIComponent(name); } catch {}
        await add(view, row, i, { name, reference, state: 'reference_only' });
      }
    }
  }
  for (const layer of [current, fork]) {
    if (!layer) continue;
    layer.title = safeText(layer.title);
    for (const row of layer.rows) row.text = safeText(row.text);
  }
  for (const row of web) row.text = safeText(row.text);
  return { current, fork, point, web: page ? web : [], extra: dom?.extra || [],
    math: dom?.assets?.math || [], refs };
}

export async function liveArchive({
  leaf,
  load,
  progress = () => {},
  confirm,
  route = { ids: [] },
  cached = [],
  session,
  guard = () => {},
}) {
  route = validateRoute(route);
  if (route.ids.length && route.ids[0] !== leaf) throw Error('起始会话与指定顺序不符。');
  const scans = new Map(),
    failed = new Set(),
    extraWarnings = [];
  async function visit(id, point = null) {
    guard();
    if (scans.has(id)) return scans.get(id);
    if (
      failed.has(id) ||
      scans.size + failed.size >= 100 ||
      (route.ids.length && !route.ids.includes(id))
    )
      throw Error('会话不在本次范围。');
    progress(id, scans.size + failed.size + 1);
    try {
      const prepare = async (raw, readFile) => {
        guard();
        const planned = applyPlan(raw.dom ? { ...raw, dom: visiblePage(raw.dom, raw.doc) } : raw, id, route);
        const input = route.ids.length ? planned : await confirmDetached(id, planned, confirm);
        return project(id, point, input, readFile, guard);
      };
      const scan = async () => {
        const raw = await load(id, point, prepare);
        return raw.current ? raw : prepare(raw);
      };
      const input = session ? await session.layer(id, point, scan) : await scan();
      guard();
      scans.set(id, input);
      return input;
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      failed.add(id);
      throw e;
    }
  }
  const result = await trace(leaf, visit, undefined, undefined, route.ids.length > 1);
  // Do not stop collecting the user's declared set if a parent is unavailable
  // or a join is ambiguous. Never use message text to broaden that set.
  for (const id of route.ids) {
    if (!scans.has(id) && !failed.has(id)) {
      try {
        await visit(id);
      } catch (e) {
        if (e.name === 'AbortError') throw e;
      }
    }
  }
  if (!scans.size) throw Error('未取得任何独立层。');
  await session?.beforePack();
  const files = [],
    refs = [],
    snapshots = [],
    byHash = new Map(),
    trees = new Map(),
    stored = [];
  let size = 0;
  function add(name, body) {
    const bytes = typeof body === 'string' ? enc.encode(body) : body;
    size += bytes.length;
    if (files.length >= 10000 || size > 512 * 1024 * 1024)
      throw Error('本次归档超出 512 MiB 或一万个文件。');
    files.push([name, bytes]);
  }
  async function record(layer, ref, bytes, kind = 'live') {
    const { view, mid, fileId, reference, ordinal, origin } = ref;
    const item = { layer, view, mid, fileId, reference, ordinal, origin,
      name: cleanName(ref.name), rows: ref.rows, state: ref.state, kind, category: '缺失缺口' };
    if (ref.ambiguous) item.ambiguous = true;
    refs.push(item);
    if (!(bytes instanceof Uint8Array)) {
      if (ref.state === 'saved') item.state = 'transfer_error';
      return;
    }
    const hash = await sha256(bytes);
    if (hash !== ref.sha256 || bytes.length !== ref.size) {
      item.state = 'integrity_error';
      return;
    }
    if (!byHash.has(hash)) {
      const path = 'files/' + (stored.length + 1) + '/' + item.name;
      byHash.set(hash, path);
      stored.push({ path, size: bytes.length, sha256: hash });
      add(path, bytes);
    }
    item.category = kind === 'local_snapshot' ? '仓库副本' : '已验证原件';
    Object.assign(item, { path: byHash.get(hash), sha256: hash, size: bytes.length, state: 'saved' });
  }
  const merged = new Map(),
    byOrigin = new Map();
  result.rows.forEach((row, i) => {
    for (const origin of row.origins) byOrigin.set(origin, i);
  });
  function attach(map, i, ref, prefix = '') {
    if (i === undefined || !ref.path) return;
    const list = map.get(i) || [];
    const path = prefix + ref.path;
    list.push({ path, name: ref.name, kind: ref.kind });
    map.set(i, list);
  }
  for (const [id, input] of scans) {
    guard();
    const number = route.ids.length ? route.ids.indexOf(id) + 1 : snapshots.length + 1;
    const folder = 'layers/' + String(number).padStart(2, '0');
    const { current: layer, math, web } = input;
    for (const [tex, node] of math) trees.set(tex, node);
    const mdParts = [];
    for (const [i, row] of layer.rows.entries()) {
      const header =
        '\n## ' + (i + 1) + ' · ' + ({ user: '用户', assistant: '助手' }[row.role] || '待核对') + '\n\n';
      mdParts.push(header, row.text, '\n');
    }
    const md = mdParts.join('');
    add(folder + '/ThreadPick.md', md);
    add(
      folder + '/messages.json',
      json(layer.rows.map(({ mid, role, text, flags }) => ({ mid, role, text, flags }))),
    );
    const coverage = api.coverage(layer.rows, route.focus);
    // A mapping can be authoritative for order yet miss visible material.
    const page = web.length > 0;
    snapshots.push({
      id,
      layer: number,
      title: layer.title,
      folder,
      page,
      count: layer.rows.length,
      metrics: layer.metrics,
      coverage,
      markdownSha256: await sha256(enc.encode(md)),
      mathML: math.length,
    });
    if (input.fork) {
      add(folder + '/fork.md', input.fork.rows.map((r, i) =>
        '## ' + (i + 1) + ' · ' + r.role + '\n\n' + r.text).join('\n\n'));
    }
    for (const ref of input.refs) {
      await record(number, ref, ref.bytes);
      refs.at(-1).source = { page: 'page.md', current: 'ThreadPick.md', fork: 'fork.md' }[ref.view];
    }
    // Optional local file copies must match a precise linked URL. Do not fetch external links.
    for (const f of cached) {
      if (!f.url || !f.url.startsWith('https://github.com/')) continue;
      const match = (rows) =>
        rows.flatMap((r, i) => (r.text.includes('](' + f.url + ')') ? [i + 1] : []));
      let rows = match(layer.rows),
        source = 'ThreadPick.md';
      if (!rows.length && page) {
        rows = match(web);
        source = 'page.md';
      }
      if (!rows.length) continue;
      for (const n of rows) {
        const row = (source === 'page.md' ? web : layer.rows)[n - 1];
        const origin = row.origins[0];
        await record(number, { ...f, rows: [n], origin, mid: row.mid,
          view: source === 'page.md' ? 'page' : 'current',
          ordinal: refs.filter(r => r.origin === origin).length + 1 }, decode(f.base64), 'local_snapshot');
        Object.assign(refs.at(-1), { revision: f.revision, source });
      }
    }
    const selectedFiles = new Map(), pageFiles = new Map();
    const positions = rows => new Map(rows.map((r, i) => [r.origins[0], i]));
    const local = positions(layer.rows), pagePositions = positions(web);
    for (const ref of refs) {
      if (ref.layer !== number || !ref.path || ref.ambiguous) continue;
      attach(selectedFiles, local.get(ref.origin), ref, '../../');
      attach(pageFiles, pagePositions.get(ref.origin), ref, '../../');
      attach(merged, byOrigin.get(ref.origin), ref);
    }
    add(
      folder + '/ThreadPick.html',
      globalThis.threadPickPage.render({
        title: layer.title,
        rows: layer.rows,
        downloads: selectedFiles,
        source: 'https://chatgpt.com/c/' + id,
        markdown: md,
        scope: '独立层 · ' + layer.rows.length + ' 个区块',
        warnings: layer.warnings,
        extra: layer.extra,
        math,
        continuous: true,
      }),
    );
    if (page) {
      const markdown = web
        .map((r, i) => '## ' + (i + 1) + ' · ' + (r.role || '待核对') + '\n\n' + r.text)
        .join('\n\n');
      add(folder + '/page.md', markdown);
      add(
        folder + '/page.html',
        globalThis.threadPickPage.render({
          title: layer.title,
          rows: web,
          downloads: pageFiles,
          source: 'https://chatgpt.com/c/' + id,
          markdown,
          scope: '网页对照稿',
          warnings: layer.warnings,
          extra: input.extra,
          math,
          continuous: true,
        }),
      );
    }
  }
  const { report } = result;
  result.continuous = true;
  const mergedText = result.rows.map((r) => r.text).join('\n');
  result.math = [...trees].filter(([tex]) => mergedText.includes(tex));
  report.coverage = api.coverage(result.rows, route.focus);
  const unresolved = refs.filter((r) => r.state !== 'saved').length;
  if (refs.some((r) => r.ambiguous)) extraWarnings.push('文件所在区块无法唯一定位，请从文件清单核对。');
  if (unresolved) extraWarnings.push('有 ' + unresolved + ' 条文件引用未能保存原件，详见 files.json。');
  if (refs.some((r) => r.kind === 'local_snapshot'))
    extraWarnings.push('部分引用使用本地固定版本，未核实外部链接现有版本。');
  if (failed.size) extraWarnings.push('未读取 ' + failed.size + ' 层，已保留其他可读副本。');
  if (
    report.mergedLayers !== snapshots.length ||
    (route.ids.length && report.mergedLayers !== route.ids.length)
  )
    extraWarnings.push('合并稿未覆盖全部目标层，请打开独立副本。');
  if (!result.math.length && (report.coverage.formulas.display || report.coverage.formulas.inline))
    extraWarnings.push('未取得可复用的 MathML，公式保留 TeX。');
  report.live = {
    requested: route.ids,
    failed: [...failed],
    independent: snapshots.length,
    files: stored.length,
    unresolved,
    mathML: result.math.length,
  };
  report.warnings = [...new Set([...report.warnings, ...report.coverage.warnings, ...extraWarnings])];
  if (report.warnings.length) report.state = 'review';
  guard();
  // The single-file download stays portable without broken local links.
  const { html, md } = result.rows.length ? await exportTrace(result) : {
    html: '<!doctype html><meta charset="utf-8"><h1>' + escape(result.title) + '</h1>',
    md: '# ' + result.title + '\n',
  };
  const packedHtml = merged.size ? (await exportTrace({ ...result, downloads: merged })).html : html;
  if (result.rows.length && readExport(md, leaf).rows.length !== report.final) throw Error('合并后回读失败。');
  const status =
    '独立保存 ' +
    snapshots.length +
    ' 层，合并 ' +
    report.mergedLayers +
    ' 层，共 ' +
    report.final +
    ' 个区块。文件 ' +
    stored.length +
    ' 份，未取回引用 ' +
    unresolved +
    ' 项。' +
    (report.state === 'review' ? '仍需核对。' : '仅核对已读取路径。');
  const summary = {
    format: 'ThreadPickLive/1',
    title: result.title,
    status,
    snapshots,
    references: refs,
    files: stored,
    warnings: report.warnings,
  };
  add('ThreadPick.html', packedHtml);
  add('ThreadPick.md', md);
  add('lineage.json', json(report));
  add('files.json', json(summary));
  add('index.html', indexPage(summary, stored.length));
  const hashes = [];
  for (const [name, bytes] of files) {
    guard();
    hashes.push((await sha256(bytes)) + '  ' + name);
  }
  add('SHA256SUMS.txt', hashes.join('\n') + '\n');
  guard();
  return { blob: api.pack(files), summary, html, report };
}
