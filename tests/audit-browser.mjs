// Exercise the actual MV3 port, persistence across reload, ZIP download and cleanup.
// Restrict the test copy to a synthetic loopback origin. No external pages or user profile.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { cpSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unpack } from './audit-helpers.mjs';
import { readExport } from '../extension/reader.js';

export async function auditBrowser(source, launch) {
  const temp = mkdtempSync(join(tmpdir(), 'threadpick-test-'));
  const path = join(temp, 'extension'),
    url = 'http://127.0.0.1:18735/c/synthetic';
  let ctx;
  try {
    cpSync(source, path, { recursive: true });
    const read = (file) => readFileSync(join(path, file), 'utf8');
    const write = (file, s) => writeFileSync(join(path, file), s);
    const manifest = JSON.parse(read('manifest.json'));
    manifest.content_scripts = [
      {
        matches: ['http://127.0.0.1/c/*'],
        js: ['page.js', 'audit.js', 'interrupt.js', 'start-audit.js', 'scan.js'],
      },
    ];
    write('manifest.json', JSON.stringify(manifest));
    write(
      'action.js',
      read('action.js').replace(
        /const allowed = [\s\S]*?\n};/,
        'const allowed = u => u === ' + JSON.stringify(url) + ';',
      ),
    );
    write(
      'scan.js',
      read('scan.js').replace(
        /  if\(!\/\^https:.*\|\| !match\)\{/,
        '  if((origin+path)!==' + JSON.stringify(url) + '||!match){',
      ),
    );
    // Hold the content script as soon as the worker confirms that the write committed.
    write(
      'interrupt.js',
      [
        'const api=globalThis.threadPickAudit, ask=api.request;',
        'api.request=async (...args)=>{',
        '  const result=await ask(...args);',
        '  if(args[0]==="put"){document.title="checkpoint-written";await new Promise(()=>{});}',
        '  if(args[0]==="remove")document.title="checkpoint-removed";',
        '  return result;',
        '};',
      ].join('\n'),
    );
    ctx = await chromium.launchPersistentContext('', {
      ...launch,
      headless: true,
      args: ['--disable-extensions-except=' + path, '--load-extension=' + path],
    });
    const page = await ctx.newPage();
    const ready =
      ctx.serviceWorkers()[0] || (await ctx.waitForEvent('serviceworker', { timeout: 15000 }));
    assert(ready.url().startsWith('chrome-extension://'));
    page.on('pageerror', (e) => console.error('Fixture error', e.message));
    const rows = Array.from(
      { length: 24 },
      (_, i) =>
        '<article data-testid="conversation-turn-' +
        (i + 1) +
        '" data-turn="' +
        (i % 2 ? 'assistant' : 'user') +
        '" data-message-id="m' +
        i +
        '" style="height:165px"><div class="' +
        (i % 2 ? 'markdown' : 'whitespace-pre-wrap') +
        '">synthetic line ' +
        i +
        '</div>' +
        (i === 3
          ? '<div class="katex-display"><span data-latex="x^2"></span></div>'
          : i === 21
            ? '<span data-tex="a_i"></span>'
            : '') +
        '</article>',
    );
    await page.route('**/*', (route) =>
      route.request().url() === url
        ? route.fulfill({
            contentType: 'text/html;charset=utf-8',
            body:
              '<!doctype html><title>fixture</title><main style="height:600px;overflow-y:auto">' +
              rows.join('') +
              '</main>',
          })
        : route.abort(),
    );
    const downloads = [];
    page.on('download', (d) => downloads.push(d));
    await page.goto(url);
    await page.waitForFunction(() => document.title === 'checkpoint-written', null, { timeout: 60000 });
    assert.equal(downloads.length, 0);
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 60000 }),
      page.reload(),
    ]);
    await page.waitForFunction(() => document.title === 'checkpoint-removed');
    assert.equal(downloads.length, 1);
    const { md, report } = unpack(readFileSync(await download.path()));
    assert.equal(report.state, 'matched', JSON.stringify(report));
    assert.equal(report.checkpoint.status, 'verified');
    assert.deepEqual(
      readExport(md, 'synthetic').rows.map((r) => r.text),
      rows.map(
        (_, i) => 'synthetic line ' + i + (i === 3 ? '\n\n$$\nx^2\n$$' : i === 21 ? '\n\n$a_i$' : ''),
      ),
    );
    assert.equal(report.coverage.formulas.display, 1);
    assert.equal(report.coverage.formulas.inline, 1);
    const options = await ctx.newPage();
    await options.goto('chrome-extension://' + new URL(ready.url()).host + '/inspect.html#branches');
    await options.fill('#focus', '8,9');
    await options.setInputFiles('#branch-files', {
      name: 'from-scan.zip',
      mimeType: 'application/zip',
      buffer: readFileSync(await download.path()),
    });
    await options.locator('#branch-save').waitFor({ timeout: 12000 });
    const status = await options.locator('#branch-result').innerText();
    assert(
      status.includes('8、9') &&
        status.includes('恢复 通过') &&
        status.includes('行内公式 1') &&
        status.includes('独立公式 1'),
      status,
    );
    const [batch] = await Promise.all([options.waitForEvent('download'), options.click('#branch-save')]);
    assert(readFileSync(await batch.path()).includes('branch-1/ThreadPick.md'));
    console.log('PASS MV3 branch import: exported ZIP, focus, formulas and download');
    console.log(
      'PASS MV3 audit: 24 rows, IndexedDB commit, forced reload, resume, verified output, cleanup',
    );
  } finally {
    await ctx?.close();
    rmSync(temp, { force: true, recursive: true });
  }
}
