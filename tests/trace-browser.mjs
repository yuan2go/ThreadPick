// The test copy is restricted to a synthetic loopback server. Never use a login or a user profile.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chromium } from 'playwright-core';
import { cpSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readExport } from '../extension/reader.js';

export async function traceBrowser(source, launch) {
  const temp = mkdtempSync(join(tmpdir(), 'threadpick-lineage-'));
  const path = join(temp, 'extension'),
    site = 'http://127.0.0.1:18736';
  let ctx, server;
  try {
    cpSync(source, path, { recursive: true });
    const read = (file) => readFileSync(join(path, file), 'utf8');
    const write = (file, s) => writeFileSync(join(path, file), s);
    const manifest = JSON.parse(read('manifest.json'));
    manifest.host_permissions = ['http://127.0.0.1/*'];
    delete manifest.optional_host_permissions;
    write('manifest.json', JSON.stringify(manifest));
    write(
      'trace.js',
      read('trace.js')
        .replaceAll('https://chatgpt.com', site)
        .replace(
          'async function load(id) {',
          'async function load(id) {try{return await readPage(id)}catch(e){console.error(id,e.message);throw e}} async function readPage(id){',
        )
        .replace("site+'/*'", "'http://127.0.0.1/*'")
        .replace("site + '/*'", "'http://127.0.0.1/*'"),
    );
    write(
      'scan.js',
      read('scan.js').replace(
        /  if\(!\/\^https:.*\|\| !match\)\{/,
        '  if(origin!=="' + site + '"||!match){',
      ),
    );
    ctx = await chromium.launchPersistentContext('', {
      ...launch,
      headless: true,
      args: ['--disable-extensions-except=' + path, '--load-extension=' + path],
    });
    const worker =
      ctx.serviceWorkers()[0] || (await ctx.waitForEvent('serviceworker', { timeout: 15000 }));
    const origin = 'chrome-extension://' + new URL(worker.url()).host;
    const calls = [],
      bodies = { leaf: [5, 6, 7, 8], middle: [3, 4, 5, 6, 11], root: [1, 2, 3, 4, 9] };
    const name = (i) => (i % 2 ? 'user' : 'assistant'),
      text = (i) => (i % 2 ? 'repeat' : 'answer ' + i);
    // New tabs can issue their first navigation before Playwright attaches.
    // Use an actual loopback listener for both document and data reads.
    const requests = [];
    server = createServer((req, res) => {
      const path = new URL(req.url, site).pathname;
      requests.push(path);
      const id = path.split('/').at(-1);
      if (!Object.hasOwn(bodies, id)) return res.writeHead(404).end();
      if (path.startsWith('/backend-api/conversation/')) {
        calls.push(id);
        const mapping = { root: { parent: null, message: null } };
        let parent = 'root';
        for (const i of bodies[id]) {
          mapping['m' + i] = {
            parent,
            message: { id: 'm' + i, author: { role: name(i) }, content: { parts: [text(i)] } },
          };
          parent = 'm' + i;
        }
        res.setHeader('Content-Type', 'application/json');
        return res.end(
          JSON.stringify({
            id,
            mapping,
            current_node: parent,
            ...(id === 'middle'
              ? { parent_conversation_id: 'root', branch_point_message_id: 'm4' }
              : {}),
          }),
        );
      }
      const banner = id === 'leaf' ? '<div>接续自 <a href="/c/middle">Middle</a></div>' : '';
      const rows = bodies[id]
        .map(
          (i, k) =>
            '<article data-testid="conversation-turn-' +
            (k + 1) +
            '" data-turn="' +
            name(i) +
            '" data-message-id="m' +
            i +
            '" style="height:180px"><div class="' +
            (i % 2 ? 'whitespace-pre-wrap' : 'markdown') +
            '">' +
            text(i) +
            '</div></article>',
        )
        .join('');
      res.setHeader('Content-Type', 'text/html;charset=utf-8');
      res.end(
        '<!doctype html><title>Test</title><main style="height:550px;overflow:auto">' +
          rows +
          banner +
          '<nav>接续自 <a href="/c/other">ignored</a></nav></main>',
      );
    });
    await new Promise((resolve, reject) =>
      server.once('error', reject).listen(18736, '127.0.0.1', resolve),
    );
    const sourcePage = await ctx.newPage();
    await sourcePage.goto(site + '/c/leaf');
    const tab = await worker.evaluate(
      async (url) => (await chrome.tabs.query({})).find((t) => t.url === url)?.id,
      sourcePage.url(),
    );
    assert(Number.isInteger(tab));
    const controller = await ctx.newPage();
    controller.on('console', (msg) => console.log('Trace fixture', msg.text()));
    controller.on('pageerror', (e) => console.error(e.message));
    const dl = controller.waitForEvent('download', { timeout: 105000 });
    await controller.goto(origin + '/trace.html#' + tab + '/leaf');
    let download;
    try {
      download = await dl;
    } catch (e) {
      console.error(requests, await controller.locator('body').innerText());
      throw e;
    }

    const html = readFileSync(await download.path(), 'utf8');
    const { markdown, report } = JSON.parse(
      html.split('id="payload" type="application/json">')[1].split('</script>')[0],
    );
    const result = readExport(markdown, 'leaf');
    console.log('Loopback lineage', requests, report.layers, report.warnings);
    assert.deepEqual(calls, ['leaf', 'middle', 'root']);
    assert.equal(report.layers.length, 3);
    assert.equal(report.checkedMarkdownRows, 8);
    assert.deepEqual(
      result.rows.map((r) => r.mid),
      [1, 2, 3, 4, 5, 6, 7, 8].map((i) => 'm' + i),
    );
    await controller.goto(origin + '/inspect.html');
    await controller.fill('#trace-rounds', '8,9');
    await controller.setInputFiles('#trace-file', {
      name: 'trace.html',
      mimeType: 'text/html',
      buffer: Buffer.from(html),
    });
    await controller
      .locator('#trace-result')
      .filter({ hasText: '合并 3 层，共 8 个区块' })
      .waitFor({ timeout: 15000 });
    assert.match(await controller.locator('#trace-result').innerText(), /第 8 轮/);
    assert.equal(sourcePage.url(), site + '/c/leaf');
    assert(!ctx.pages().some((p) => [site + '/c/root', site + '/c/middle'].includes(p.url())));
    console.log(
      'PASS MV3 lineage: three tabs, UI and mapping edges, no tail, 8 rows, one HTML, cleanup',
    );
  } finally {
    await ctx?.close();
    server?.close();
    rmSync(temp, { force: true, recursive: true });
  }
}
