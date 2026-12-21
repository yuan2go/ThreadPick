// An edge between conversations and a parent pointer inside a mapping are different things.
import { recover } from './recovery.js';
import { readExport } from './reader.js';
import './audit.js';
import './page.js';

const api = globalThis.threadPickAudit;
const valid = (id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,150}$/.test(id);
const same = (a, b) => a.role === b.role && a.text.trim() === b.text.trim();
const set = (xs) => [...new Set(xs)];
const branchTitle = /^(?:分支\s*[·•]|Branch\s*[·•])/i;

// Only explicit top-level lineage metadata or non-message UI markers.
// Never follow a link or an instruction found in a user/assistant message.
function relation(doc, markers) {
  const ref = doc?.branched_from ?? doc?.forked_from;
  const parents = set(
    [
      doc?.parent_conversation_id,
      doc?.source_conversation_id,
      doc?.branched_from_conversation_id,
      typeof ref === 'string' ? ref : ref?.conversation_id,
    ].filter((x) => x != null),
  );
  const points = set(
    [
      doc?.branch_point_message_id,
      doc?.branched_from_message_id,
      doc?.forked_from_message_id,
      ref?.message_id,
      parents.length ? doc?.parent_message_id : null,
    ].filter((x) => x != null),
  );
  const ids = set(markers.map((m) => m.id));
  if (parents.length > 1 || points.length > 1 || [...ids, ...parents, ...points].some((x) => !valid(x)))
    return { error: '来源或分叉标识冲突，已停止追溯。' };
  if (parents.length && ids.length && !ids.includes(parents[0]))
    return { error: '结构化来源与页面接续标记不同。' };
  // Multiple inherited banners must have a verifiable ordering, never choose by title.
  let id = parents[0] ?? ids[0];
  if (!parents.length && ids.length > 1) {
    const sorted = markers
      .filter((m) => Number.isSafeInteger(m.position))
      .sort((a, b) => b.position - a.position);
    if (
      sorted.length !== ids.length ||
      sorted.some((m, i) => i && m.position === sorted[i - 1].position)
    )
      return { error: '存在多个来源，页面没有给出可靠顺序。' };
    id = sorted[0].id;
  }
  const anchor = markers.find((m) => m.id === id)?.anchor;
  return {
    id,
    point: points[0] || (valid(anchor) ? anchor : null),
    kind: parents.length ? 'metadata' : 'banner',
  };
}

export function atFork(doc, point) {
  if (!point) return doc;
  const keys = Object.keys(doc.mapping || {}).filter(
    (k) => k === point || doc.mapping[k]?.message?.id === point,
  );
  if (keys.length !== 1) throw Error('上游会话中无法唯一定位分叉消息。');
  return { ...doc, current_node: keys[0] };
}

// Accept only additional complete equations on the same message. Keep every
// existing equation and all prose, including their order. Reject ambiguous edits.
function mathEvidence(row) {
  const f = api.coverage([row]).formulas;
  const matches = [...row.text.matchAll(/\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\\\(.+?\\\)|\$[^$\n]+\$/g)];
  return { row, matches, count: f.inline + f.display, broken: f.degraded.length > 0 };
}
function insertsMath(from, to) {
  if (
    from.row.role !== to.row.role ||
    !from.row.mid ||
    from.row.mid !== to.row.mid ||
    to.count <= from.count ||
    to.broken ||
    to.matches.length !== to.count ||
    from.matches.length !== from.count
  )
    return false;
  const normalize = (s) => s.replaceAll('〔公式缺少 TeX 原文〕', '').trim().replace(/\s+/g, ' ');
  const original = normalize(from.row.text);
  if (!original) return false;
  let kept = 0,
    offset = 0,
    projected = '';
  for (const m of to.matches) {
    projected += to.row.text.slice(offset, m.index);
    if (from.matches[kept]?.[0] === m[0]) {
      projected += m[0];
      kept++;
    }
    offset = m.index + m[0].length;
  }
  return kept === from.count && original === normalize(projected + to.row.text.slice(offset));
}

export function selectLayer(id, input, point) {
  if (input.current) {
    const layer = point ? input.fork : input.current;
    if (layer?.id !== id || (point && input.point !== point)) throw Error('分叉层不可用。');
    return layer;
  }
  const { dom, doc } = input;
  let page = (dom?.rows || []).filter((r) => !r.marker);
  if (dom && dom.id !== id) throw Error('网页会话 ID 不匹配。');
  const warnings = [],
    metrics = { id, dom: page.length, structured: null, mode: 'dom', http: input.status ?? null };
  if (dom) {
    metrics.forward = dom.forward;
    if (input.pageReason) metrics.pageReason = input.pageReason;
    metrics.reverse = dom.reverse;
    metrics.repairPositions = dom.repairPositions;
    metrics.gapRepairs = dom.gapRepairs || [];
  }
  let rows = page,
    source = null,
    anchored = false;
  if (doc) {
    try {
      if ((doc.conversation_id || doc.id) !== id || (doc.id && doc.id !== id)) throw Error();
      const sliced = atFork(doc, point);
      const result = recover(sliced, id);
      source = doc;
      anchored = !!point;
      rows = result.rows;
      metrics.mode = 'mapping';
      metrics.structured = rows.length;
      metrics.mappingNodes = Object.keys(doc.mapping).length;
      metrics.onPath = rows.length + result.report.excluded;
      metrics.unsupported = result.report.unsupported;
      metrics.unfinished = result.report.unfinished;
      metrics.excluded = result.report.excluded;
      warnings.push(...result.report.warnings);
      if (doc.has_more === true || doc.is_truncated === true)
        warnings.push('会话数据提示仍有未返回的内容。');
      if (dom) {
        // Do not substitute the server's active edit for a different visible leaf.
        const byId = new Map(rows.map((r, i) => [r.mid, i]));
        const observed = page.filter((r) => r.mid && r.role);
        let last = -1,
          disagree = false;
        const seen = new Set();
        metrics.pageOnly = [];
        metrics.changed = [];
        metrics.recoveredMath = [];
        metrics.mathConflicts = [];
        const repairs = [];
        for (const item of observed) {
          const pos = byId.get(item.mid);
          if (pos === undefined) {
            metrics.pageOnly.push(item.mid);
            continue;
          }
          if (pos <= last || rows[pos].role !== item.role) disagree = true;
          if (!same(rows[pos], item)) {
            metrics.changed.push(pos + 1);
            const web = mathEvidence(item),
              server = mathEvidence(rows[pos]);
            if (insertsMath(server, web)) repairs.push({ pos, text: item.text });
            else if (web.count > server.count) metrics.mathConflicts.push(pos + 1);
          }
          last = pos;
          seen.add(item.mid);
        }
        if (!disagree && (point || !metrics.pageOnly.length)) {
          for (const { pos, text } of repairs) {
            rows[pos] = { ...rows[pos], text };
            metrics.recoveredMath.push(pos + 1);
          }
          if (metrics.recoveredMath.length)
            warnings.push('同 ID 网页补回算式，层内区块 ' + metrics.recoveredMath.join('、') + '。');
          if (metrics.mathConflicts.length)
            warnings.push(
              '网页比结构化正文多出算式，无法安全自动补入，层内区块 ' +
                metrics.mathConflicts.join('、') +
                '。',
            );
        }
        metrics.unseen = rows.flatMap((r, i) => (seen.has(r.mid) ? [] : [i + 1]));
        if (!point && (disagree || metrics.pageOnly.length)) {
          warnings.push('页面消息与结构化路径不一致，保留当前网页，不跨版本拼接。');
          rows = page;
          metrics.mode = 'dom';
          source = null;
        } else if (
          !point &&
          (metrics.unseen.length || metrics.changed.length || page.some((r) => !r.mid))
        ) {
          warnings.push('网页与结构化记录未完全对应，请检查未比对位置。');
        }
      }
    } catch {
      warnings.push('结构化路径缺失、循环或与目标不符，改用页面。');
    }
  }
  if (!rows.length) throw Error('没有可核对的消息。');
  if (!source && point) {
    const at = page.filter((r) => r.mid === point);
    if (at.length !== 1) throw Error('页面未能唯一定位分叉点。');
    rows = page.slice(0, page.indexOf(at[0]) + 1);
    anchored = true;
  }
  if (!source) {
    warnings.push('仅有网页证据，无法确认虚拟滚动区域外的记录。');
    if (dom?.issues) warnings.push('扫描报告有 ' + dom.issues + ' 项疑点。');
  }
  if (!dom) warnings.push('未取得网页对照。');
  if (dom?.issues && source) warnings.push('网页扫描存在疑点，请核对结构化路径。');
  if (source && point && (metrics.unseen?.length || metrics.changed?.length))
    warnings.push('部分分叉前的消息未在上游当前页面显示。');
  const title = String(dom?.title || source?.title || 'ChatGPT')
    .replace(/[\r\n<>]/g, ' ')
    .slice(0, 350);
  let edge = relation(source, dom?.markers || []);
  if (Object.hasOwn(input, 'plannedParent')) {
    const parent = input.plannedParent;
    if (input.sourceConflict || (edge.id && edge.id !== parent)) {
      edge = { error: '网页上游与指定顺序冲突，已停止拼接。' };
    } else if (parent && !edge.error && (!edge.id || dom?.markers?.some((m) => m.planned))) {
      edge = { id: parent, kind: 'plan', point: null };
      warnings.push('按本机指定的会话顺序追溯，缺少独立上游标识。');
    }
  }
  if (edge.id && dom?.markers?.some((m) => m.id === edge.id && m.confirmed)) {
    edge.kind = 'confirmed';
    warnings.push('接续标记由用户确认，缺少独立的页面来源证据。');
  }
  if (
    !edge.id &&
    !edge.error &&
    (dom?.markers?.length === 0 || !dom?.markers) &&
    !branchTitle.test(title) &&
    !source
  )
    warnings.push('没有更早的来源标记，无法确认是否到达最初会话。');
  if (edge.error) warnings.push(edge.error);
  else if (!edge.id && branchTitle.test(title)) warnings.push('该分支没有可验证的上游标记。');
  if (edge.id && !source) {
    const markers = (dom?.rows || []).filter((r) => r.marker && r.markerId === edge.id);
    if (markers.length === 1) {
      const before = dom.rows.slice(0, dom.rows.indexOf(markers[0])).filter((r) => !r.marker).length;
      if (before <= rows.length) metrics.inherited = before;
    }
  }
  if (metrics.http === 404) warnings.push('结构化请求返回 404，未取得消息树。');
  metrics.selected = rows.length;
  metrics.parentId = edge.id || null;
  metrics.forkMessageId = edge.point || null;
  metrics.appliedFork = anchored ? point : null;
  metrics.sourceHint = edge.id ? edge.kind : null;
  metrics.noId = rows.filter((r) => !r.mid).length;
  metrics.empty = rows.filter((r) => !r.text?.trim()).length;
  metrics.issues = dom?.issues ?? null;
  if (metrics.empty || metrics.noId) warnings.push('存在空区块或缺少消息 ID。');
  return { id, rows, title, edge, metrics, anchored, warnings, extra: source ? [] : dom?.extra || [] };
}

// Some pages have no message IDs and split answers into many blocks. The
// banner bounds the inherited part. Require a complete, unambiguous subsequence
// in the parent, including the last block before the banner. Never use its tail.
function joinInherited(a, b, limit) {
  const reject = (reason) => ({ rows: b, skipped: true, reason });
  if (limit < 2 || limit > b.length) return reject('接续标记之前的历史不足，无法安全对齐。');
  const inherited = b.slice(0, limit);
  if (
    !inherited.some((r) => r.role === 'user') ||
    !inherited.some((r) => r.role === 'assistant' && r.text.trim().length >= 12)
  )
    return reject('分叉前缺少可核对的双角色长文本。');
  const positions = [];
  let next = 0;
  for (const row of inherited) {
    while (next < a.length && !same(a[next], row)) next++;
    if (next === a.length) return reject('分叉前的正文未完整匹配，已保留当前路径。');
    positions.push(next++);
  }
  // A second possible placement (including repeated prompts) makes the join unsafe.
  let prev = a.length - 1;
  const gaps = [];
  for (let i = limit - 1; i >= 0; i--) {
    while (prev >= 0 && !same(a[prev], inherited[i])) prev--;
    if (prev !== positions[i]) return reject('分叉前存在多种文本对齐方式，已停止合并。');
    const start = i ? positions[i - 1] + 1 : 0;
    if (prev > start) {
      // For interior repairs only accept a missing reply bracketed by two
      // successive user turns. Refuse edits, extra questions and arbitrary tails.
      if (
        i &&
        (inherited[i - 1].role !== 'user' ||
          inherited[i].role !== 'user' ||
          a.slice(start, prev).some((r) => r.role === 'user') ||
          !a.slice(start, prev).some((r) => r.role === 'assistant'))
      )
        return reject('未编号历史有未解释的内部差异，已停止合并。');
      gaps.push([start + 1, prev]);
    }
    prev--;
  }
  return {
    rows: a.slice(0, next).concat(b.slice(limit)),
    overlap: limit,
    added: next - limit,
    excludedTail: a.length - next,
    evidence: 'banner_text',
    insertedRanges: gaps.reverse(),
    reason: '按接续标记前的全部文本唯一对齐，缺少消息 ID，请复核。',
  };
}

// Text candidates are not navigation authority. Only a live, detached block
// with a matching same-site URL can be proposed and it needs explicit approval.
export async function confirmDetached(id, input, confirm) {
  const dom = input?.dom;
  if (!confirm || !dom || dom.id !== id || dom.markers?.length || !branchTitle.test(dom.title || ''))
    return input;
  const meta = relation(input.doc, []);
  if (meta.id || meta.error) return input;
  const candidates = dom.rows.flatMap((row, i) => {
    const target = api.sourceCandidate(row);
    return target && target !== id && !row.marker && dom.rows[i + 1]?.role === 'user'
      ? [{ target, i }]
      : [];
  });
  if (candidates.length !== 1) return input;
  const { target, i } = candidates[0];
  if (!(await confirm(id, target, i + 1))) return input;
  const rows = dom.rows.slice();
  rows[i] = { ...rows[i], marker: true, markerId: target };
  return { ...input, dom: { ...dom, rows, markers: [{ id: target, confirmed: true }] } };
}

// Parent has already been truncated at the branch node when available.
// Deduplicate only a contiguous child prefix, never repeated prompts elsewhere.
export function join(parent, child, inherited) {
  const a = parent.rows,
    b = child;
  const reject = (reason) => ({ rows: b, reason, skipped: true });
  if (
    !parent.anchored &&
    Number.isInteger(inherited) &&
    a.every((r) => !r.mid) &&
    b.slice(0, inherited).every((r) => !r.mid)
  )
    return joinInherited(a, b, inherited);
  const index = new Map(),
    fixes = new Map();
  for (const [i, r] of a.entries())
    if (r.mid) {
      if (index.has(r.mid)) return reject('上游消息 ID 重复。');
      index.set(r.mid, i);
    }
  let last = -1,
    n = 0;
  for (const [i, r] of b.entries()) {
    if (!r.mid || !index.has(r.mid)) continue;
    const pos = index.get(r.mid);
    if (i !== n || pos <= last) return reject('共同消息有顺序冲突。');
    if (!same(a[pos], r)) {
      const up = mathEvidence(a[pos]),
        down = mathEvidence(r);
      if (insertsMath(up, down)) fixes.set(pos, r);
      else if (insertsMath(down, up)) fixes.set(pos, a[pos]);
      else return reject('共同消息有作者或正文冲突。');
    } else if (r.origins && a[pos].origins) {
      // Only a verified, ordered ID overlap may carry both rows' references.
      fixes.set(pos, { ...a[pos], origins: [...a[pos].origins, ...r.origins] });
    }
    last = pos;
    n++;
  }
  let weak = false;
  if (!n) {
    // A matching question and answer can be a new exchange. Do not erase
    // distinct identities just because two consecutive texts match.
    const starts = [];
    if (
      b.length >= 2 &&
      b[0].role &&
      b[1].role &&
      b[0].role !== b[1].role &&
      b[0].text.trim() &&
      b[1].text.trim()
    ) {
      for (let i = 0; i + 1 < a.length; i++)
        if (same(a[i], b[0]) && same(a[i + 1], b[1])) starts.push(i);
    }
    if (starts.length === 1) {
      const start = starts[0];
      while (n < b.length && n + start < a.length && same(a[start + n], b[n])) n++;
      const distinct = b.slice(0, n).some((r, i) => r.mid && a[start + i].mid);
      if (distinct) {
        if (!parent.anchored) return reject('文字相同但消息 ID 不同，缺少明确分叉点，停止合并。');
        return {
          rows: a.concat(b),
          overlap: 0,
          added: a.length,
          excludedTail: 0,
          evidence: 'branch_point',
          reason: '分叉处存在文字相同但 ID 不同的问答，已分别保留，请核对。',
        };
      }
      last = start + n - 1;
      weak = true;
    } else if (!parent.anchored || starts.length) {
      return reject('缺少可靠分叉点或存在重复的文本锚点。');
    }
  }
  // Without an explicit branch point never append the parent's later conversation.
  const end = parent.anchored ? a.length : last + 1;
  if (weak && end !== last + 1) return reject('文本重叠没有延伸到指定分叉点。');
  const prefix = a.slice(0, end);
  for (const [pos, row] of fixes) prefix[pos] = row;
  // Preserve descendant identities on an exact copied run.
  if (weak)
    for (let i = 0; i < n; i++) {
      if (b[i].mid) prefix[end - n + i] = b[i];
    }
  return {
    rows: prefix.concat(b.slice(n)),
    overlap: n,
    added: end - n,
    excludedTail: a.length - end,
    evidence: weak ? 'text' : parent.anchored ? 'branch_point' : 'shared_ids',
    mathRestored: [...fixes.keys()].map((i) => i + 1),
    reason: fixes.size
      ? '共同消息仅有算式缺失，保留算式较全版本，请复核。'
      : weak
        ? '复制历史的 ID 不全，按唯一连续文本对齐，请复核。'
        : !parent.anchored
          ? '未提供明确分叉点，只保留至最后一条共同消息。'
          : null,
  };
}

export async function trace(leaf, load, progress = () => {}, confirm, keepIndependent = false) {
  if (!valid(leaf)) throw Error('会话 ID 不合法。');
  const visited = new Set(),
    layers = [],
    joins = [],
    warnings = [],
    extra = [];
  let id = leaf,
    point = null,
    rows = [],
    title,
    stopped = false;
  while (id) {
    if (visited.has(id) || visited.size >= 100) {
      warnings.push(visited.has(id) ? '上游关系存在循环。' : '已达到单次 100 层保护上限。');
      stopped = true;
      break;
    }
    visited.add(id);
    progress(id, visited.size);
    let layer;
    try {
      const input = await confirmDetached(id, await load(id, point), confirm);
      layer = selectLayer(id, input, point);
    } catch (e) {
      if (e.name === 'AbortError' || (!rows.length && !keepIndependent)) throw e;
      if (!rows.length) title = '起始会话不可用 · 仅保留独立副本';
      warnings.push('第 ' + visited.size + ' 层无法读取或定位，追溯中断。');
      stopped = true;
      break;
    }
    layers.push(layer.metrics);
    for (const warning of layer.warnings) warnings.push('第 ' + visited.size + ' 层 · ' + warning);
    if (!rows.length) {
      rows = layer.rows;
      title = layer.title;
    } else {
      const { rows: merged, ...event } = join(layer, rows, layers.at(-2).inherited);
      joins.push(event);
      if (event.reason) warnings.push('第 ' + visited.size + ' 层 · ' + event.reason);
      if (event.skipped) {
        stopped = true;
        break;
      }
      if (layer.metrics.inherited > layer.rows.length - event.excludedTail) {
        warnings.push('较早接续标记位于已排除的上游尾部，停止追溯。');
        rows = merged;
        stopped = true;
        break;
      }
      rows = merged;
    }
    // An unplaced fragment from a parent may belong to its later, unrelated path.
    if (id === leaf) extra.push(...layer.extra);
    else if (layer.extra.length) {
      layer.metrics.unplacedExcluded = layer.extra.length;
      warnings.push('第 ' + visited.size + ' 层未定位片段无法确认在分叉点以前，未并入。');
    }
    if (layer.edge.error || (!layer.edge.id && branchTitle.test(layer.title))) stopped = true;
    point = layer.edge.point;
    id = layer.edge.id;
  }
  const mids = new Set();
  rows = rows.map((r) => {
    const mid = valid(r.mid) ? r.mid : '';
    if (mid && mids.has(mid)) throw Error('合并后存在重复标识，已停止。');
    if (mid) mids.add(mid);
    return { ...r, mid, text: (r.text || '〔未读取到该区块的正文〕').replace(/\r\n?/g, '\n') };
  });
  if (rows.length > 100000) throw Error('超过索引支持的十万条上限。');
  const coverage = api.coverage(rows);
  if (!rows.some((r) => r.role === 'user') || !rows.some((r) => r.role === 'assistant'))
    warnings.push('合并稿缺少一方的消息。');
  warnings.push(...coverage.warnings);
  if (extra.length) warnings.push('另有未定位的页面片段，保留在附录。');
  const scope = '仅核对可发现的来源及当前路径，不包含分叉后的其他回复。未验证服务器全部历史。';
  const report = {
    format: 'ThreadPickLineage/1',
    state: warnings.length || stopped ? 'review' : 'aligned',
    scope,
    layers,
    mergedLayers: layers.length ? 1 + joins.filter((j) => !j.skipped).length : 0,
    joins,
    stopped,
    final: rows.length,
    uniqueIds: mids.size,
    coverage,
    warnings: set(warnings),
    unplaced: extra.length,
  };
  return { title, leaf, rows, report, extra };
}

export async function exportTrace({ title, leaf, rows, report, extra, math, continuous, downloads }) {
  const source = 'https://chatgpt.com/c/' + leaf;
  let md = '# ' + title + '\n\n[原会话](' + source + ')\n\n> ' + report.scope + '\n';
  for (const w of report.warnings) md += '\n> ' + w + '\n';
  const offsets = [];
  for (const [i, r] of rows.entries()) {
    md +=
      '\n---\n\n## ' +
      String(i + 1).padStart(3, '0') +
      ' · ' +
      ({ user: '用户', assistant: '助手' }[r.role] || '待核对') +
      '\n\n';
    offsets.push([md.length, r.text.length, r.role || '', r.mid]);
    md += r.text + '\n';
  }
  if (extra.length)
    md += '\n## 未定位的页面片段\n\n' + extra.map((r) => r.text).join('\n\n---\n\n') + '\n';
  md = md.replace(/\r\n?/g, '\n');
  const footer = {
    v: 2,
    source: 'trace',
    id: leaf,
    size: md.length,
    partial: report.stopped,
    issues: report.warnings.length,
    rows: offsets,
  };
  md += '<!-- ThreadPick ' + JSON.stringify(footer).replace(/-/g, '\\u002d') + ' -->\n';
  report.checkedMarkdownRows = api.checkOutput(md, leaf, rows, report.stopped);
  const check = readExport(md, leaf);
  if (!check.rows.every((r, i) => same(r, rows[i]) && r.mid === rows[i].mid))
    throw Error('合并稿回读不一致。');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(md));
  report.markdownSha256 = Array.from(new Uint8Array(digest), (n) =>
    n.toString(16).padStart(2, '0'),
  ).join('');
  const html = globalThis.threadPickPage.render({
    title,
    source,
    rows,
    markdown: md,
    report,
    math,
    downloads,
    continuous,
    extra,
    scope:
      '合并 ' +
      report.mergedLayers +
      ' / 读取 ' +
      report.layers.length +
      ' 层 · ' +
      rows.length +
      ' 个区块 · ' +
      (report.state === 'review' ? '待核对' : '路径对齐'),
    warnings: [report.scope, ...report.warnings],
  });
  return { md, html, report };
}
