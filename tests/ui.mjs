// Run against a built Vite preview or the live Compose stack, using only synthetic inputs.
import { chromium } from 'playwright-core';
import { auditBrowser } from './audit-browser.mjs';
import { checkPermissions, popupBrowser } from './popup-browser.mjs';
import { traceBrowser } from './trace-browser.mjs';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { EOL } from 'node:os';
import assert from 'node:assert/strict';
import vm from 'node:vm';

const root = process.env.THREADPICK_BASE_URL || 'http://127.0.0.1:4173/';
const doc = JSON.parse(readFileSync('frontend/sample.json', 'utf8'));
function makeExport() {
  const source = readFileSync('extension/scan.js', 'utf8');
  const scan = {
    id: doc.id,
    canonical: 'https://chatgpt.com/c/' + doc.id,
    nameOf: (r) => (r === 'user' ? '用户' : '助手'),
    escapeTag: (s) => s,
  };
  vm.runInNewContext(
    source.slice(source.indexOf('  const soft='), source.indexOf('  function createPanel()')),
    scan,
  );
  const rows = ['question', 'answer'].map((mid, i) => {
    const msg = doc.mapping[mid].message;
    return {
      mid,
      uid: mid,
      num: i + 1,
      role: msg.author.role,
      text: msg.content.parts[0],
      explicit: true,
      flags: [],
    };
  });
  const log = { rows, notes: [] };
  const result = scan.reconcile(log, log);
  return scan.exportText(doc.title, { ...result, counts: [2, 2], initial: result.stat, tries: 0 });
}
const md = makeExport();
const file = (text) => ({ name: 'web.md', mimeType: 'text/markdown', buffer: Buffer.from(text) });
const executablePath = process.env.CHROMIUM_PATH;
const launch = executablePath ? { executablePath } : { channel: 'chromium' };
const browser = await chromium.launch({ ...launch, headless: true });
try {
  const errors = [],
    sent = [];
  const page = await browser.newPage({ viewport: { width: 1280, height: 830 } });
  page.setDefaultTimeout(12000);
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('request', (req) => {
    if (req.method() === 'POST') sent.push(req.postData() || '');
    if (req.url().startsWith('http') && new URL(req.url()).origin !== new URL(root).origin)
      errors.push('Unexpected origin');
  });
  const click = (label) => page.getByText(label, { exact: true }).first().click();
  const download = async (label) => {
    const [d] = await Promise.all([page.waitForEvent('download'), click(label)]);
    return [d.suggestedFilename(), readFileSync(await d.path())];
  };
  // Reproduce skipped rendering in Chromium without a live account or a synthetic innerText getter.
  await page.setContent('<main style="overflow:auto;height:320px">' +
    '<mat-progress-spinner style="display:block;visibility:hidden;width:0;height:0"></mat-progress-spinner>' +
    '<user-query style="display:block;height:280px;visibility:hidden;content-visibility:auto">' +
    '<span class="user-query-container">离屏测试</span></user-query>' +
    '<model-response style="display:block;height:1800px">合成回答</model-response></main>');
  for (const adapter of ['dom', 'gemini']) {
    await page.addScriptTag({ path: resolve(process.env.EXTENSION_DIR || 'extension', 'adapters', adapter + '.js') });
  }
  const capture = await page.evaluate(async () => {
    const main = document.querySelector('main'), prompt = document.querySelector('user-query');
    main.scrollTop = 1200;
    const before = [prompt.innerText, prompt.textContent, prompt.getBoundingClientRect().height, main.scrollTop];
    const result = await window.threadPickGemini({ url: location.href }, () => {}, () => true);
    return { before, after: main.scrollTop, messages: result.messages.map(m => m.content), issues: result.issues };
  });
  assert.deepEqual(capture.before, ['', '离屏测试', 280, 1200]);
  assert.deepEqual(capture.messages, ['离屏测试', '合成回答']);
  assert.deepEqual(capture.issues, []);
  assert.equal(capture.after, 1200);
  console.log('PASS Chromium: offscreen Gemini text, idle spinner and restored scroll position');
  // Use real scroll events. Prepending does not move this pane away from
  // zero, so assigning zero again would strand the second history page.
  const history = await page.evaluate(async () => {
    const main = document.querySelector('main');
    main.style.cssText = '';
    main.innerHTML = '<aside><mat-progress-spinner aria-label="正在加载 Gem 和近期对话" ' +
      'style="display:block;visibility:hidden;width:0;height:0"></mat-progress-spinner></aside>' +
      '<mat-spinner style="display:block;width:16px;height:16px"></mat-spinner>' +
      '<infinite-scroller class="chat-history" style="display:block;overflow:auto;overflow-anchor:none;height:340px"></infinite-scroller>';
    const box = main.querySelector('infinite-scroller');
    let first = 31, loads = 0;
    function prepend() {
      const rows = [];
      for (let i = first - 10; i < first; i++) {
        const chip = i === 5 ? '<button class="attachment-chip">demo.pdf</button>' : '';
        rows.push('<div style="visibility:hidden;content-visibility:auto;height:60px"><user-query>' +
          '<span class="user-query-container" style="visibility:hidden"><user-query-content class="user-query-container">' +
          '<div class="file-preview-container">' + chip + '</div>' +
          '<div class="query-content"' + (chip ? ' role="toolbar"' : '') + '>合成问' + i + '</div>' +
          '</user-query-content></span></user-query></div><model-response style="display:block;height:60px">合成答' +
          i + '</model-response>');
      }
      first -= 10;
      box.insertAdjacentHTML('afterbegin', rows.join(''));
    }
    prepend();
    box.scrollTop = 800;
    const anchor = box.lastElementChild, y = anchor.getBoundingClientRect().top;
    box.addEventListener('scroll', () => {
      if (box.scrollTop === 0 && first > 1) {
        loads++;
        setTimeout(prepend, 60);
      }
    });
    const result = await window.threadPickGemini({ url: location.href }, () => {}, () => true);
    return { loads, restored: y === anchor.getBoundingClientRect().top, issues: result.issues,
      content: result.messages.map(m => m.content), files: result.messages.flatMap(m => m.attachments || []) };
  });
  assert.deepEqual(history.content, Array.from({ length: 30 }, (_, i) => ['合成问' + (i + 1), '合成答' + (i + 1)]).flat());
  assert.deepEqual(history.files, ['demo.pdf']);
  assert.deepEqual(history.issues, []);
  assert.equal(history.loads, 2);
  assert.ok(history.restored);
  console.log('PASS Chromium: exact Gemini scroller, two history pages, hidden attached prompt and anchor');
  await page.goto(root);
  await page.getByText('服务已连接').waitFor();
  await page.fill('#target', 'https://example.org/c/demo');
  await click('打开会话');
  await page.getByRole('alert').waitFor();
  const [, zip] = await download('下载扩展');
  assert.equal(zip.toString('ascii', 0, 2), 'PK');
  await click('试用示例');
  const [name, body] = await download('下载 Markdown');
  assert(name.endsWith('.md') && body.toString().includes('上接 M1'));
  await page.getByRole('checkbox').uncheck();
  assert(!(await download('下载 Markdown'))[1].toString().includes('上接 M1'));
  assert.equal(JSON.parse((await download('保存单会话 JSON'))[1]).id, doc.id);
  await click('生成交接文档');
  const editor = page.locator('#handoff-text');
  await editor.waitFor();
  const fromArchive = await editor.inputValue();
  assert(fromArchive.includes('备份 · 会话 ID') && fromArchive.includes('怎样记录一盆薄荷'));
  assert(!fromArchive.includes('拍一张照片'));
  const before = sent.length;
  await page.setInputFiles('#handoff-file', file(md));
  await page.waitForFunction(() =>
    document.querySelector('#handoff-text')?.value.includes('网页导出 · 会话 ID'),
  );
  const edited = (await editor.inputValue()) + '\n手工补充的任务';
  await editor.fill(edited);
  await page
    .context()
    .grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(root).origin });
  await click('复制交接稿');
  await page.getByText('已复制，粘贴到新聊天即可继续。').waitFor();
  // Chromium uses native line endings on the Windows clipboard. Downloads stay LF.
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), edited.replaceAll('\n', EOL));
  const [handoffName, handoff] = await download('下载交接文档');
  assert(handoffName.endsWith('-HANDOFF.md'));
  assert.equal(handoff.toString(), edited);
  await page.setInputFiles('#handoff-file', file(md.slice(0, -9)));
  await page.getByRole('alert').waitFor();
  assert.equal(await editor.count(), 0);
  assert.equal(sent.length, before, 'web handoff must never post its input or draft');
  await click('备份导出');
  await click('核对网页文件');
  const compare = async (text, expected) => {
    await page.locator('#markdown').setInputFiles(file(text));
    await page.getByText(expected, { exact: false }).first().waitFor();
  };
  await compare(md, '与备份当前分支一致');
  const [, report] = await download('保存核对报告');
  assert.equal(JSON.parse(report).matchedIds, 2);
  assert(!report.toString().includes('薄荷'));
  await compare(md.replace('10 cm', '11 cm'), '作者或正文不同 1 条');
  await compare(md.slice(0, -9), '截断');
  assert(!(await page.getByText('保存核对报告').count()));
  await click('清空');
  await page.setInputFiles('#files', {
    name: 'batch.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify([doc, { ...doc, title: 'private-other', id: 'other' }])),
  });
  await click('读取备份');
  await page.getByText('找到 2 条会话').waitFor();
  await page.getByLabel('按标题或 ID 搜索').fill('薄荷');
  await page.locator('.choices button').first().click();
  await page.getByText('选择网页 Markdown').waitFor();
  assert(
    sent.length >= 7 &&
      sent.every((s) => !s.includes('private-other') && !s.includes('<!-- ThreadPick')),
  );
  await click('浏览器扩展');
  await page.waitForFunction(() =>
    document.querySelector('.box a[draggable]')?.getAttribute('href')?.startsWith('javascript:'),
  );
  await page.setViewportSize({ width: 375, height: 750 });
  for (const hash of ['live', 'verify', 'backup', 'handoff', 'extension', 'guide']) {
    await page.goto(new URL('#' + hash, root).href);
    await page.waitForSelector('nav a[aria-current][href="#' + hash + '"]', { state: 'attached' });
    assert(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      hash + ' overflows',
    );
  }
  assert.deepEqual(errors, []);
  console.log(
    'PASS React: Worker, archive selection, isolated requests, export, handoff, comparison, extension, mobile',
  );
} finally {
  await browser.close();
}

// Chromium with unpacked MV3. Never visits an account or an external page.
if (!executablePath || process.env.TEST_MV3) {
  const path = resolve(process.env.EXTENSION_DIR || 'extension');
  const ctx = await chromium.launchPersistentContext('', {
    ...launch,
    headless: true,
    args: ['--disable-extensions-except=' + path, '--load-extension=' + path],
  });
  try {
    const worker =
      ctx.serviceWorkers()[0] || (await ctx.waitForEvent('serviceworker', { timeout: 15000 }));
    const page = await ctx.newPage();
    await page.goto('chrome-extension://' + new URL(worker.url()).host + '/inspect.html');
    await page.click('[data-page="handoff"]');
    const empty = page.locator('.relay-empty');
    await empty.waitFor();
    const cards = page.locator('#handoff .columns > article');
    const heights = () => cards.evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().height));
    const [left, right] = await heights();
    assert.ok(left > 0 && left === right);
    assert.equal(await empty.evaluate(n => getComputedStyle(n).borderTopStyle), 'dashed');
    await page.setInputFiles('#input', file(md));
    await page.getByText('已读取网页索引').waitFor();
    const editor = page.locator('#draft');
    await editor.waitFor();
    assert(!(await empty.isVisible()));
    assert.equal(new Set(await heights()).size, 1);
    assert((await editor.inputValue()).includes('怎样记录一盆薄荷'));
    await editor.fill('仅导出手工核对后的内容');
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('#save')]);
    assert.equal(readFileSync(await download.path(), 'utf8'), '仅导出手工核对后的内容');
    await page.setInputFiles('#input', file(md.slice(0, -20)));
    await page.getByText('截断').waitFor();
    assert(!(await editor.isVisible()));
    assert.equal(await editor.inputValue(), '');
    assert(await empty.isVisible());
    await page.setInputFiles('#input', 'tests/fixtures/checkpoint-v02.json');
    await page.locator('#resume').waitFor();
    assert(!(await editor.isVisible()));
    await page.click('[data-page="backup"]');
    await page.fill('#target',doc.id);
    await page.setInputFiles('#archive','frontend/sample.json');
    await page.locator('#backup-save').waitFor();
    const [saved]=await Promise.all([page.waitForEvent('download'),page.click('#backup-save')]);
    const {unpack}=await import('./audit-helpers.mjs');
    const backup=unpack(readFileSync(await saved.path()));
    assert.equal(backup.report.total,2);
    assert(!backup.md.includes('拍一张照片'));
    await page.fill('#target','another');
    assert(!(await page.locator('#backup-save').isVisible()));
    console.log('PASS MV3: offline inspection, handoff, download, stale data, checkpoint and backup HTML/Markdown recovery');
    await checkPermissions(worker, page);
  } finally {
    await ctx.close();
  }
  await popupBrowser(path, launch);
  await auditBrowser(path,launch);
  await traceBrowser(path,launch);
}
