import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { make, storedLayers } from './resume-harness.mjs';
import { startTrace, TRACE_LIMIT, traceJobs } from '../extension/trace-store.js';
import { liveArchive, parseRoute, sha256 } from '../extension/live.js';

for (const [phase, reused] of [
  ['leaf.committed', 1], ['middle.partialBytes', 1], ['middle.committed', 2],
  ['root.beforeCommit', 2], ['root.committed', 3], ['zip.beforePack', 3],
]) {
  test('restart controller after ' + phase + ' yields identical ZIP bytes', async t => {
    const h = await make();
    t.after(h.dispose);
    const full = await h.cleanRun();
    const interrupted = await h.interrupt(phase);
    assert.equal(interrupted.partialObjects, 0);
    assert.equal((await storedLayers(h.persistent)).length, reused);
    const resumed = await h.reopen({});
    assert.deepEqual(resumed.scanned, full.scanned.slice(reused));
    assert.deepEqual(resumed.reused, full.scanned.slice(0, reused));
    assert.equal(resumed.semantic.remainingBytes, TRACE_LIMIT - 3 * 210000);
    assert.ok(resumed.zip.equals(full.zip));
    assert.equal((await storedLayers(h.persistent)).length, 0);
  });
}

test('expired, schema, permission, route and account changes prevent reuse', async () => {
  for (const changed of ['expired','schema','permission','route','account']) {
    const h = await make();
    try {
      await h.interrupt('middle.committed');
      const result = await h.reopen({ changed });
      assert.deepEqual(result.reused, []);
      assert.equal(result.leakedOldRows, 0);
      if (changed === 'permission') assert.equal(result.requestCount, 0);
    } finally { h.dispose(); }
  }
});

test('refusal and page-only policy cannot be reset by controller restart', async () => {
  for (const mode of ['pageOnly', 401, 403, 404, 429]) {
    const h = await make({ mode });
    try {
      const first = await h.interrupt('leaf.committed');
      assert.equal(first.requestCount, mode === 'pageOnly' ? 0 : 1);
      const resumed = await h.reopen({});
      assert.equal(resumed.requestCount, 0);
    } finally { h.dispose(); }
  }
});

test('invalid file digest or changed page anchor rescans only the affected layer', async () => {
  for (const changed of ['bytes','anchor']) {
    const h = await make();
    try {
      await h.interrupt('zip.beforePack');
      if (changed === 'bytes') await storedLayers(h.persistent, record => {
        if (record.id === 'middle') record.data.refs[0].bytes[0] ^= 1;
      });
      const r = await h.reopen({ changed });
      assert.deepEqual(r.scanned, ['middle']);
      assert.deepEqual(r.reused, ['leaf','root']);
      assert.equal(r.semantic.remainingBytes, TRACE_LIMIT - 630000);
    } finally { h.dispose(); }
  }
});

test('lease fences writers, clear skips active jobs and removes all idle plaintext', async () => {
  Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
  const config = { account: 'synthetic', leaf: 'leaf', route: { ids: ['leaf'] }, authorize: () => true };
  const a = await startTrace(config);
  try {
    await assert.rejects(startTrace(config), /其他窗口/);
    assert.equal((await traceJobs(true))[0].busy, true);
    const bytes = new Uint8Array([1,2,3]);
    const data = { current: { id: 'leaf', rows: [{ text: 'sample' }] }, point: null, anchor: 'test',
      refs: [{ state: 'saved', bytes, size: 3, sha256: await sha256(bytes) }] };
    await a.layer('leaf', null, async () => data);
    assert.equal((await storedLayers(indexedDB)).length, 1);
  } finally { await a.close(); }
  assert.deepEqual(await traceJobs(true), []);
  assert.deepEqual(await storedLayers(indexedDB), []);
});

test('route policy, focus body, provenance and same basename are independent', async () => {
  const plan = { ids: ['leaf'], focus: [5], pageOnly: false };
  assert.deepEqual(parseRoute(JSON.stringify(plan)), plan);
  assert.deepEqual(parseRoute('leaf', plan), plan);
  assert.equal(parseRoute('leaf').pageOnly, true);
  const dom = { id: 'leaf', rows: [
    { mid: 'u', role: 'user', text: 'question' },
    { mid: 'a', role: 'assistant', text: 'R5 完成' },
    { mid: 'b', role: 'assistant', text: '[a](sandbox:/mnt/data/a/f.csv) [b](sandbox:/mnt/data/b/f.csv)' },
  ] };
  const out = await liveArchive({ leaf: 'leaf', route: plan, load: async () => ({ dom }) });
  assert.deepEqual(out.report.coverage.headingOnly, [5]);
  assert.deepEqual(out.summary.references.map(f => [f.reference, f.mid, f.view, f.ordinal]), [
    ['sandbox:/mnt/data/a/f.csv', 'b', 'current', 1], ['sandbox:/mnt/data/b/f.csv', 'b', 'current', 2],
  ]);
});


test('a fork-only structured original stays on its branch, signed URLs and hidden rows stay out', async () => {
  const bytes = new Uint8Array([42]), hash = await sha256(bytes);
  const part = { file_id: 'asset', name: 'same.csv', download_url: '/backend-api/files/asset/content?sig=ephemeral' };
  const node = (id, parent, role, text, metadata = {}) => ({ parent, message: {
    id, author: { role }, content: { parts: [text] }, metadata,
  } });
  const mapping = {
    u: node('u', null, 'user', 'q'),
    bad: node('bad', 'u', 'assistant', 'excluded turn', { is_hidden: true }),
    tail: node('tail', 'bad', 'assistant', 'parent tail', { attachments: [{ name: 'same.csv', id: 'other' }] }),
    branch: node('branch', 'u', 'assistant', 'branch answer'),
  };
  mapping.branch.message.content.parts.push(part);
  const inputs = {
    leaf: { doc: { id: 'leaf', mapping: { tail: node('tail', null, 'assistant', 'child') },
      current_node: 'tail', parent_conversation_id: 'root', branch_point_message_id: 'branch' } },
    root: { doc: { id: 'root', current_node: 'tail', mapping }, dom: { id: 'root', rows: [
      { mid: 'bad', role: 'assistant', text: 'excluded turn' },
      { mid: 'tail', role: 'assistant', text: 'parent tail ' + part.download_url },
    ] } },
  };
  const points = [];
  const result = await liveArchive({ leaf: 'leaf', load: async (id, point, prepare) => {
    points.push(point);
    return prepare(inputs[id], async () => ({ state: 'saved', bytes, sha256: hash, size: 1 }));
  } });
  assert.deepEqual(points, [null, 'branch']);
  assert.deepEqual(result.summary.references.map(r => [r.view, r.fileId, r.category]), [
    ['current', 'other', '缺失缺口'], ['fork', 'asset', '已验证原件'],
  ]);
  const zip = Buffer.from(await result.blob.arrayBuffer());
  for (const text of ['ephemeral', 'excluded turn']) assert.ok(!zip.includes(text));
  assert.ok(zip.includes('download="same.csv"'));
});

test('a changed fork point cannot reuse a stored layer, and invalid bytes cannot commit', async () => {
  Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
  const config = { account: 'fixture', leaf: 'leaf', route: { ids: [] }, authorize: () => true, verify: () => true };
  const stored = point => ({ current: { id: 'root', rows: [{ text: 'body' }] },
    fork: { metrics: { appliedFork: point } }, point, anchor: 'fixture', refs: [] });
  const session = await startTrace(config);
  await session.layer('root', 'one', () => stored('one'));
  await session.close();
  const next = await startTrace(config);
  try {
    let scans = 0;
    const data = await next.layer('root', 'two', () => { scans++; return stored('two'); });
    assert.equal(data.point, 'two');
    assert.equal(scans, 1);
    await assert.rejects(next.layer('bad', null, () => ({
      refs: [{ state: 'saved', bytes: new Uint8Array(2), size: 2, sha256: 'bad' }],
    })), { name: 'AbortError' });
    assert.equal(next.remaining, TRACE_LIMIT);
    assert.equal((await storedLayers(indexedDB)).length, 1);
  } finally { await next.close(true); }
});
