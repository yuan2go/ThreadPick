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
  const origin = 'https://127.0.0.1:18736';
  const demo = JSON.parse(readFileSync('frontend/sample.json', 'utf8'));
  demo.parent_conversation_id = 'original';
  demo.mapping.answer.message.content.parts.push('[sample.zip](/library?file_id=libfile_demo)');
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
      const local = ['https://127.0.0.1/*'];
      manifest.content_scripts[0].matches = manifest.web_accessible_resources[0].matches = local;
      return JSON.stringify({ ...manifest, host_permissions: local });
    });
    edit('archive.js', s => s.replace('https://chatgpt.com', origin));
    edit('adapters/schema.js', s => s.replace('https://chatgpt.com', origin).replace('https://gemini.google.com', origin));
    if (!unlocked) edit('entitlements.js', s => s.replace('unlockAll: true', 'unlockAll: false'));
    // Open popup.html as a separate extension tab, pointing at the synthetic tab.
    edit('popup.js', s => s.replaceAll('active: true, currentWindow: true', "url: 'https://127.0.0.1/*'"));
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
      if (url.pathname === '/backend-api/files/libfile_demo/download') {
        const headers = await req.allHeaders();
        assert.equal(headers.authorization, 'Bearer fixture-only');
        assert.equal(headers['chatgpt-account-id'], 'demo-team');
        assert.equal(headers.cookie, 'fixture=session');
        assert.equal(headers.referer, undefined);
        return route.fulfill({ json: { data: { downloadUrl: '/backend-api/estuary/content?id=sample&sig=temporary-only' } } });
      }
      if (url.pathname === '/backend-api/estuary/content') {
        const headers = await req.allHeaders();
        assert.equal(headers.authorization, undefined);
        assert.equal(headers['chatgpt-account-id'], undefined);
        assert.equal(headers.referer, undefined);
        return route.fulfill({ contentType: 'application/zip', body: 'offline-sample-bytes' });
      }
      if (url.pathname === '/api/auth/session' || url.pathname.startsWith('/backend-api/')) {
        const headers = await req.allHeaders();
        assert.equal(headers.accept, 'application/json');
        requests.push([url.pathname, headers.cookie, headers.authorization, headers.referer, headers['chatgpt-account-id']]);
        return route.fulfill({ json: url.pathname.endsWith('/session') ? { accessToken: 'fixture-only', account: { id: 'demo-team' } } :
          url.pathname.endsWith('/original') ? original : demo });
      }
      if (!req.isNavigationRequest()) return route.abort();
      return route.fulfill({ contentType: 'text/html;charset=utf-8',
        headers: url.pathname === '/app/trusted' ? { 'Content-Security-Policy': "require-trusted-types-for 'script'" } : {},
        body:
        '<title>Offline</title><main><aside aria-busy="true">导航</aside><div role="progressbar" style="height:2px"></div>' +
        '<user-query><div role="button" aria-label="展开"><p>  ## 示例标题 </p><p>问题</p><p>| 甲 | 乙 |</p><p>|---|---|</p>' +
        '<p>| 1 | 2 |</p><button>复制</button></div><button><img alt="photo.png" ' +
        'src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=">' +
        '</button>' + Array.from({ length: 11 }, (_, i) => '<button class="attachment-chip">样本' + i + '.zip</button>').join('') +
        '</user-query><model-response>' +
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
    if (unlocked) {
      for (const path of ['/c/dock', '/app/trusted']) {
        await open(path);
        const pill = tab.locator('[data-threadpick-dock]');
        await pill.waitFor();
        await page.locator('#conversation').waitFor();
        if (path.includes('trusted')) {
          assert.ok(await tab.evaluate(() => {
            try { document.createElement('div').innerHTML = 'blocked'; } catch { return true; }
            return false;
          }));
        }
        const box = await pill.boundingBox();
        await pill.click({ position: { x: box.width - 14, y: box.height / 2 } });
        await pill.waitFor({ state: 'detached' });
        await page.waitForFunction(() => !document.querySelector('#dock').checked);
        await page.check('#dock');
        await pill.waitFor();
        await pill.click();
        for (let i = 0; i < 6; i++) await tab.keyboard.press('Tab');
        await tab.keyboard.press('Enter');
        await pill.waitFor({ state: 'detached' });
        await page.click('#settings');
        await page.check('#settings-dock');
        await pill.waitFor();
        await page.uncheck('#settings-dock');
        await pill.waitFor({ state: 'detached' });
        await page.check('#settings-dock');
        await pill.waitFor();
      }
      console.log('PASS MV3 dock hide, popup sync and Trusted Types');
      await page.click('#back');
      await page.click('#zip');
      await page.click('#md');
      await page.hover('#zip');
      await page.focus('#zip');
      const frames = await page.locator('#formats button').evaluateAll(buttons => buttons.map(b => {
        const style = getComputedStyle(b);
        return [b.id, style.borderColor, style.outlineStyle === 'none' ? '' : style.outlineColor];
      }));
      const green = frames.find(([id]) => id === 'md')[1];
      assert.equal(green, 'rgb(13, 148, 136)');
      assert.deepEqual(frames.filter(([, border, outline]) => border === green || outline === green)
        .map(([id]) => id), ['md']);
    }
    await open('/c/' + demo.id + '?private=omit');
    const dock = tab.locator('html > div').first();
    await dock.waitFor();
    assert.equal(await dock.evaluate(n => n.shadowRoot), null);
    await page.locator('#conversation').waitFor();
    assert.equal(await page.isVisible('#upgrade'), !unlocked);
    assert.equal(await page.isVisible('#plan'), !unlocked);
    assert.equal(await page.isVisible('#beta'), unlocked);
    assert.equal(await page.locator('#formats > button').count(), 4);
    if (unlocked) assert.equal(await page.locator('[data-feature]:visible').count(), 0);
    else {
      await page.click('#branches summary');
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
      await page.click('#branches summary');
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 380);
    assert.ok(await page.evaluate(() => document.documentElement.scrollHeight <= 600), 'default popup fits without scrolling');
    if (unlocked && process.env.POPUP_PREVIEW) {
      await page.screenshot({ path: 'target/light.png' });
      await page.click('#theme');
      await page.screenshot({ path: 'target/dark.png', animations: 'disabled' });
      await page.click('#pdf');
      await page.screenshot({ path: 'target/pdf.png', animations: 'disabled' });
    }
    const md = await download('md');
    assert.equal(readExport(md, demo.id).rows.length, 2);
    assert.match(md, /来源 api/);
    assert.ok(md.includes('会话文件与附件总览') && md.includes('https://chatgpt.com/library?file_id=libfile_demo'));
    if (unlocked) {
      const bundle = await download('zip');
      await page.locator('#status').filter({ hasText: 'Library 1 / 1' }).waitFor();
      assert.match(bundle, /assets\/01_sample\.zip/);
      assert.match(bundle, /offline-sample-bytes/);
      assert.match(bundle, /在线原链/);
      assert.ok(bundle.includes('download-diagnostics.json') && bundle.includes('Library 1 / 1'));
      assert.doesNotMatch(bundle, /fixture-only|temporary-only|demo-team/);
      console.log('PASS MV3 Library: scoped metadata fetch, file download, local and online links');
    }
    assert.doesNotMatch(md, /fixture-only|private=omit/);
    assert.equal(await page.locator('#branch-mode').inputValue(), 'current');
    assert.equal(await page.isChecked('#trace-upstream'), false);
    await page.click('#branches summary');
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
      // Keep the synthetic page busy while closing and reopening the popup.
      await tab.locator('main').evaluate(n => n.setAttribute('aria-busy', 'true'));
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
      await tab.locator('main').evaluate(n => n.removeAttribute('aria-busy'));
      await page.click('#zip');
      await page.click('#export');
      await page.locator('#stop').waitFor();
      const file = tab.waitForEvent('download');
      await page.goto('about:blank');
      const zip = readFileSync(await (await file).path());
      assert.equal(zip.readUInt32LE(), 0x04034b50);
      assert.ok(zip.includes('conversation.html') && zip.includes('manifest.json'));
      assert.ok(zip.includes('11 个附件无页面直链') && !zip.includes('未取回 样本'));
      assert.ok(zip.includes('assets/01_photo.png') && zip.includes('assets/02_Canvas.txt') && zip.includes('offline-canvas'));
      assert.equal(downloads, 1);
      await page.goto(popup);
      // Re-inject the packaged adapter via a fresh popup. A cache hit must not
      // even temporarily move the reader's viewport.
      await tab.evaluate(async () => {
        document.querySelector('model-response').style.cssText = 'display:block;min-height:1300px';
        scrollTo(0, 250);
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        window.movements = [];
        addEventListener('scroll', () => window.movements.push(scrollY));
      });
      assert.match(await download('html'), /<h3>示例标题<\/h3>/);
      assert.deepEqual(await tab.evaluate(() => [scrollY, ...window.movements]), [250]);
      assert.equal(downloads, 2);
      await tab.locator('message-content').evaluate(n => { n.textContent = '回答已更新'; });
      await page.click('#md');
      await page.click('#export');
      await page.locator('#stop').waitFor();
      const size = tab.viewportSize();
      await tab.mouse.click(size.width - 52, size.height - 38);
      await page.getByText('已停止导出').waitFor();
      assert.equal(downloads, 2);
      console.log('PASS MV3 closed popup, progress recovery, stop without download, detached ZIP');
    }
    const html = await download('html');
    assert.match(html, /思考示例/);
    assert.match(html, /回答/);
    const pair = [
      ['/api/auth/session', 'fixture=session', undefined, undefined, undefined],
      ['/backend-api/conversation/' + demo.id, 'fixture=session', 'Bearer fixture-only', undefined, 'demo-team'],
    ];
    assert.deepEqual(requests, [...pair, ...pair, ...pair, ...pair, ...(unlocked ? pair : []),
      ['/backend-api/conversation/original', 'fixture=session', 'Bearer fixture-only', undefined, 'demo-team']]);
    console.log('PASS MV3 popup: isolated fetch, scoped Bearer, branch selection, upstream HTML, Gemini and share controls');
    // The dock moves keyboard focus to Markdown in its closed shadow tree.
    await tab.evaluate(() => history.pushState(null, '', '/app/next'));
    await tab.waitForFunction(() => location.pathname === '/app/next');
    await dock.click();
    const [fromDock] = await Promise.all([
      tab.waitForEvent('download'),
      tab.keyboard.press('Enter'),
    ]);
    assert.match(fromDock.suggestedFilename(), /\.md$/);
    assert.match(fromDock.suggestedFilename(), /-next\.md$/);
    assert.match(readFileSync(await fromDock.path(), 'utf8'), /回答/);
    // The old popup must reject a changed conversation. Reopen on the new URL.
    await page.click('#export');
    await page.getByText('会话已切换，请重新打开扩展。').waitFor();
    await page.goto(popup);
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
    assert.match(await vault.evaluate(() => window.saved), /^---\ntitle: [\s\S]*> \[!note\]- 思考过程/);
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
    assert.equal(await print.locator('article.user table td').count(), 2);
    assert.equal(await print.locator('article.user h3').innerText(), '示例标题');
    assert.doesNotMatch(await print.locator('article.user').innerText(), /复制/);
    assert.equal(await print.locator('.print-bar button').isVisible(), true);
    for (const role of ['user', 'assistant']) {
      await print.locator('#show-' + role + ' + span').click();
      assert.equal(await print.locator('article:visible').count(), 1);
      assert.equal(await print.locator('article.' + role).isVisible(), true);
      assert.equal(await print.locator('nav a:visible').count(), 1);
    }
    await print.emulateMedia({ media: 'print', colorScheme: 'dark' });
    assert.equal(await print.locator('article:visible').count(), 2);
    assert.equal(await print.locator('.filters').isVisible(), false);
    assert.equal(await print.locator('.print-bar').isVisible(), false);
    assert.equal(await print.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(255, 255, 255)');
    const pdf = await print.pdf({ preferCSSPageSize: true });
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
    if (unlocked) {
      // Exercise the packaged task rather than filtering fixture output in the test.
      await tab.goto(origin + '/app/range');
      await tab.evaluate(() => {
        document.querySelector('main').innerHTML =
          '<user-query>omitPrompt1</user-query><model-response>omitAnswer1</model-response>' +
          '<user-query>omitPrompt2</user-query><model-response>keepAnswer2' +
          '<pre><code class="language-js">' + 'x'.repeat(3000) + '</code></pre>' +
          '<ul><li>list entry</li></ul><table><tr><th>Column</th></tr><tr><td>value</td></tr></table></model-response>' +
          '<user-query>omitPrompt3</user-query><model-response>omitAnswer3</model-response>';
      });
      await page.goto(popup);
      await page.click('#md');
      await page.click('#obsidian');
      await page.check('#assistant');
      await page.check('#range');
      await page.fill('#start', '2');
      await page.fill('#end', '2');
      async function filtered(id, suffix) {
        await page.click('#' + id);
        const [file] = await Promise.all([tab.waitForEvent('download'), page.click('#export')]);
        assert.ok(file.suggestedFilename().endsWith('-R2-2-仅助手.' + suffix));
        const data = readFileSync(await file.path(), 'utf8');
        assert.match(data, /keepAnswer2/);
        assert.doesNotMatch(data, /omitPrompt|omitAnswer|offline-canvas/);
        return data;
      }
      assert.match(await filtered('md', 'md'), /^---\ntitle: [\s\S]*messages: 1\n/);
      await page.click('#notion');
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', { value: {
          async write([item]) {
            window.markdown = await (await item.getType('text/plain')).text();
            window.blocks = await (await item.getType('text/html')).text();
          },
        } });
      });
      await page.click('#copy');
      await page.waitForFunction(() => window.blocks?.includes('keepAnswer2'));
      const [blocks, markdown] = await page.evaluate(() => [window.blocks, window.markdown]);
      assert.doesNotMatch(blocks + markdown, /omitPrompt|omitAnswer|<!-- ThreadPick|conversation_id:/);
      assert.match(blocks, /language-js[\s\S]*<ul>[\s\S]*<thead>/);
      await filtered('html', 'html');
      await filtered('zip', 'zip');
      await page.click('#pdf');
      const [proof] = await Promise.all([ctx.waitForEvent('page'), page.click('#export')]);
      await proof.waitForFunction(() => document.title === 'Print called');
      await proof.emulateMedia({ media: 'print', colorScheme: 'dark' });
      assert.equal(await proof.locator('article').count(), 1);
      assert.match(await proof.innerText('header'), /第 2 至 2 轮 · 仅助手/);
      assert.doesNotMatch(await proof.innerText('body'), /omitPrompt|omitAnswer/);
      assert.ok(await proof.locator('pre').evaluate(n => n.textContent.length === 3000 && n.scrollWidth <= n.clientWidth + 1));
      assert.equal(await proof.locator('thead').evaluate(n => getComputedStyle(n).display), 'table-header-group');
      assert.ok((await proof.pdf({ preferCSSPageSize: true })).length > 1000);
      console.log('PASS MV3 filtered exports: Obsidian, Notion blocks, HTML, ZIP and A4 print with wrapped code');
      // Exercise both entry points in the real isolated world, including a
      // ChatGPT route whose mock API has different rows from the loaded DOM.
      for (const chat of [false, true]) {
        await tab.goto(origin + (chat ? '/c/select' : '/app/select'));
        await tab.evaluate(chat => {
          const main = document.querySelector('main');
          main.replaceChildren();
          for (let i = 0; i < 4; i++) {
            const row = document.createElement(chat ? 'article' : i % 2 ? 'model-response' : 'user-query');
            row.style.cssText = 'display:block;margin:12px 100px;padding:8px';
            if (chat) row.dataset.messageAuthorRole = i % 2 ? 'assistant' : 'user';
            row.textContent = (i % 2 ? 'selectedBody' : 'omitBody') + i;
            main.append(row);
          }
          if (!chat) {
            main.style.cssText = 'overflow:auto;height:120px';
            main.scrollTop = 40;
            main.dataset.initial = String(main.scrollTop);
            main.addEventListener('scroll', () => {
              if (main.scrollTop === 0) main.dataset.jumped = 'yes';
            });
          }
        }, chat);
        const picked = tab.locator('[data-threadpick-selection]');
        if (chat) {
          const chooser = await ctx.newPage();
          await chooser.goto(popup);
          await Promise.all([chooser.waitForEvent('close'), chooser.click('#pick')]);
        } else {
          await tab.locator('[data-threadpick-dock]').click();
          await tab.keyboard.press('Shift+Tab');
          await tab.keyboard.press('Enter');
        }
        await picked.waitFor();
        assert.equal(await picked.evaluate(n => n.shadowRoot), null);
        await tab.keyboard.press('Enter'); // Only assistants
        for (let i = 0; i < 7; i++) await tab.keyboard.press('Tab');
        const [file] = await Promise.all([tab.waitForEvent('download'), tab.keyboard.press('Enter')]);
        assert.ok(file.suggestedFilename().endsWith('-精选2条.md'));
        const body = readFileSync(await file.path(), 'utf8');
        assert.match(body, /已筛选 2 条 · 保留原序号/);
        assert.doesNotMatch(body, /omitBody/);
        assert.deepEqual(readExport(body).rows.map(row => [row.originalNumber, row.text]),
          [[2, 'selectedBody1'], [4, 'selectedBody3']]);
        if (chat) await tab.keyboard.press('Escape');
        else {
          const position = await tab.locator('main').evaluate(n => [n.dataset.initial, n.scrollTop, n.dataset.jumped || 'no']);
          assert.deepEqual(position, ['40', 40, 'no']);
          await tab.evaluate(() => history.pushState(null, '', '/app/new'));
        }
        await picked.waitFor({ state: 'detached' });
      }
      console.log('PASS MV3 selective downloads from popup and dock, Esc and pushState');
    }

    await tab.evaluate(() => history.pushState(null, '', '/'));
    await dock.waitFor({ state: 'detached' });
    console.log('PASS MV3 dock, SPA, batch, Vault, Notion, print', unlocked ? 'without activation' : 'after Free gate and Pro activation');
    console.log('PASS MV3 popup: isolated fetch, same-origin cookies, scoped Bearer header, Markdown and offline HTML');
  } finally {
    await ctx?.close();
    rmSync(temp, { recursive: true, force: true });
  }
}
