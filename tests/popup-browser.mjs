// No real accounts, profile or network. Chrome's headless keyboard events don't
// grant activeTab. Check denial first, then grant only loopback in a test copy.
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { readExport } from '../extension/reader.js';

export async function checkPermissions(worker, page) {
  const url = 'http://127.0.0.1:18736/c/fixture';
  await page.route(url, route => route.fulfill({ contentType: 'text/html', body: '<main>local</main>' }));
  await page.goto(url);
  const access = await worker.evaluate(async () => {
    const { origins, permissions } = await chrome.permissions.getAll();
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const injected = await chrome.scripting.executeScript({
      target: { tabId: tab.id }, func: () => true,
    }).then(() => true, () => false);
    return { origins: origins.sort(), permissions: permissions.sort(), injected, canSeeUrl: !!tab.url };
  });
  assert.deepEqual(access, {
    origins: ['https://chat.openai.com/*', 'https://chatgpt.com/*', 'https://gemini.google.com/*'],
    permissions: ['activeTab', 'scripting', 'storage'], injected: false, canSeeUrl: false,
  });
  console.log('PASS MV3 permissions: only three dock origins, no URL or injection on unrelated sites');
}

export async function popupBrowser(source, launch) {
  await checkPopup(source, launch, true);
  await checkPopup(source, launch, false);
}

async function checkPopup(source, launch, unlocked) {
  const temp = mkdtempSync(join(tmpdir(), 'threadpick-popup-'));
  const path = join(temp, 'extension');
  const origin = 'http://127.0.0.1:18736';
  const demo = JSON.parse(readFileSync('frontend/sample.json', 'utf8'));
  demo.parent_conversation_id = 'original';
  demo.mapping.question.message.id = 'question';
  const original = {
    id: 'original', title: '上游示例', current_node: 'question',
    mapping: {
      first: { parent: null, message: { id: 'first', author: { role: 'user' }, content: { parts: ['较早的问题'] } } },
      question: { parent: 'first', message: demo.mapping.question.message },
    },
  };
  let ctx;
  try {
    cpSync(source, path, { recursive: true });
    const edit = (name, fn) => {
      const file = join(path, name);
      writeFileSync(file, fn(readFileSync(file, 'utf8')));
    };
    edit('manifest.json', s => {
      const manifest = JSON.parse(s);
      const local = ['http://127.0.0.1/*'];
      manifest.content_scripts[0].matches = manifest.web_accessible_resources[0].matches = local;
      return JSON.stringify({ ...manifest, host_permissions: local });
    });
    edit('adapters/schema.js', s => s.replace('https://chatgpt.com', origin).replace('https://gemini.google.com', origin));
    if (!unlocked) edit('entitlements.js', s => s.replace('unlockAll: true', 'unlockAll: false'));
    // Open popup.html as a separate extension tab, pointing at the synthetic tab.
    edit('popup.js', s => s.replaceAll('active: true, currentWindow: true', "url: 'http://127.0.0.1/*'"));
    ctx = await chromium.launchPersistentContext('', {
      ...launch, headless: true, ignoreDefaultArgs: ['--disable-extensions'],
      args: ['--disable-extensions-except=' + path, '--load-extension=' + path],
    });
    ctx.setDefaultTimeout(15000);
    const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
    const popup = 'chrome-extension://' + new URL(worker.url()).host + '/popup.html';
    const tab = ctx.pages()[0] || await ctx.newPage();
    const page = await ctx.newPage();
    const requests = [];
    await page.setViewportSize({ width: 380, height: 600 });
    await ctx.addInitScript(() => { window.print = () => { document.title = 'Print called'; }; });
    await ctx.addCookies([{ name: 'fixture', value: 'session', url: origin, httpOnly: true }]);
    await ctx.route(/^https?:/, async route => {
      const req = route.request(), url = new URL(req.url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/api/auth/session' || url.pathname.startsWith('/backend-api/')) {
        const headers = await req.allHeaders();
        requests.push([url.pathname, headers.cookie, headers.authorization, headers.referer]);
        return route.fulfill({ json: url.pathname.endsWith('/session') ? { accessToken: 'fixture-only' } :
          url.pathname.endsWith('/original') ? original : demo });
      }
      if (!req.isNavigationRequest()) return route.abort();
      return route.fulfill({ contentType: 'text/html;charset=utf-8', body:
        '<title>Offline</title><main><user-query>问题<button><img alt="photo.png" ' +
        'src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=">' +
        '</button></user-query><model-response>' +
        '<details><summary>Show thinking</summary>思考示例</details><message-content>回答</message-content>' +
        '</model-response></main><aside><canvas-editor>offline-canvas</canvas-editor></aside>' +
        '<script>window.fetch = () => { throw Error("page fetch"); }</script>' });
    });
    const open = async route => {
      await tab.goto(origin + route);
      await page.goto(popup);
    };
    const download = async id => {
      await page.click('#' + id);
      const [file] = await Promise.all([tab.waitForEvent('download'), page.click('#export')]);
      return readFileSync(await file.path(), 'utf8');
    };
    await open('/');
    await page.locator('#unsupported').waitFor();
    await open('/c/' + demo.id + '?private=omit');
    const dock = tab.locator('html > div').first();
    await dock.waitFor();
    assert.equal(await dock.evaluate(n => n.shadowRoot), null);
    await page.locator('#conversation').waitFor();
    assert.equal(await page.isVisible('#upgrade'), !unlocked);
    assert.equal(await page.isVisible('#plan'), !unlocked);
    if (unlocked) assert.equal(await page.locator('[data-feature]:visible').count(), 0);
    else {
      await page.click('#inspect');
      await page.locator('#sheet').waitFor();
      assert.deepEqual(requests, []);
      await page.click('#close');
      await worker.evaluate(() => chrome.storage.local.set({ licenseTestMode: true }));
      await page.click('#pdf');
      await page.click('#enterKey');
      await page.fill('#key', 'TPRO-TEST-2026-DEMO');
      await page.click('#activate');
      await page.getByText('Pro 已激活', { exact: false }).waitFor();
      await page.click('#back');
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 380);
    if (process.env.POPUP_PREVIEW) {
      await page.screenshot({ path: 'target/light.png' });
      await page.click('#theme');
      await page.screenshot({ path: 'target/dark.png', animations: 'disabled' });
      await page.click('#pdf');
      await page.screenshot({ path: 'target/pdf.png', animations: 'disabled' });
    }
    const md = await download('md');
    assert.equal(readExport(md, demo.id).rows.length, 2);
    assert.match(md, /来源 api/);
    assert.doesNotMatch(md, /fixture-only|private=omit/);
    assert.equal(await page.locator('#branch-mode').inputValue(), 'current');
    assert.equal(await page.isChecked('#trace-upstream'), false);
    await page.click('#inspect');
    await page.selectOption('#branch-mode', 'leaf:alternate');
    const alternate = await download('md');
    assert.match(alternate, /可以每周拍一张照片/);
    assert.doesNotMatch(alternate, /记下新叶数/);
    await page.selectOption('#branch-mode', 'all');
    await page.check('#trace-upstream');
    const combined = await download('html');
    assert.match(combined, /上游追溯路径.*上游示例/);
    assert.equal(combined.match(/较早的问题/g).length, 2);
    assert.match(combined, /href="#branch-2"/);
    assert.doesNotMatch(combined, /fixture-only|private=omit/);
    await open('/share/test');
    await page.locator('#md').waitFor();
    assert.equal(await page.isVisible('#branches'), false);
    await open('/u/0/app/test');
    await page.check('#thinking');
    assert.equal(await page.isVisible('#branches'), false);
    let downloads = 0;
    tab.on('download', () => downloads++);
    if (unlocked) {
      await page.click('#md');
      await page.click('#export');
      await page.locator('#stop').waitFor();
      await page.goto('about:blank');
      await page.goto(popup);
      await page.locator('#stop').waitFor();
      assert.match(await page.innerText('#status'), /Gemini/);
      assert.equal(await page.isDisabled('#export'), true);
      assert.equal(await tab.locator('html > div').last().evaluate(n => n.shadowRoot), null);
      await page.click('#stop');
      await page.getByText('已停止导出').waitFor();
      assert.equal(downloads, 0);
      await page.click('#zip');
      await page.click('#export');
      await page.locator('#stop').waitFor();
      const file = tab.waitForEvent('download');
      await page.goto('about:blank');
      const zip = readFileSync(await (await file).path());
      assert.equal(zip.readUInt32LE(), 0x04034b50);
      assert.ok(zip.includes('conversation.html') && zip.includes('manifest.json'));
      assert.ok(zip.includes('assets/01_photo.png') && zip.includes('assets/02_Canvas.txt') && zip.includes('offline-canvas'));
      assert.equal(downloads, 1);
      await page.goto(popup);
      await page.click('#md');
      await page.click('#export');
      await page.locator('#stop').waitFor();
      const size = tab.viewportSize();
      await tab.mouse.click(size.width - 52, size.height - 38);
      await page.getByText('已停止导出').waitFor();
      assert.equal(downloads, 1);
      console.log('PASS MV3 closed popup, progress recovery, stop without download, detached ZIP');
    }
    const html = await download('html');
    assert.match(html, /思考示例/);
    assert.match(html, /回答/);
    const pair = [
      ['/api/auth/session', 'fixture=session', undefined, undefined],
      ['/backend-api/conversation/' + demo.id, 'fixture=session', 'Bearer fixture-only', undefined],
    ];
    assert.deepEqual(requests, [...pair, ...pair, ...pair, ...pair,
      ['/backend-api/conversation/original', 'fixture=session', 'Bearer fixture-only', undefined]]);
    console.log('PASS MV3 popup: isolated fetch, scoped Bearer, branch selection, upstream HTML, Gemini and share controls');
    // Click by viewport position because page scripts cannot query a closed shadow tree.
    await dock.click();
    const { width, height } = tab.viewportSize();
    const [fromDock] = await Promise.all([
      tab.waitForEvent('download'),
      tab.mouse.click(width - 110, height / 2 - 54),
    ]);
    assert.match(readFileSync(await fromDock.path(), 'utf8'), /回答/);
    if (unlocked) assert.deepEqual(await worker.evaluate(() => chrome.storage.local.get(['license', 'licenseTestMode'])), {});
    await page.click('#batch');
    await page.check('#tabs input');
    const [batch] = await Promise.all([tab.waitForEvent('download'), page.click('#confirm')]);
    assert.match(readFileSync(await batch.path(), 'utf8'), /回答/);
    await page.click('#cancel');
    await page.click('#notes');
    const [vault] = await Promise.all([ctx.waitForEvent('page'), page.click('#export')]);
    await vault.waitForSelector('button');
    await vault.evaluate(() => {
      window.showSaveFilePicker = async () => ({
        name: 'fixture.md', createWritable: async () => ({
          write: async text => { window.saved = text; }, close: async () => {},
        }),
      });
    });
    await vault.click('button');
    await vault.getByText('已保存 fixture.md').waitFor();
    assert.match(await vault.evaluate(() => window.saved), /回答/);
    await page.selectOption('#destination', 'notion');
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { value: {
        async write([item]) {
          window.blocks = await (await item.getType('text/html')).text();
        },
      } });
    });
    await page.click('#export');
    await page.waitForFunction(() => window.blocks?.includes('回答'));
    assert.match(await page.evaluate(() => window.blocks), /<article/);
    await page.click('#pdf');
    const [print] = await Promise.all([ctx.waitForEvent('page'), page.click('#export')]);
    await print.waitForSelector('article');
    await print.waitForFunction(() => document.title === 'Print called');
    assert.equal(await print.locator('article').count(), 2);
    await tab.evaluate(() => history.pushState(null, '', '/'));
    await dock.waitFor({ state: 'detached' });
    console.log('PASS MV3 dock, SPA, batch, Vault, Notion, print', unlocked ? 'without activation' : 'after Free gate and Pro activation');
    console.log('PASS MV3 popup: isolated fetch, same-origin cookies, scoped Bearer header, Markdown and offline HTML');
  } finally {
    await ctx?.close();
    rmSync(temp, { recursive: true, force: true });
  }
}
