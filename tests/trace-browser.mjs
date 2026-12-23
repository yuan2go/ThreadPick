// The test copy is restricted to a synthetic loopback server. Never use a login or a user profile.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chromium } from 'playwright-core';
import { cpSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { readExport } from '../extension/reader.js';

function entries(bytes) {
  let pos = 0;
  const files = new Map();
  while (bytes.readUInt32LE(pos) === 0x04034b50) {
    const size = bytes.readUInt32LE(pos + 18),
      nameLen = bytes.readUInt16LE(pos + 26);
    const start = pos + 30 + nameLen,
      name = bytes.toString('utf8', pos + 30, start),
      body = bytes.subarray(start, start + size);
    assert.equal(crc32(body), bytes.readUInt32LE(pos + 14));
    assert(!files.has(name));
    files.set(name, body);
    pos = start + size;
  }
  assert.equal(bytes.readUInt32LE(pos), 0x02014b50);
  return files;
}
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
        .replace('event: phase => {', `event: phase => {
          if (phase === 'zip.beforePack' && localStorage.getItem('pause')) {
            localStorage.removeItem('pause');
            document.title = 'fixture pause';
            return new Promise(() => {});
          }`)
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
    let fallback = false;
    const requests = [];
    server = createServer((req, res) => {
      const path = new URL(req.url, site).pathname;
      requests.push(path);
      if (path === '/backend-api/files/content' || path === '/backend-api/files/structured/content') {
        res.setHeader('Content-Type', 'application/octet-stream');
        return res.end(Buffer.alloc(210000, 241));
      }
      const id = path.split('/').at(-1);
      if (!Object.hasOwn(bodies, id)) return res.writeHead(404).end();
      if (path.startsWith('/backend-api/conversation/')) {
        calls.push(id);
        if (fallback) return res.writeHead(404).end();
        const mapping = { root: { parent: null, message: null } };
        let parent = 'root';
        for (const i of bodies[id]) {
          mapping['m' + i] = {
            parent,
            message: { id: 'm' + i, author: { role: name(i) }, content: { parts: [text(i)] } },
          };
          if (i === 2) mapping.m2.message.metadata = { attachments: [{
            id: 'structured', name: 'mapped.bin',
            download_url: site + '/backend-api/files/structured/content?sig=do-not-save',
          }] };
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
      const banner =
        id === 'leaf'
          ? '<div>接续自 <a href="/c/middle">Middle</a></div>'
          : fallback && id === 'middle'
            ? '<div>接续自 <a href="/c/root">Root</a></div>'
            : '';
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
            (i === 8
              ? '<a download="plain.bin" href="/backend-api/files/content?id=synthetic&amp;sig=do-not-save">plain.bin</a><span class="katex-display"><math><semantics><mfrac><mi>x</mi><mi>y</mi></mfrac><annotation encoding="application/x-tex">x/y</annotation></semantics></math></span>'
              : '') +
            '</div></article>' +
            ((id === 'leaf' && i === 6) || (id === 'middle' && i === 4) ? banner : ''),
        )
        .join('');
      res.setHeader('Content-Type', 'text/html;charset=utf-8');
      res.end(
        '<!doctype html><title>Test</title><main style="height:550px;overflow:auto">' +
          rows +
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

    const zip = readFileSync(await download.path());
    const files = entries(zip);
    assert(!zip.includes('do-not-save'));
    assert.deepEqual(files.get('files/1/plain.bin'), Buffer.alloc(210000, 241));
    assert(files.has('layers/03/ThreadPick.html'));
    const html = files.get('ThreadPick.html').toString();
    assert(html.includes('href="files/1/plain.bin"'));
    const pageHtml = files.get('layers/01/page.html').toString();
    assert(pageHtml.includes('href="../../files/1/plain.bin"'));
    const pageData = JSON.parse(
      pageHtml.split('id="payload" type="application/json">')[1].split('</script>')[0],
    );
    assert.equal(pageData.math[0][0], 'x/y');
    assert(pageData.markdown.includes('x/y'));
    const { markdown, report } = JSON.parse(
      html.split('id="payload" type="application/json">')[1].split('</script>')[0],
    );
    const result = readExport(markdown, 'leaf');
    assert(requests.includes('/backend-api/files/structured/content'));
    assert(html.includes('download="mapped.bin"'));
    assert.deepEqual(calls, ['leaf', 'middle', 'root']);
    assert.equal(report.layers.length, 3);
    assert.equal(report.checkedMarkdownRows, 8);
    assert.deepEqual(
      result.rows.map((r) => r.mid),
      [1, 2, 3, 4, 5, 6, 7, 8].map((i) => 'm' + i),
    );
    await controller.goto(origin + '/inspect.html');
    await controller.click('[data-page="verify"]');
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
    console.log('PASS MV3 lineage: three tabs, UI and mapping, no tail, binary file, math, ZIP');
    const interrupted = await ctx.newPage();
    await controller.evaluate(() => localStorage.setItem('pause', '1'));
    await interrupted.goto(origin + '/trace.html#' + tab + '/leaf');
    await interrupted.waitForFunction(() => document.title === 'fixture pause', null, { timeout: 105000 });
    await interrupted.close();
    await controller.waitForFunction(async () => {
      const { traceJobs } = await import('./trace-store.js');
      const jobs = await traceJobs();
      return jobs.length === 1 && !jobs[0].busy && jobs[0].count === 3;
    }, null, { timeout: 40000, polling: 500 });
    requests.length = 0;
    const resume = controller.waitForEvent('download', { timeout: 30000 });
    await controller.goto(origin + '/trace.html#' + tab + '/leaf');
    const resumed = readFileSync(await (await resume).path());
    assert(!requests.some(p => p.startsWith('/backend-api/')));
    assert.equal((await controller.locator('#result').innerText()).match(/已核验并复用/g)?.length, 3);
    assert(zip.equals(resumed), 'A resumed archive must be byte-identical to a full scan');
    await controller.locator('#again').waitFor();
    await controller.goto(origin + '/inspect.html');
    console.log('PASS MV3 IndexedDB: closed controller, 3 reused, no API or file reads, byte-identical ZIP');
    fallback = true;
    calls.length = 0;
    const retry = controller.waitForEvent('download', { timeout: 105000 });
    await controller.goto(origin + '/trace.html#' + tab + '/leaf');
    const fallbackZip = entries(readFileSync(await (await retry).path()));
    const fallbackReport = JSON.parse(fallbackZip.get('lineage.json'));
    assert.deepEqual(calls, ['leaf']);
    assert.equal(fallbackReport.layers[0].http, 404);
    assert.equal(fallbackReport.mergedLayers, 3);
    assert.equal(fallbackReport.final, 8);
    assert.equal(fallbackReport.live.mathML, 1);
    assert(fallbackZip.get('ThreadPick.html').toString().includes('href="files/1/plain.bin"'));
    assert.deepEqual(JSON.parse(fallbackZip.get('files.json')).references[0].rows, [4]);
    assert.deepEqual(fallbackZip.get('files/1/plain.bin'), Buffer.alloc(210000, 241));
    assert(!ctx.pages().some((p) => [site + '/c/root', site + '/c/middle'].includes(p.url())));
    console.log('PASS MV3 404 fallback: one probe, three DOM layers, original bytes');
  } finally {
    await ctx?.close();
    server?.close();
    rmSync(temp, { force: true, recursive: true });
  }
}
