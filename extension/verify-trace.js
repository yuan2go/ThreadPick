// Treat an export as text. Never load its markup, network resources or scripts.
import { readExport } from './reader.js';
import './page.js';
import './audit.js';

const marker = '<script id="payload" type="application/json">';
const validId = (id) => typeof id === 'string' && /^[\w-]{1,150}$/.test(id);
const count = (n) => Number.isSafeInteger(n) && n >= 0 && n <= 100000;

export async function verifyTrace(html, focus = []) {
  const start = html.indexOf(marker);
  const end = html.indexOf('</script>', start);
  if (
    start < 0 ||
    start !== html.lastIndexOf(marker) ||
    end < 0 ||
    !html.trimEnd().endsWith('</body></html>')
  )
    throw Error('请使用完整的 ThreadPick 追溯 HTML 原文件。');
  let data;
  try {
    data = JSON.parse(html.slice(start + marker.length, end));
  } catch {
    throw Error('追溯数据损坏或已截断。');
  }
  const { markdown, texts, report: r } = data || {};
  if (typeof markdown !== 'string' || !Array.isArray(texts) || r?.format !== 'ThreadPickLineage/1')
    throw Error('未找到追溯报告或原文。');
  const { id, rows, source, partial, issues } = readExport(markdown);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(markdown));
  const hash = Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, '0')).join('');
  if (r.markdownSha256 !== hash) throw Error('Markdown 校验值不一致。');
  if (
    source !== 'trace' ||
    texts.length !== rows.length ||
    r.final !== rows.length ||
    r.checkedMarkdownRows !== rows.length ||
    !Array.isArray(r.warnings) ||
    r.warnings.length !== issues ||
    r.stopped !== partial
  )
    throw Error('原文、索引与报告统计不一致。');
  const ids = new Set(),
    warnings = [];
  const articles = html.slice(0, start).split('<article ');
  if (articles.length !== rows.length + 1) throw Error('页面区块数与原文不一致。');
  for (const [i, row] of rows.entries()) {
    const who = row.role === 'user' ? '用户' : row.role ? '助手' : '待核对';
    const prefix =
      'id="m' +
      i +
      '" class="' +
      (row.role === 'user' ? 'user' : 'assistant') +
      '" aria-label="' +
      who +
      '">';
    const article = articles[i + 1],
      expected = prefix + globalThis.threadPickPage.contentFor(row);
    const tail = article.slice(expected.length);
    if (
      texts[i] !== row.text ||
      !article.startsWith(expected) ||
      !/^(?:<details>|<div class="hint">|<div class="tools">)/.test(tail) ||
      !tail.includes('<button data-copy="' + i + '" ') ||
      !tail.includes('</article>')
    )
      throw Error('页面显示、复制文本或索引不一致，区块 ' + (i + 1) + '。');
    // In older files these scan flags were not included in the Markdown index.
    const hint = tail.split('</article>', 1)[0].match(/<div class="hint">([^<]*)<\/div>/)?.[1];
    if (hint) row.flags = hint.split(' · ');
    if (row.mid && ids.has(row.mid)) throw Error('消息 ID 重复，区块 ' + (i + 1) + '。');
    if (row.mid) ids.add(row.mid);
  }
  if (ids.size !== r.uniqueIds) throw Error('报告中的消息 ID 数不一致。');
  if (ids.size !== rows.length) warnings.push('有区块缺少消息 ID。');
  const { layers, joins } = r;
  if (
    !Array.isArray(layers) ||
    !Array.isArray(joins) ||
    !layers.length ||
    layers.length > 100 ||
    layers[0]?.id !== id ||
    joins.length !== layers.length - 1 ||
    new Set(layers.map((l) => l?.id)).size !== layers.length
  )
    throw Error('起点、层数或上游链异常。');
  let total = layers[0].selected,
    merged = 1;
  for (const [i, l] of layers.entries()) {
    if (!validId(l?.id) || !count(l.selected) || !l.selected) throw Error('分层统计无效。');
    if (!Object.hasOwn(l, 'parentId')) warnings.push('旧版报告缺少逐层上游 ID，无法独立核实每条关系。');
    else if (
      i < layers.length - 1 &&
      (l.parentId !== layers[i + 1]?.id || l.forkMessageId !== layers[i + 1]?.appliedFork)
    )
      throw Error('第 ' + (i + 1) + ' 层上游 ID 或分叉点不一致。');
    else if (i === layers.length - 1 && (l.parentId || l.sourceHint)) warnings.push('仍有上游未读取。');
    if (l.http === 404) warnings.push('第 ' + (i + 1) + ' 层结构化请求返回 404。');
    if (l.mode !== 'mapping') warnings.push('第 ' + (i + 1) + ' 层仅有页面证据。');
    if (
      l.noId ||
      l.empty ||
      l.unseen?.length ||
      l.changed?.length ||
      l.unsupported?.length ||
      l.unfinished?.length ||
      l.issues
    )
      warnings.push('第 ' + (i + 1) + ' 层有未验证或差异区块。');
    if (!i) continue;
    const j = joins[i - 1];
    if (j?.skipped === true) {
      if (!partial || i !== layers.length - 1) throw Error('跳过上游后仍继续合并。');
      warnings.push('第 ' + (i + 1) + ' 层未合并。');
      continue;
    }
    if (
      !j ||
      ![j.overlap, j.added, j.excludedTail].every(count) ||
      j.overlap > total ||
      j.added + j.overlap + j.excludedTail !== l.selected
    )
      throw Error('第 ' + (i + 1) + ' 层未能核平重叠、补入和排除条数。');
    if (j.evidence !== 'branch_point') warnings.push('第 ' + (i + 1) + ' 层未以明确分叉点合并。');
    total += j.added;
    merged++;
  }
  if (total !== rows.length || (r.mergedLayers !== undefined && r.mergedLayers !== merged))
    throw Error('合并区块总数或并入层数不一致。');
  if (partial) warnings.push('追溯已中断。');
  if (r.unplaced) warnings.push('有未定位的附录片段。');
  if (issues || r.state !== 'aligned') warnings.push('导出时有待核对项，请对照原报告。');
  const coverage = globalThis.threadPickAudit.coverage(rows, focus);
  const unique = [...new Set([...warnings, ...coverage.warnings])];
  return {
    layers: layers.length,
    merged,
    final: total,
    uniqueIds: ids.size,
    coverage,
    warnings: unique,
  };
}

export function describeTrace(result, focus) {
  const { layers, merged, final, uniqueIds, coverage: c, warnings } = result;
  const lines = [
    warnings.length ? '文件内部统计一致，仍有待核对项' : '文件内部核对通过',
    '读取 ' +
      layers +
      ' 层，合并 ' +
      merged +
      ' 层，共 ' +
      final +
      ' 个区块，' +
      uniqueIds +
      ' 个唯一消息 ID。',
    '公式识别到行内 ' + c.formulas.inline + ' 处，独立 ' + c.formulas.display + ' 处。',
  ];
  for (const n of focus) {
    const pos = c.positions.find((p) => p.round === n);
    lines.push(
      '第 ' +
        n +
        ' 轮 · ' +
        (pos
          ? '完成段标题在区块 ' + pos.rows.join('、')
          : c.mentionedOnly.includes(n)
            ? '仅有提及'
            : '未找到完成段标题'),
    );
  }
  for (const g of c.duplicateRounds.slice(0, 30))
    lines.push('第 ' + g.round + ' 轮标题出现 ' + g.count + ' 次，区块 ' + g.rows.join('、'));
  for (const g of c.repeatedFormulas.slice(0, 30))
    lines.push('同一算式出现 ' + g.count + ' 次，区块 ' + g.rows.join('、'));
  return [
    ...lines,
    ...warnings,
    '只核对文件内部。未发现的上游、整段缺失及回复语义完整性仍需对照原始记录。',
  ].join('\n');
}

if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  self.onmessage = async ({ data: { file, value } }) => {
    try {
      const fields = [
        ...new Set(
          value
            .trim()
            .split(/[\s,，、]+/)
            .filter(Boolean),
        ),
      ];
      if (fields.length > 100 || fields.some((v) => !/^[1-9]\d{0,4}$/.test(v)))
        throw Error('请用逗号分隔轮次正整数，最多 100 项。');
      if (file.size > 128 * 1024 * 1024) throw Error('文件超过 128 MiB。');
      const focus = fields.map(Number);
      self.postMessage(describeTrace(await verifyTrace(await file.text(), focus), focus));
    } catch (e) {
      self.postMessage('未通过文件核对 · ' + e.message);
    }
  };
}
