import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const program =
  process.argv[2] || 'target/release/threadpick' + (process.platform === 'win32' ? '.exe' : '');
const remote = process.env.THREADPICK_BASE_URL;
const child = remote
  ? null
  : spawn(program, [], {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, THREADPICK_ADDR: '127.0.0.1:0' },
    });
const deadline = setTimeout(() => {
  child?.kill();
  process.exit(2);
}, 30000);
try {
  let root = remote;
  if (child) {
    const [chunk] = await Promise.race([
      once(child.stdout, 'data'),
      once(child, 'error').then(([e]) => {
        throw e;
      }),
    ]);
    root = chunk.toString().match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0];
  }
  assert(root, 'startup URL not available');
  const api = (path, options) => fetch(new URL(path, root), options);
  assert.equal((await api('healthz')).status, 200);
  assert.equal((await api('')).status, remote ? 200 : 404);
  if (remote) {
    assert.equal((await api('bookmark.js')).status, 200);
    assert.equal((await api('threadpick-extension.zip')).status, 200);
  }
  const spec = await (await api('api/v1/openapi.json')).json();
  assert.equal(spec.info.version, '0.3.0');
  assert.equal((await api('api/v1/status', { headers: { Origin: 'https://example.org' } })).status, 403);
  assert.equal((await api('.env')).status, 404);
  const { nonce } = await (await api('api/v1/status')).json();
  const headers = { 'X-ThreadPick': nonce, 'Content-Type': 'application/json' };
  const base = 'api/v1/conversations/demo-thread-01/';
  const body = readFileSync('frontend/sample.json', 'utf8');
  const send = (path, more = {}) => api(path, { method: 'POST', headers, body, ...more });
  assert.equal((await send(base + 'preview', { headers: {} })).status, 403);
  assert.equal((await send('api/v1/conversations/wrong/preview')).status, 422);
  assert.equal((await send(base + 'preview', { body: 'invalid' })).status, 422);
  const p = await (await send(base + 'preview')).json();
  assert.equal(p.users, 1);
  assert.equal(p.assistants, 1);
  assert.equal(p.other, 1);
  const ref = await (await send(base + 'reference')).json();
  assert.deepEqual(
    ref.rows.map((r) => r.mid),
    ['question', 'answer'],
  );
  assert.equal(ref.issues, 0);
  const md = await (await send(base + 'markdown')).text();
  assert(md.includes('上接 M1') && md.includes('10 cm'));
  const current = await (
    await send(base + 'markdown', { headers: { ...headers, 'X-Include-Branches': '0' } })
  ).text();
  assert(!current.includes('上接 M1'));
  assert.equal(
    (await send(base + 'preview', { headers: { ...headers, 'Content-Type': 'text/plain' } })).status,
    415,
  );
  assert.equal(
    (await send(base + 'preview', { headers: { ...headers, 'X-ThreadPick': 'stale' } })).status,
    403,
  );
  assert.equal((await send('api/v1/stop')).status, 404);
  assert.equal((await send(base + 'preview', { body: ' '.repeat(24 * 1024 * 1024 + 1) })).status, 413);
  console.log('PASS API: isolation, ID, tree, Markdown, reference, body limit');
} finally {
  clearTimeout(deadline);
  if (child?.exitCode === null) child.kill();
}
