import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { JSDOM } from 'jsdom';
globalThis.self = globalThis;
const { collect } = await import('../extension/branches.js');
const api = globalThis.threadPickAudit;
const marker = (id) => '接续自 [same](https://chatgpt.com/c/' + id + ')';
function make(id, parents = [], extra = '') {
  let md = '# same\n';
  const rows = [];
  for (const [role, text] of [
    ...parents.map((p) => ['', marker(p)]),
    ['user', marker('fake')],
    ['assistant', '第8轮研究完成\n' + extra + id],
  ]) {
    md +=
      '\n## ' +
      String(rows.length + 1).padStart(3, '0') +
      ' · ' +
      (role === 'user' ? '用户' : role ? '助手' : '待核对') +
      '\n\n';
    rows.push([md.length, text.length, role, '']);
    md += text + '\n';
  }
  return (
    md +
    '<!-- ThreadPick ' +
    JSON.stringify({ v: 2, size: md.length, id, partial: false, issues: 0, rows }) +
    ' -->\n'
  );
}
const file = (...args) => new File([make(...args)], 'same.md');
async function read(blob) {
  const raw = Buffer.from(await blob.arrayBuffer());
  const out = new Map();
  let i = 0;
  while (raw.readUInt32LE(i) === 0x04034b50) {
    const n = raw.readUInt16LE(i + 26),
      size = raw.readUInt32LE(i + 18);
    const key = raw.toString('utf8', i + 30, i + 30 + n);
    i += 30 + n;
    out.set(key, raw.toString('utf8', i, i + size));
    i += size;
  }
  return { out, nodes: JSON.parse(out.get('branches.json')).nodes };
}
test('out-of-order multi-level siblings with identical titles retain separate originals', async () => {
  const docs = [
    file('leaf', ['base', 'third', 'second']),
    file('side', ['base']),
    file('base'),
    file('second', ['base']),
    file('third', ['second', 'base']),
  ];
  const { out, nodes } = await read((await collect(docs, '8，9')).blob);
  assert.deepEqual(nodes[0].ancestors, ['third', 'second', 'base']);
  assert.deepEqual(nodes[1].ancestors, ['base']);
  assert.deepEqual(nodes[2].ancestors, []);
  assert.deepEqual(nodes[0].coverage.missing, [9]);
  for (const [i, doc] of docs.entries())
    assert.equal(out.get(nodes[i].folder + '/ThreadPick.md'), await doc.text());
  const html = new JSDOM(out.get('index.html'));
  assert.equal(html.window.document.querySelectorAll('section').length, 5);
  assert(html.window.document.querySelector('a[href="branch-1/ThreadPick.html#m4"]'));
  html.window.close();
});
test('ambiguity, missing sources, cycles and duplicate snapshots cannot silently join', async () => {
  const { nodes } = await read(
    (await collect([file('a', ['b']), file('b', ['a']), file('c', ['a', 'b']), file('d', ['missing'])]))
      .blob,
  );
  assert(nodes.every((n) => n.ancestors.length === 0));
  for (const [i, re] of [/循环/, /循环/, /多个来源/, /未提供/].entries())
    assert.match(nodes[i].warnings.join(''), re);
  await assert.rejects(collect([file('a'), file('a')]), /同一会话/);
  await assert.rejects(collect([file('a')], '0,2'), /正整数/);
});
test('ZIPs require matching hash, CRC and row count, and input HTML never runs or ships', async () => {
  const md = make('base'),
    hash = createHash('sha256').update(md).digest('hex');
  const zip = (sha = hash, count = 2) =>
    new File(
      [
        api.archive(
          md,
          { format: 'ThreadPickAuditReport/1', markdownSha256: sha, checkedMarkdownRows: count },
          '<script>unsafe()</script>',
        ),
      ],
      'audit.zip',
    );
  const { out } = await read((await collect([zip()])).blob);
  assert.equal(out.get('branch-1/ThreadPick.md'), md);
  assert(!out.get('branch-1/ThreadPick.html').includes('unsafe()'));
  await assert.rejects(collect([zip('bad')]), /不配套/);
  await assert.rejects(collect([zip(hash, 3)]), /行数/);
  const bad = Buffer.from(await zip().arrayBuffer());
  bad[bad.indexOf('# same')] = 42;
  await assert.rejects(collect([new File([bad], 'bad.zip')]), /CRC/);
});
