// Local backup only. Never resolve arbitrary URLs in a transcript.
import './archive-worker.js';
import { recover } from './recovery.js';
import { trace, exportTrace } from './lineage.js';

const MiB = 1024 * 1024;
const last = (s) =>
  String(s || '')
    .split(/[/\\]/)
    .pop();
const fileName = (s) => {
  let name = last(s)
    .replace(/[\x00-\x1f<>:"|?*\u202a-\u202e\u2066-\u2069]/g, '_')
    .slice(0, 85)
    .replace(/[ .]+$/, '');
  if (!name || /^(con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name)) name = '_' + name;
  return name;
};
async function digest(bytes) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, '0')).join('');
}
function references(doc, rows) {
  const result = new Map(),
    visible = new Map(rows.map((r, i) => [r.mid, i + 1]));
  function add(row, name, id) {
    name = last(name);
    id = /^file[-_][\w-]{3,180}$/.test(id || '') ? id : null;
    if (!name && !id) return;
    const key = JSON.stringify([row, name, id]);
    result.set(key, { row, name, id });
  }
  let key = doc.current_node;
  // recover has already validated the selected path. Ignore all other branches.
  while (key !== null) {
    const node = doc.mapping[key],
      m = node.message,
      row = visible.get(m?.id ?? key);
    if (
      row &&
      m &&
      m.author?.role === rows[row - 1].role &&
      !m.metadata?.is_visually_hidden_from_conversation &&
      (!m.channel || m.channel === 'final') &&
      (!m.recipient || m.recipient === 'all')
    ) {
      for (const a of m.metadata?.attachments || []) add(row, a.name, a.id || a.file_id);
      for (const part of m.content?.parts || []) {
        if (typeof part?.asset_pointer === 'string')
          add(row, part.name, part.asset_pointer.replace(/^file-service:\/\//, ''));
      }
      for (const match of rows[row - 1].text.matchAll(/sandbox:\/mnt\/data\/([^)\s?#\]>"']+)/gi)) {
        let name = match[1];
        try {
          name = decodeURIComponent(name);
        } catch {}
        add(row, name, null);
      }
    }
    key = node.parent;
  }
  return [...result.values()];
}
function resolveFile(ref, entries, manual, id) {
  const byId = ref.id
    ? entries.filter((e) => {
        const base = last(e.name);
        return (
          base === ref.id ||
          base.startsWith(ref.id + '.') ||
          (ref.name && [ref.id + '-' + ref.name, ref.id + '_' + ref.name].includes(base))
        );
      })
    : [];
  if (byId.length) return { method: 'file_id', matches: byId };
  const byPath = entries.filter(
    (e) => e.name.split('/').slice(0, -1).includes(id) && last(e.name) === ref.name,
  );
  if (byPath.length) return { method: 'conversation_folder', matches: byPath };
  return { method: 'user_filename', matches: manual.filter((e) => ref.name && e.name === ref.name) };
}
export async function buildBundle(files, assets, lines) {
  const ids = lines
    .trim()
    .split(/\s+/)
    .map(
      (s) =>
        s.match(/^(?:https:\/\/chatgpt\.com\/(?:[\w-]+\/)*c\/)?([\w-]{1,150})\/?(?:[?#]\S*)?$/)?.[1],
    );
  if (!ids.every(Boolean) || ids.length > 100 || new Set(ids).size !== ids.length)
    throw Error('请按从当前到原会话的顺序输入 1 至 100 个不重复的链接或 ID。');
  const { records, entries, readChunks, gap } = await self.threadPickSources(files, ids);
  const manual = assets.map((file) => ({ name: file.name, size: file.size, open: () => file.stream() }));
  const report = {
    format: 'ThreadPickFiles/1',
    scope: '仅含指定会话各自选中路径和能匹配的文件。链接、同名和文件数量均不能证明完整性。',
    gap,
    ids,
    layers: [],
    references: [],
    files: [],
    missingLayers: [],
    warnings: [],
  };
  const saved = new Map(),
    out = [],
    docs = new Map(),
    enc = new TextEncoder();
  let size = 0;
  function append(path, bytes) {
    if (typeof bytes === 'string') bytes = enc.encode(bytes);
    size += bytes.length;
    if (size > 512 * MiB || out.length >= 10000)
      throw Error('合计超过 512 MiB 或一万个文件，请分批处理。');
    out.push([path, bytes]);
  }
  for (const [i, id] of ids.entries()) {
    if (!records.has(id)) {
      report.missingLayers.push(id);
      continue;
    }
    const doc = JSON.parse(records.get(id));
    const { rows, md, report: layer } = recover(doc, id, gap);
    const folder = 'layers/' + String(i + 1).padStart(2, '0');
    docs.set(id, doc);
    report.layers.push({ id, folder, rows: rows.length, warnings: layer.warnings });
    append(folder + '/conversation.md', md);
    append(folder + '/messages.json', JSON.stringify(rows, null, 2));
    append(
      folder + '/conversation.html',
      globalThis.threadPickPage.render({
        title: doc.title || id,
        rows,
        markdown: md,
        warnings: layer.warnings,
        source: 'https://chatgpt.com/c/' + id,
      }),
    );
    for (const ref of references(doc, rows)) {
      const { method, matches } = resolveFile(ref, entries, manual, id);
      const rec = { layer: i + 1, ...ref, method };
      report.references.push(rec);
      if (matches.length !== 1) {
        rec.state = matches.length ? 'ambiguous' : 'missing';
        continue;
      }
      const entry = matches[0];
      if (!saved.has(entry)) {
        if (entry.size > 128 * MiB || entry.size + size > 512 * MiB) {
          rec.state = 'size_limit';
          continue;
        }
        const bytes = new Uint8Array(entry.size);
        let offset = 0;
        for await (const chunk of readChunks(entry)) {
          bytes.set(chunk, offset);
          offset += chunk.length;
        }
        const path = 'files/' + (saved.size + 1) + '/' + fileName(ref.name || entry.name);
        append(path, bytes);
        saved.set(entry, path);
        report.files.push({ path, size: bytes.length, sha256: await digest(bytes) });
      }
      rec.path = saved.get(entry);
      rec.state = 'included';
    }
  }
  if (!docs.size) throw Error('备份中没有匹配的会话。请确认所选分卷、账号和备份时间。');
  if (docs.has(ids[0])) {
    const merged = await trace(ids[0], async (id) => {
      const i = ids.indexOf(id),
        doc = docs.get(id);
      if (i < 0 || !doc) throw Error('会话未选中或缺失。');
      // Supplied order is a hypothesis. Do not override an explicit edge.
      const parent = ids[i + 1];
      const fields = [
        doc.parent_conversation_id,
        doc.source_conversation_id,
        doc.branched_from_conversation_id,
        ...[doc.branched_from, doc.forked_from].map((r) =>
          typeof r === 'string' ? r : r?.conversation_id,
        ),
      ].filter(Boolean);
      if (fields.some((p) => p !== parent)) {
        report.warnings.push('第 ' + (i + 1) + ' 层的记录与所选顺序不符或仍有上游。');
        return { doc: { ...doc, parent_conversation_id: '!conflict' } };
      }
      if (parent && !fields.length)
        report.warnings.push('第 ' + (i + 1) + ' 层按用户提供的上游顺序比对。');
      return { doc: { ...doc, parent_conversation_id: parent } };
    });
    merged.report.warnings.push(...report.warnings);
    if (gap) merged.report.warnings.push('所选对话分卷存在缺口。');
    const { html, md, report: lineage } = await exportTrace(merged);
    append('ThreadPick.html', html);
    append('ThreadPick.md', md);
    append('lineage.json', JSON.stringify(lineage, null, 2));
    report.mergedLayers = lineage.mergedLayers;
    report.stopped = lineage.stopped;
  }
  const unresolved = report.references.filter((r) => r.state !== 'included').length;
  report.unresolved = unresolved;
  append('files.json', JSON.stringify(report, null, 2));
  const summary =
    '读取 ' +
    docs.size +
    ' / ' +
    ids.length +
    ' 层，合并 ' +
    (report.mergedLayers || 0) +
    ' 层，打包 ' +
    saved.size +
    ' 个文件，未匹配引用 ' +
    unresolved +
    ' 项。独立层可能含分叉之后的回复。请查看 files.json 核对来源及缺口。';
  append('README.txt', summary + '\n' + report.scope);
  return { summary, blob: globalThis.threadPickAudit.pack(out), report };
}
if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  self.onmessage = async ({ data }) => {
    try {
      const { summary, blob } = await buildBundle(data.files, data.assets, data.lines);
      self.postMessage({ summary, blob });
    } catch (e) {
      self.postMessage({ error: e.message });
    }
  };
}
