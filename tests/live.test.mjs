import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { liveArchive, parseRoute, sha256 } from '../extension/live.js';
import { verifyTrace } from '../extension/verify-trace.js';
const route = { ids: ['leaf', 'middle', 'root'], pageOnly: true, focus: [8, 9] };
const user = (text) => ({ role: 'user', text }),
  reply = (text) => ({ role: 'assistant', text });
const mark = (id) => ({ role: '', text: '接续自 [test](https://chatgpt.com/c/' + id + ')' });
const fixture = (id, rows) => ({
  dom: { id, title: 'example', rows, markers: [] },
  status: 0,
  pageReason: 'page_only',
});
const first = [user('a'), reply('R8 完成\nAn answer with a formula\n$$x/y$$'), user('next')];
const last = [user('status'), reply('R10 完成')];
const recovered = reply('R9 完成\nrestored');
test('live plan handles three markerless layers, missing replies, binary deduplication and native math', async () => {
  const docs = {
    leaf: fixture('leaf', [...first, ...last, mark('middle'), user('more'), reply('last')]),
    middle: fixture('middle', [...first, recovered, mark('root'), ...last]),
    root: fixture('root', [user('before'), reply('older'), ...first, recovered, reply('wrong tail')]),
  };
  const bytes = new Uint8Array([255, 0, 13, 10]),
    sha = await sha256(bytes);
  for (const doc of Object.values(docs))
    doc.dom.assets = {
      refs: [{ name: '../report.bin', rows: [2], state: 'saved', bytes, sha256: sha, size: 4 }],
      math: [['x/y', ['math', ['mfrac', ['mi', 'x'], ['mi', 'y']]]]],
    };
  const calls = [];
  const { summary, report, html } = await liveArchive({
    leaf: 'leaf',
    route,
    load: async (id) => {
      calls.push(id);
      return docs[id];
    },
  });
  assert.deepEqual(calls, route.ids);
  assert.equal(report.mergedLayers, 3);
  assert.equal(summary.files.length, 1);
  assert.equal(summary.references.length, 3);
  assert.equal(summary.files[0].path, 'files/1/report.bin');
  assert(!html.includes('wrong tail'));
  assert.deepEqual(report.coverage.missing, []);
  assert.equal((await verifyTrace(html, [8, 9])).merged, 3);
  const page = new JSDOM(html, { runScripts: 'dangerously', pretendToBeVisual: true });
  assert.equal(page.window.document.querySelector('math mfrac').textContent, 'xy');
  page.window.close();
});
test('an unreachable middle does not discard the root or mark missing assets complete', async () => {
  const calls = [];
  const result = await liveArchive({
    leaf: 'leaf',
    route,
    load: async (id) => {
      calls.push(id);
      if (id === 'middle') throw Error('no access');
      const d = fixture(id, [...first, ...last]);
      d.dom.assets = { refs: [{ name: 'broken.pdf', state: 'http_410', rows: [2] }] };
      return d;
    },
  });
  assert.deepEqual(calls, route.ids);
  assert.equal(result.report.stopped, true);
  assert.equal(result.report.mergedLayers, 1);
  assert.equal(result.summary.snapshots.length, 2);
  assert.equal(result.report.live.unresolved, 2);
  assert.deepEqual(result.report.live.failed, ['middle']);
});
test('unexpected links never broaden the configured set, locally supplied snapshots require exact link and digest', async () => {
  const calls = [];
  const cached = [
    {
      name: 'test.txt',
      size: 1,
      base64: 'QQ==',
      url: 'https://github.com/example/demo/blob/main/test.txt',
      sha256: 'bad',
    },
  ];
  const r = await liveArchive({
    leaf: 'leaf',
    route,
    cached,
    load: async (id) => {
      calls.push(id);
      return fixture(
        id,
        id === 'leaf'
          ? [user('hi'), reply('[file](' + cached[0].url + ')'), mark('other'), user('next')]
          : first,
      );
    },
  });
  assert.deepEqual(calls, route.ids);
  assert(r.report.stopped);
  assert.equal(r.summary.files.length, 0);
  assert.equal(r.summary.references[0].state, 'integrity_error');
  assert.throws(() => parseRoute('https://invalid.example/c/leaf'));
  assert.throws(() => parseRoute('leaf leaf'));
  assert.deepEqual(parseRoute('https://chatgpt.com/c/leaf\nmiddle').ids, ['leaf', 'middle']);
});

test('planned order tolerates inherited banners and changing page date labels', async () => {
  const day = (text) => ({ role: '', text });
  const docs = {
    leaf: [
      day('今天'),
      ...first,
      recovered,
      mark('root'),
      ...last,
      mark('middle'),
      day('昨天'),
      user('more'),
      reply('last'),
    ],
    middle: [day('星期六'), ...first, recovered, mark('root'), day('今天'), ...last],
    root: [user('earlier'), reply('昨天'), ...first, recovered, reply('wrong tail')],
  };
  const { report, summary, html } = await liveArchive({
    leaf: 'leaf',
    route,
    load: async (id) => fixture(id, docs[id]),
  });
  assert.equal(report.mergedLayers, 3);
  assert.equal(report.final, 10);
  assert.equal(summary.snapshots[0].page, true);
  assert(html.includes('昨天'));
  assert(!html.includes('wrong tail'));
});

test('offline links stay with their originating anonymous row and leave original text unchanged', async () => {
  const body = [user('first'), reply('duplicate'), user('next'), reply('duplicate')];
  const bytes = new Uint8Array([7, 8, 9]);
  const input = fixture('leaf', body);
  input.dom.assets = {
    refs: [
      { name: 'data #1.bin', rows: [4], state: 'saved', bytes, size: 3, sha256: await sha256(bytes) },
    ],
  };
  const { blob, html } = await liveArchive({ leaf: 'leaf', load: async () => input });
  assert(!html.includes('href="files/'));
  const archive = Buffer.from(await blob.arrayBuffer());
  let pos = 0;
  const entries = new Map();
  while (archive.readUInt32LE(pos) === 0x04034b50) {
    const n = archive.readUInt16LE(pos + 26),
      size = archive.readUInt32LE(pos + 18);
    const start = pos + 30 + n;
    entries.set(
      archive.toString('utf8', pos + 30, start),
      archive.toString('utf8', start, start + size),
    );
    pos = start + size;
  }
  const packed = entries.get('ThreadPick.html');
  const page = new JSDOM(packed);
  const links = page.window.document.querySelectorAll('article a[download]');
  assert.equal(links.length, 1);
  assert.equal(links[0].closest('article').id, 'm3');
  assert.equal(links[0].getAttribute('href'), 'files/1/data%20%231.bin');
  assert.equal((await verifyTrace(packed)).final, 4);
  page.window.close();
});
