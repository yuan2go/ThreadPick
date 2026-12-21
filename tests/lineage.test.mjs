import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { trace, selectLayer, exportTrace, join } from '../extension/lineage.js';
import { readExport } from '../extension/reader.js';

const row = (i, text = i % 2 ? 'continue' : 'answer ' + i) => ({
  role: i % 2 ? 'user' : 'assistant',
  mid: 'm' + i,
  text,
});
function doc(id, rows, parent, point) {
  const mapping = { root: { message: null, parent: null } };
  let previous = 'root';
  for (const r of rows) {
    const node = 'node-' + r.mid;
    mapping[node] = {
      parent: previous,
      message: {
        author: { role: r.role },
        id: r.mid,
        content: { content_type: 'text', parts: [r.text] },
      },
    };
    previous = node;
  }
  return {
    id,
    title: 'identical',
    parent_conversation_id: parent,
    branch_point_message_id: point,
    current_node: previous,
    mapping,
  };
}
function source(id, rows, parent, point) {
  return { doc: doc(id, rows, parent, point), dom: { rows, id, markers: [] }, status: 200 };
}
test('nested history follows branch points off the current path, never siblings or later turns', async () => {
  const origin = source('origin', [row(1), row(2), row(9, 'wrong future')]);
  origin.doc.mapping.side = {
    parent: 'node-m1',
    message: { author: { role: 'assistant' }, id: 'unrelated', content: { parts: ['wrong edit'] } },
  };
  const data = {
    origin,
    child: source('child', [row(3), row(4), row(11, 'wrong subthread')], 'origin', 'm2'),
    next: source('next', [row(3), row(4), row(5), row(6)], 'child', 'm4'),
    leaf: source('leaf', [row(5), row(6), row(7), row(8, '\\[a_i = b^2\\]')], 'next', 'm6'),
  };
  const calls = [];
  const result = await trace('leaf', async (id) => {
    calls.push(id);
    return data[id];
  });
  assert.deepEqual(calls, ['leaf', 'next', 'child', 'origin']);
  assert.deepEqual(
    result.rows.map((r) => r.mid),
    Array.from({ length: 8 }, (_, i) => 'm' + (i + 1)),
  );
  assert.equal(result.rows.filter((r) => r.text === 'continue').length, 4);
  const { html, md, report } = await exportTrace(result);
  assert.equal(report.checkedMarkdownRows, 8);
  assert.equal(report.coverage.formulas.display, 1);
  assert(!html.includes('wrong') && !md.includes('wrong'));
  assert.equal(createHash('sha256').update(md).digest('hex'), report.markdownSha256);
  const saved = readExport(md, 'leaf');
  assert.equal(saved.source, 'trace');
  assert.deepEqual(saved.rows, result.rows);
  const page = new JSDOM(html);
  assert.equal(page.window.document.querySelectorAll('article').length, 8);
  const payload = JSON.parse(page.window.document.querySelector('#payload').textContent);
  assert.equal(payload.markdown, md);
  assert.deepEqual(payload.report, JSON.parse(JSON.stringify(report)));
  assert(page.window.document.querySelector('#report'));
  page.window.close();
});
test('DOM-only chain follows ordered banners and fills ID gaps without accepting ordinary links', async () => {
  const dom = (id, rows, markers = []) => ({ dom: { id, rows, markers }, status: 401 });
  const files = {
    a: dom('a', [row(1), row(2), row(3), row(4), row(9)]),
    b: dom('b', [row(3), row(4), row(5), row(6), row(10)], [{ id: 'a' }]),
    c: dom(
      'c',
      [row(5), row(6), row(7, '接续自 [x](https://chatgpt.com/c/unrelated)'), row(8)],
      [
        { id: 'b', position: 60 },
        { id: 'a', position: 1 },
      ],
    ),
  };
  const res = await trace('c', async (id) => files[id]);
  assert.deepEqual(
    res.rows.map((r) => r.mid),
    ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8'],
  );
  assert.equal(res.report.layers.length, 3);
  assert.equal(res.report.state, 'review');
  assert(res.report.joins.every((j) => j.excludedTail === 1));
});
test('same IDs fill a missing pair, retain genuine repeated prompts and reject reordered anchors', () => {
  const a = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => row(i));
  const parent = { rows: a };
  assert.deepEqual(join(parent, [a[0], a[1], a[4], a[5], row(9)]).rows, [...a.slice(0, 6), row(9)]);
  assert(join(parent, [a[3], a[0]]).skipped);
  assert(join(parent, [row(2, 'other edit')]).skipped);
  assert(join(parent, [row(9)]).skipped);
  assert(join(parent, [row(9), row(10, a[1].text), row(11)]).reason);
  assert(
    join({ rows: [...a, ...a.slice(0, 2).map((r) => ({ ...r, mid: '' }))] }, [
      row(9),
      row(10, a[1].text),
    ]).skipped,
  );
});
test('ambiguous edges, foreign IDs, unrelated sources, cycles and cancellation never pass', async () => {
  const page = source('start', [row(1), row(2)], 'a', 'm2');
  page.dom.markers = [{ id: 'b' }];
  const res = await trace('start', async () => page);
  assert.equal(res.report.layers.length, 1);
  assert(res.report.stopped);
  assert(readExport((await exportTrace(res)).md).partial);
  assert.throws(() => selectLayer('x', page));
  const cyclic = await trace('start', async (id) => source(id, [row(1), row(2)], id, 'm2'));
  assert(cyclic.report.stopped);
  const blocked = await trace('start', async (id) =>
    id === 'start' ? source(id, [row(3), row(4)], 'never', 'm2') : null,
  );
  assert(blocked.report.stopped);
  await assert.rejects(
    trace('start', async () => {
      throw new DOMException('stop', 'AbortError');
    }),
    /stop/,
  );
  const invalid = await trace('start', async (id) => source(id, [row(1), row(2)], '../foreign'));
  assert(invalid.report.stopped);
});
test('different visible leaf beats mapping, hidden reasoning is excluded and markup stays inert', async () => {
  const record = source('leaf', [row(1), row(2, 'other answer')]);
  record.dom.rows = [row(1), row(4, '</script><script>alert(1)</script>')];
  const r = await trace('leaf', async () => record);
  assert.equal(r.report.layers[0].mode, 'dom');
  assert(!(await exportTrace(r)).html.includes('<script>alert(1)'));
  const a = source('leaf', [row(1), row(2, 'secret'), row(4, 'visible')]);
  a.doc.mapping['node-m2'].message.channel = 'analysis';
  a.dom.rows.splice(1, 1);
  const saved = await exportTrace(await trace('leaf', async () => a));
  assert(!saved.html.includes('secret'));
});
test('mapping recovers an omitted long middle and reports exact unobserved positions', async () => {
  const rows = Array.from({ length: 10000 }, (_, i) => row(i + 1));
  const src = source('leaf', rows);
  src.dom.rows = rows.filter((_, i) => i !== 4000 && i !== 4001);
  const res = await trace('leaf', async () => src);
  assert.equal(res.rows.length, 10000);
  assert.deepEqual(res.report.layers[0].unseen, [4001, 4002]);
  assert.equal(res.report.state, 'review');
  assert.equal((await exportTrace(res)).report.checkedMarkdownRows, 10000);
});

test('unplaced upstream variants never leak beyond the selected fork', async () => {
  const data = {
    leaf: {
      dom: {
        id: 'leaf',
        rows: [row(3), row(4), row(5)],
        markers: [{ id: 'parent' }],
        extra: [{ text: 'leaf appendix' }],
      },
    },
    parent: {
      dom: {
        id: 'parent',
        rows: [row(1), row(2), row(3), row(4), row(7)],
        extra: [{ text: 'unrelated variant' }],
      },
    },
  };
  const { md, html, report } = await exportTrace(await trace('leaf', async (id) => data[id]));
  assert.equal(report.layers[1].unplacedExcluded, 1);
  assert(!html.includes('unrelated variant'));
  assert(md.includes('leaf appendix'));
});

import { verifyTrace, describeTrace } from '../extension/verify-trace.js';

test('matching words do not erase two distinct exchanges at a known fork', () => {
  const parent = [row(1), row(2)],
    child = [row(3), row(4, parent[1].text)];
  const res = join({ rows: parent, anchored: true }, child);
  assert.deepEqual(res.rows, [...parent, ...child]);
  assert.equal(res.overlap, 0);
  assert(res.reason);
  assert(join({ rows: parent }, child).skipped);
  const unidentified = child.map((r) => ({ ...r, mid: '' }));
  assert.deepEqual(join({ rows: parent }, unidentified).rows, parent);
});

test('count repeated headings and equations without treating a cross-reference as a completion', () => {
  const c = globalThis.threadPickAudit.coverage(
    [
      row(1, 'R7 完成'),
      row(2, '第8轮研究已完成\n$$x=y$$\n\\[x=y\\]\n$$open\nR9 完成\nR9 完成'),
      row(4, '**第8轮**已完成\n参考 R7 结果\n\\(a=b\\) 和 $a=b$，$z$ $z$\n~~~\nR7 完成\n~~~'),
    ],
    [7, 8, 9],
  );
  assert.deepEqual(c.duplicateRounds, [
    { round: 8, rows: [2, 3], count: 2 },
    { round: 9, rows: [2], count: 2 },
  ]);
  assert.deepEqual(c.repeatedFormulas, [
    { rows: [2], count: 2 },
    { rows: [3], count: 2 },
  ]);
  assert.deepEqual(c.formulas, { display: 2, inline: 4, degraded: [2], prompts: [] });
  assert.deepEqual(c.mentionedOnly, [7]);
  assert.deepEqual(c.missing, [7]);
});

test('only restore missing math from the same ID and unchanged prose', async () => {
  const src = source('leaf', [row(1), row(2, '定义为：'), row(3), row(4, 'original')]);
  src.dom.rows = [row(1), row(2, '定义为：\n$$x=y$$'), row(3), row(4, 'edited\n$$a=b$$')];
  const res = await trace('leaf', async () => src);
  assert.deepEqual(res.report.layers[0].recoveredMath, [2]);
  assert.deepEqual(res.report.layers[0].mathConflicts, [4]);
  assert.equal(res.rows[1].text, src.dom.rows[1].text);
  assert.equal(res.rows[3].text, 'original');
  assert.equal(res.report.state, 'review');
});

test('offline verification checks rendered content, copied text, digest and branch accounting independently', async () => {
  const data = {
    a: source('a', [row(1), row(2, 'R8 完成\n$$x=y$$')]),
    b: source('b', [row(3), row(4, 'R9 完成\n\\[x=y\\]')], 'a', 'm2'),
  };
  const { html } = await exportTrace(await trace('b', async (id) => data[id]));
  const result = await verifyTrace(html, [8, 9]);
  assert.equal(result.merged, 2);
  assert.equal(result.final, 4);
  assert.match(describeTrace(result, [8, 9]), /第 9 轮 · 完成段标题在区块 4/);
  assert.equal(result.coverage.repeatedFormulas.length, 1);
  const marker = '<script id="payload" type="application/json">';
  function change(edit) {
    const start = html.indexOf(marker) + marker.length,
      end = html.indexOf('</script>', start);
    const data = JSON.parse(html.slice(start, end));
    edit(data);
    return html.slice(0, start) + JSON.stringify(data) + html.slice(end);
  }
  await assert.rejects(
    verifyTrace(html.replace('<pre class="math">x=y', '<pre class="math">gone')),
    /区块 2/,
  );
  await assert.rejects(verifyTrace(change((d) => (d.texts[1] = 'x'))), /区块 2/);
  await assert.rejects(
    verifyTrace(change((d) => (d.markdown = d.markdown.replace('x=y', 'y=x')))),
    /校验值/,
  );
  await assert.rejects(verifyTrace(change((d) => d.report.joins[0].added++)), /补入/);
  await assert.rejects(verifyTrace(change((d) => (d.report.layers[0].parentId = 'wrong'))), /上游 ID/);
  await assert.rejects(verifyTrace(html.slice(0, -20)), /完整/);
  const legacy = await verifyTrace(change((d) => d.report.layers.forEach((l) => delete l.parentId)));
  assert(legacy.warnings.some((m) => m.includes('旧版')));
});

test('a failed join counts as read but never as merged', async () => {
  const data = {
    leaf: source('leaf', [row(1), row(2)], 'a'),
    a: source('a', [row(1), row(2, 'other')]),
  };
  const { html, report } = await exportTrace(await trace('leaf', async (id) => data[id]));
  assert.equal(report.layers.length, 2);
  assert.equal(report.mergedLayers, 1);
  const checked = await verifyTrace(html);
  assert.equal(checked.merged, 1);
  assert(checked.warnings.some((w) => w.includes('未合并')));
});

test('same-ID overlaps keep only additional math, never changed math or prose', () => {
  const full = row(2, '已知 $x$，所以 \\[x=y\\]'),
    partial = row(2, '已知 $x$，所以');
  for (const [up, down] of [
    [full, partial],
    [partial, full],
  ]) {
    const j = join({ rows: [row(1), up], anchored: true }, [down, row(3)]);
    assert.deepEqual(j.rows, [row(1), full, row(3)]);
    assert.deepEqual(j.mathRestored, [2]);
    assert(j.reason);
  }
  assert(join({ rows: [full] }, [row(2, '已知 $y$，所以')]).skipped);
  assert(join({ rows: [full] }, [row(2, '未知 $x$，所以')]).skipped);
});
