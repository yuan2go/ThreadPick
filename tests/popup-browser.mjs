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
    return { origins, permissions: permissions.sort(), injected, canSeeUrl: !!tab.url };
  });
  assert.deepEqual(access, { origins: [], permissions: ['activeTab', 'scripting'], injected: false, canSeeUrl: false });
  console.log('PASS MV3 permissions: no persistent host grant, no URL or injection before user action');
}

export async function popupBrowser(source, launch) {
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
    edit('manifest.json', s => JSON.stringify({ ...JSON.parse(s), host_permissions: ['http://127.0.0.1/*'] }));
    edit('adapters/schema.js', s => s.replace('https://chatgpt.com', origin).replace('https://gemini.google.com', origin));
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
        '<title>Offline</title><main><user-query>问题</user-query><model-response>' +
        '<details><summary>Show thinking</summary>思考示例</details><message-content>回答</message-content>' +
        '</model-response></main><script>window.fetch = () => { throw Error("page fetch"); }</script>' });
    });
    const open = async route => {
      await tab.goto(origin + route);
      await page.goto(popup);
    };
    const download = async id => {
      const [file] = await Promise.all([page.waitForEvent('download'), page.click('#' + id)]);
      return readFileSync(await file.path(), 'utf8');
    };
    await open('/');
    await page.locator('#unsupported').waitFor();
    await open('/c/' + demo.id + '?private=omit');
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
  } finally {
    await ctx?.close();
    rmSync(temp, { recursive: true, force: true });
  }
}
