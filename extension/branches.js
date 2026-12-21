// Local collection, keyed only by conversation ID. Do not splice shared history.
import './archive-worker.js';
import './audit.js';
import './page.js';
import { readExport } from './reader.js';

const api = globalThis.threadPickAudit;
function links(rows) {
  const ids = new Set();
  for (const row of rows) {
    if (row.role) continue;
    const match = row.text
      .trim()
      .match(
        /^(?:接续自|分支自|从以下对话分支|Branched from|Continued from)\s*\[[^\n]{1,500}\]\(https:\/\/(?:chatgpt\.com|chat\.openai\.com)\/(?:[\w-]+\/)*c\/([\w-]{1,150})\/?(?:[?#][^)\s]*)?\)$/i,
      );
    if (match) ids.add(match[1]);
  }
  return [...ids];
}
const esc = (value) =>
  String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
const list = (a) => a.join('、') || '无';
export async function collect(files, focusText = '') {
  if (!files.length || files.length > 200) throw Error('每批请选择 1 到 200 个分支文件。');
  const focus = [
    ...new Set(
      focusText
        .trim()
        .split(/[\s,，、]+/)
        .filter(Boolean),
    ),
  ];
  if (focus.length > 100 || focus.some((v) => !/^[1-9]\d{0,4}$/.test(v)))
    throw Error('请用逗号分隔轮次正整数，最多 100 项。');
  const rounds = focus.map(Number);
  const byId = new Map(),
    entries = [];
  let remaining = 64 * 1024 * 1024;
  for (const file of files) {
    const { md, raw, size, report } = await self.readThreadPickFile(file, remaining);
    remaining -= size;
    if (remaining < 0) throw Error('分支正文和报告合计超过 64 MiB，请分批核对。');
    const doc = readExport(md);
    if (byId.has(doc.id)) throw Error('同一会话 ID 出现多次，请为每个分支只选一份原稿。');
    if (report && report.checkedMarkdownRows !== doc.rows.length) throw Error('报告与正文行数不符。');
    const title = md.split('\n', 1)[0].replace(/^#\s*/, '').slice(0, 250);
    const coverage = api.coverage(doc.rows, rounds);
    const warnings = [...coverage.warnings];
    const empty = doc.rows.filter((r) => r.text === '〔未读取到该区块的正文〕' || !r.text.trim());
    const missingId = doc.rows.filter((r) => !r.mid).length;
    const version = /^\d+\.\d+\.\d+$/.test(report?.version) ? report.version : '未知';
    if (empty.length)
      warnings.push(
        '空白占位 ' +
          empty.length +
          ' 个，其中用户区块 ' +
          empty.filter((r) => r.role === 'user').length +
          ' 个。不能据此计算缺失消息数。',
      );
    if (missingId) warnings.push(missingId + ' 个区块无消息 ID。');
    if (report?.checkpoint?.status !== 'verified') warnings.push('未验证中途恢复。');
    if (report?.after?.strong === false) warnings.push('两遍结果无法可靠对齐。');
    if (doc.partial) warnings.push('原稿未完成。');
    if (doc.issues || report?.state === 'review') warnings.push('原稿标有待核对项，请查看 Markdown。');
    if (!report) warnings.push('仅有 Markdown，未验证配套报告。');
    if (doc.source === 'backup') warnings.push('备份快照不能证明网页最新内容。');
    const folder = 'branch-' + (byId.size + 1);
    const node = {
      id: doc.id,
      title,
      folder,
      version,
      empty: empty.length,
      missingId,
      total: doc.rows.length,
      candidates: links(doc.rows),
      coverage,
      warnings,
      checkpoint: ['verified', 'fallback', 'review', 'skipped'].includes(report?.checkpoint?.status)
        ? report.checkpoint.status
        : 'unknown',
    };
    byId.set(doc.id, node);
    entries.push([folder + '/ThreadPick.md', md]);
    if (raw) entries.push([folder + '/ThreadPick-audit.json', raw]);
    // Re-render from text only. Never run or copy an imported page.
    entries.push([
      folder + '/ThreadPick.html',
      globalThis.threadPickPage.render({
        title,
        rows: doc.rows,
        markdown: md,
        warnings,
        scope: '多分支归档 · 仅展示本文件主文，差异附录见 Markdown。',
      }),
    ]);
  }
  const nodes = [...byId.values()];
  // Inherited banners can list all ancestors. Only select the unique candidate
  // whose own banners account for every other candidate. Ignore file order.
  const sources = new Map(nodes.map((n) => [n.id, new Set(n.candidates)]));
  for (const n of nodes) {
    const candidates = n.candidates;
    if (candidates.length === 1) n.parentHint = candidates[0];
    else if (candidates.length > 1 && candidates.length <= nodes.length) {
      const nearest = candidates.filter(
        (p) => sources.has(p) && candidates.every((q) => p === q || sources.get(p).has(q)),
      );
      if (nearest.length === 1) n.parentHint = nearest[0];
    }
  }
  for (const node of nodes) {
    const seen = new Set([node.id]);
    node.ancestors = [];
    let at = node;
    while (at.candidates.length) {
      if (!at.parentHint) {
        node.warnings.push('存在多个来源标记，关系待确认。');
        break;
      }
      const parent = at.parentHint;
      if (seen.has(parent)) {
        node.warnings.push('来源标记构成循环，停止追溯。');
        node.ancestors = [];
        break;
      }
      at = byId.get(parent);
      if (!at) {
        node.warnings.push('未提供来源分支 ' + parent + '。');
        break;
      }
      seen.add(parent);
      node.ancestors.push(parent);
    }
    if (!at?.candidates.length && at && /^(?:分支\s*[·•]|Branch\s*[·•])/i.test(at.title))
      node.warnings.push('未识别更早的来源标记，层级可能不全。');
  }
  const scope =
    '仅核对所选文件。来源关系按独立的接续标记推断，可能不全。完成段和公式计数为文本线索，各分支独立保留。';
  const link = (n, label) => '<a href="' + n.folder + '/ThreadPick.html">' + esc(label) + '</a>';
  const blocks = [],
    summary = [];
  for (const n of nodes) {
    const { coverage: c } = n;
    const stats =
      '版本 ' +
      n.version +
      ' · ' +
      n.total +
      ' 个区块 · 恢复 ' +
      { verified: '通过', skipped: '跳过', fallback: '已回退', review: '待核对', unknown: '无记录' }[
        n.checkpoint
      ] +
      ' · 完成段轮次 ' +
      list(c.completed) +
      ' · 行内公式 ' +
      c.formulas.inline +
      ' · 独立公式 ' +
      c.formulas.display;
    const chain = n.ancestors.map((id) => byId.get(id)).reverse();
    const path = chain.map((a) => link(a, a.folder)).join(' → ');
    const positions = c.positions
      .filter((p) => !rounds.length || rounds.includes(p.round))
      .map(
        (p) =>
          '第 ' +
          p.round +
          ' 轮　' +
          p.rows
            .map((i) => '<a href="' + n.folder + '/ThreadPick.html#m' + (i - 1) + '">#' + i + '</a>')
            .join(' '),
      );
    const suspects = [...new Set([...c.formulas.prompts, ...c.formulas.degraded])];
    if (suspects.length)
      positions.push(
        '公式待核对　' +
          suspects
            .map((i) => '<a href="' + n.folder + '/ThreadPick.html#m' + (i - 1) + '">#' + i + '</a>')
            .join(' '),
      );
    const issues = [...n.warnings];
    if (c.mentionedOnly.length) issues.push('仅见提及轮次 ' + list(c.mentionedOnly) + '。');
    summary.push([n.folder + ' · ' + n.title + ' · ' + n.id, stats, ...issues].join('\n'));
    blocks.push(
      '<section><small>' +
        (path ? path + ' → ' : '') +
        n.folder +
        ' · ' +
        esc(n.id) +
        '</small><h2>' +
        link(n, n.title) +
        '</h2><p>' +
        esc(stats) +
        '</p><p>' +
        positions.join('<br>') +
        '</p><p class="warning">' +
        issues.map(esc).join('<br>') +
        '</p><a href="' +
        n.folder +
        '/ThreadPick.md">原始 Markdown</a></section>',
    );
  }
  const index =
    '<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\';style-src \'unsafe-inline\';base-uri \'none\'"><title>ThreadPick · 多分支核对</title><style>body{font:16px/1.7 system-ui;max-width:860px;margin:3em auto;padding:0 20px;color:#18332e;overflow-wrap:anywhere}a{color:#087359}section{border-top:1px solid #d5dfdc;padding:24px 0}h2{margin:5px 0}.warning{color:#984515}small{color:#586868}</style><h1>多分支核对 · ' +
    nodes.length +
    ' 份</h1><p>' +
    scope +
    '</p>' +
    blocks.join('') +
    '</html>';
  entries.push(
    ['index.html', index],
    ['branches.json', JSON.stringify({ format: 'ThreadPickBranches/1', scope, rounds, nodes }, null, 2)],
  );
  return { summary: summary.join('\n\n'), blob: api.pack(entries) };
}
self.onmessage = async ({ data }) => {
  try {
    self.postMessage(await collect(data.files, data.focus));
  } catch (e) {
    self.postMessage({ error: e.message });
  }
};
