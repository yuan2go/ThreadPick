import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { readExport } from '../extension/reader.js';
import * as exporter from '../extension/export.js';
import { activate, isPro } from '../extension/license.js';
import { ENTITLEMENT_CONFIG } from '../extension/entitlements.js';

function restrictedBuild(t) {
  const previous = ENTITLEMENT_CONFIG.unlockAll;
  ENTITLEMENT_CONFIG.unlockAll = false;
  t.after(() => { ENTITLEMENT_CONFIG.unlockAll = previous; });
}

const read = file => readFileSync('extension/' + file, 'utf8');
const chat = 'https://chatgpt.com/c/demo';
const gem = 'https://gemini.google.com/app/demo';
const tick = () => new Promise(resolve => setImmediate(resolve));

test('popup CSP and packaged MV3 resources', () => {
  const config = readFileSync('frontend/vite.config.ts', 'utf8').split('function downloads()')[1].split('function assets')[0];
  for (const page of ['popup.html', 'print.html']) {
    const { document } = new JSDOM(read(page)).window;
    for (const node of document.querySelectorAll('script,link')) {
      const file = node.getAttribute('src') || node.getAttribute('href');
      assert.ok(file && /^[\w.-]+$/.test(file));
      assert.ok(config.includes("'" + file + "'"));
      assert.ok(read(file).length);
      assert.equal(node.textContent.trim(), '');
    }
    for (const node of document.querySelectorAll('*')) {
      assert.ok(!node.getAttributeNames().some(key => /^on/i.test(key)));
    }
  }
  for (const file of ['popup.css', 'content/floating-dock.js', 'print.js']) {
    const code = read(file).replace("createElementNS('http://www.w3.org/2000/svg', tag)", '');
    assert.doesNotMatch(code, /https?:\/\/|<script|\son\w+\s*=/i);
  }
  const manifest = JSON.parse(read('manifest.json'));
  assert.deepEqual(manifest.icons, manifest.action.default_icon);
  assert.equal(manifest.content_scripts.length, 1);
  const [dock] = manifest.content_scripts;
  assert.deepEqual(dock.matches, ['https://chatgpt.com/*','https://chat.openai.com/*','https://gemini.google.com/*']);
  assert.equal(dock.run_at, 'document_idle');
  assert.ok(dock.js.includes('content/floating-dock.js'));
  const files = readdirSync('extension', { recursive: true }).map(p => p.replaceAll('\\', '/'));
  for (const file of [manifest.action.default_popup, manifest.options_page, manifest.background.service_worker,
    ...Object.values(manifest.icons), ...dock.js, ...manifest.web_accessible_resources.flatMap(x => x.resources),
    'popup.css','popup.js','license.js','print.html','print.js']) {
    assert.ok(files.includes(file), file);
    assert.ok(config.includes("'" + file + "'"), file);
  }
});

function mockStorage(state = {}) {
  const listeners = [];
  const update = async values => {
    Object.assign(state, values);
    const changes = Object.fromEntries(Object.entries(values).map(([k,newValue]) => [k, { newValue }]));
    listeners.forEach(fn => fn(changes, 'local'));
  };
  return {
    state,
    local: { get: async () => ({ ...state }), set: update, remove: key => update({ [key]: undefined }) },
    onChanged: { addListener: fn => listeners.push(fn) },
  };
}

async function popup(t, url, storage = mockStorage()) {
  const { window } = new JSDOM(read('popup.html'));
  const target = exporter.identify(url);
  const messages = ['user','assistant','user','assistant'].map((role, i) => ({ id: String(i), role, content: 'body' + i }));
  const conv = { ...target, source: target?.api ? 'api' : 'dom', messages, title: '本地会话',
    warnings: [], exportedAt: new Date().toISOString() };
  const chrome = {
    tabs: { query: async () => [{ id: 1, url, title: '会话预览' }],
      sendMessage: async (_, msg) => msg.type === 'threadpick-preview' ? { url, users: 2, assistants: 2 } : conv },
    storage, runtime: { sendMessage: async ({ type, requestId, options }) => {
      if (type !== 'threadpick-start-export') return null;
      const selected = exporter.selectMessages(conv, options);
      return { requestId, stats: { users: 2, assistants: 2, rounds: 2, title: conv.title, source: conv.source },
        text: exporter.report(conv, selected.messages.length), warn: !!conv.warnings.length,
        payload: { md: exporter.toMarkdown(selected, options) } };
    } },
  };
  let copied;
  for (const [key, value] of Object.entries({ chrome, document: window.document,
    navigator: { clipboard: { writeText: async text => { copied = text; } } } })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
  }
  t.after(() => window.close());
  await import('../extension/popup.js?' + crypto.randomUUID());
  return { el: id => window.document.getElementById(id), window, storage, conv, copied: () => copied };
}

test('ChatGPT Free gates, opt-in mock activation, range validation and filtered copy', async t => {
  restrictedBuild(t);
  const { el, window, storage, copied } = await popup(t, chat, mockStorage({ licenseTestMode: true }));
  assert.equal(el('platform').textContent, 'ChatGPT');
  assert.match(el('engine').textContent, /API/);
  assert.equal(el('plan').textContent, 'FREE');
  for (const id of ['obsidian','notion','pdf','zip','notes','range','batch','inspect','trace-upstream']) {
    el(id).click();
    assert.equal(el('sheet').open, true);
    assert.equal(el('md').getAttribute('aria-pressed'), 'true');
    assert.equal(el('range').checked, false);
    el('close').click();
  }
  assert.equal(el('trace-upstream').checked, false);
  el('branch-mode').value = 'all';
  el('branch-mode').dispatchEvent(new window.Event('change'));
  assert.equal(el('sheet').open, true);
  assert.equal(el('branch-mode').value, 'current');
  el('close').click();
  el('upgrade').click();
  el('enterKey').click();
  el('key').value = 'bad';
  el('activate').click();
  await tick();
  assert.match(el('licenseStatus').textContent, /格式/);
  el('key').value = 'TPRO-TEST-2026-DEMO';
  el('activate').click();
  await tick();
  assert.equal(el('plan').textContent, 'PRO');
  assert.equal(el('upgrade').hidden, true);
  assert.equal(isPro(storage.state), true);
  el('back').click();
  el('branch-mode').value = 'all';
  el('branch-mode').dispatchEvent(new window.Event('change'));
  el('trace-upstream').click();
  assert.equal(el('sheet').open, false);
  assert.equal(el('branch-mode').value, 'all');
  assert.equal(el('trace-upstream').checked, true);
  el('pdf').click();
  assert.equal(el('pdf').getAttribute('aria-pressed'), 'true');
  el('notes').click();
  assert.equal(el('destination').hidden, false);
  el('range').click();
  await tick();
  assert.equal(el('bounds').hidden, false);
  assert.equal(el('end').max, '2');
  for (const value of ['0','1.5','3','']) {
    el('start').value = value;
    el('start').dispatchEvent(new window.Event('input', { bubbles: true }));
    assert.equal(el('export').disabled, true);
  }
  el('start').value = '2';
  el('assistant').click();
  el('copy').click();
  await tick();
  assert.match(copied(), /body3/);
  assert.doesNotMatch(copied(), /body[012]/);
  assert.match(el('status').textContent, /已筛选/);
  el('deactivate').click();
  await tick();
  assert.equal(el('bounds').hidden, true);
  assert.equal(el('plan').textContent, 'FREE');
  assert.equal(el('branch-mode').value, 'current');
  assert.equal(el('trace-upstream').checked, false);
});

test('open build has no paywall, badges or license requirement for any popup control', async t => {
  const { el, window, storage } = await popup(t, chat);
  assert.equal(el('beta').hidden, false);
  assert.equal(el('formats').childElementCount, 4);
  for (const id of ['plan','upgrade','license']) assert.ok(el(id).hidden);
  assert.equal(window.document.querySelectorAll('[data-feature]:not([hidden])').length, 0);
  for (const id of ['pdf','zip','notes','html','md']) {
    el(id).click();
    assert.equal(el(id).getAttribute('aria-pressed'), 'true');
  }
  el('trace-upstream').click();
  assert.equal(el('trace-upstream').checked, true);
  el('range').click();
  await tick();
  assert.equal(el('bounds').hidden, false);
  el('batch').click();
  await tick();
  assert.ok(el('batchSheet').open);
  assert.equal(el('sheet').open, false);
  assert.equal(storage.state.license, undefined);
});

test('filtered Markdown roundtrips with a partial index for legacy inspection', () => {
  const source = { ...exporter.identify(chat), source: 'api', exportedAt: new Date().toISOString(),
    title: '测试', warnings: [], messages: [
      { id: 'q', role: 'user', content: '问' }, { id: 'a', role: 'assistant', content: '答' },
    ] };
  const selected = exporter.selectMessages(source, { assistant: true });
  const result = readExport(exporter.toMarkdown(selected, { indexed: true }), source.id);
  assert.equal(result.partial, true);
  assert.deepEqual(result.rows.map(m => m.text), ['答']);
  assert.equal(readExport(exporter.toMarkdown(source, { indexed: true })).partial, false);
});

test('no implicit Pro for well-formed keys or disabled test mode', async t => {
  restrictedBuild(t);
  const { local } = mockStorage();
  await assert.rejects(activate('TPRO-TEST-2026-DEMO', local), /未配置/);
  assert.equal(isPro({ license: { plan: 'pro', mode: 'test' } }), false);
});

test('Gemini preview, preferences, warning feedback and theme persistence', async t => {
  const { el, storage, window, conv } = await popup(t, gem);
  assert.equal(el('platform').textContent, 'Gemini');
  assert.match(el('engine').textContent, /滚顶/);
  el('theme').click();
  assert.equal(storage.state.theme, 'dark');
  assert.equal(window.document.documentElement.dataset.theme, 'dark');
  el('settings').click();
  el('dock').click();
  assert.equal(storage.state.dockEnabled, false);
  el('back').click();
  el('html').click();
  assert.equal(storage.state.format, 'html');
  conv.warnings.push('历史未完全加载');
  el('copy').click();
  await tick();
  assert.match(el('status').textContent, /历史未完全加载/);
  assert.doesNotMatch(el('status').textContent, /通过/);
  const reopened = await popup(t, gem, storage);
  assert.equal(reopened.window.document.documentElement.dataset.theme, 'dark');
  assert.equal(reopened.el('html').getAttribute('aria-pressed'), 'true');
  assert.equal(reopened.el('dock').checked, false);
});

test('unsupported URL hides all conversation controls', async t => {
  const { el } = await popup(t, 'https://example.org/');
  assert.equal(el('conversation').hidden, true);
  assert.equal(el('unsupported').hidden, false);
  assert.deepEqual([...el('unsupported').querySelectorAll('a')].map(a => a.href),
    ['https://chatgpt.com/', 'https://gemini.google.com/']);
});

test('dock avoids Trusted Types sinks and print permits long articles across pages', () => {
  assert.doesNotMatch(read('content/floating-dock.js'), /innerHTML|outerHTML|insertAdjacentHTML/);
  const print = read('popup-html.js').split('@media print')[1];
  assert.match(print, /article \{ padding: 3mm 0; break-inside: auto/);
  assert.match(print, /article > h2, summary, .code-block small \{ break-after: avoid/);
  assert.match(print, /tr, blockquote \{ break-inside: avoid/);
  assert.match(print, /\.code-block \{ break-inside: auto/);
});

test('closed dock tracks SPA navigation, user preference and Free PDF gate', async t => {
  restrictedBuild(t);
  const { window } = new JSDOM('<main></main>', { url: chat, runScripts: 'outside-only' });
  t.after(() => window.close());
  const attach = window.Element.prototype.attachShadow;
  let host, root, poll;
  window.Element.prototype.attachShadow = function(options) {
    host = this;
    assert.equal(options.mode, 'closed');
    root = attach.call(this, options);
    return root;
  };
  window.setInterval = fn => { poll = fn; };
  const storage = mockStorage();
  window.chrome = { storage, runtime: { id: 'mock', onMessage: { addListener() {} } } };
  window.exporter = exporter;
  await window.eval(read('content/floating-dock.js').replace("import(chrome.runtime.getURL('export.js'))", 'window.exporter'));
  assert.equal(host.shadowRoot, null);
  for (const key of ['md','html','pdf','zip','copy','notion','hide']) assert.ok(root.getElementById(key));
  assert.ok(host.isConnected);
  root.getElementById('toggle').click();
  root.getElementById('pdf').click();
  await tick();
  assert.match(root.querySelector('output').textContent, /升级 Pro/);
  await storage.local.set({ license: { plan: 'pro', mode: 'remote' } });
  let sent;
  window.chrome.runtime.sendMessage = async job => { sent = job; return { running: true }; };
  root.getElementById('notion').click();
  await tick();
  assert.equal(sent.type, 'threadpick-dock-export');
  assert.equal(sent.target.url, chat);
  assert.equal(sent.format, 'copy');
  assert.equal(sent.options.preset, 'notion');
  assert.equal(root.querySelector('aside').hidden, true);
  window.history.pushState({}, '', '/');
  poll();
  assert.equal(host.isConnected, false);
  window.history.pushState({}, '', '/c/next');
  window.dispatchEvent(new window.PopStateEvent('popstate'));
  assert.ok(host.isConnected);
  root.getElementById('hide').click();
  assert.equal(storage.state.dockEnabled, false);
  assert.equal(host.isConnected, false);
  await storage.local.set({ dockEnabled: true });
  assert.ok(host.isConnected);
});

test('Markdown presets survive reopening, copy uses selected preset, and theme can follow the system again', async t => {
  const { el, storage, copied } = await popup(t, chat);
  el('obsidian').click();
  assert.equal(el('obsidian').getAttribute('aria-pressed'), 'true');
  assert.equal(storage.state.preset, 'obsidian');
  el('copy').click();
  await tick();
  assert.match(copied(), /^---\ntitle: /);
  el('html').click();
  assert.equal(el('standard').parentElement.hidden, true);
  el('md').click();
  assert.equal(el('obsidian').getAttribute('aria-pressed'), 'true');
  el('notion').click();
  el('theme').click();
  assert.equal(el('system-theme').checked, false);
  el('system-theme').click();
  assert.equal(storage.state.theme, null);
  const next = await popup(t, chat, storage);
  assert.equal(next.el('notion').getAttribute('aria-pressed'), 'true');
  assert.equal(next.el('system-theme').checked, true);
  next.el('copy').click();
  await tick();
  assert.doesNotMatch(next.copied(), /conversation_id|<!-- ThreadPick/);
});
