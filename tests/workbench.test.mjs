import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { identify, selectMessages, toMarkdown } from '../extension/export.js';

const source = name => readFileSync('extension/' + name, 'utf8');

test('compact selection button, recovery example and initial Relay placeholder', () => {
  const popup = new JSDOM(source('popup.html')).window.document;
  const inspect = new JSDOM(source('inspect.html')).window.document;
  assert.equal(popup.querySelector('#pick').textContent.trim(), '勾选导出');
  assert.equal(inspect.querySelector('#target').placeholder, 'https://chatgpt.com/c/... 或会话 ID');
  assert.match(inspect.querySelector('#relay[hidden] + .relay-empty').textContent, /交接稿/);
});

test('workbench keeps all inspection contracts, deep links, theme, panels and file events', async t => {
  const { window } = new JSDOM(source('inspect.html'), {
    url: 'https://example.org/inspect.html#recover=synthetic', runScripts: 'outside-only',
  });
  t.after(() => window.close());
  const { document } = window;
  const ids = `live live-plan live-focus live-page live-save live-state trace-list trace-clear trace-jobs
    input view-page result resume relay draft copy save notice recover target archive backup-status preview backup-save
    bundle bundle-ids bundle-source bundle-assets bundle-start bundle-save bundle-result branches focus branch-files
    branch-result branch-save trace-rounds trace-file trace-check trace-result trace-inventory trace-gap
    trace-supplement trace-expected trace-match trace-match-result`.split(/\s+/);
  for (const id of ids) assert.equal(document.querySelectorAll('#' + id).length, 1, id);
  let theme = 'dark';
  window.matchMedia = () => ({ matches: false, addEventListener() {} });
  window.chrome = { storage: { local: { get: async () => ({ theme }), set: prefs => { theme = prefs.theme; } },
    onChanged: { addListener() {} } } };
  window.eval(source('workbench.js').replace('export function', 'function') + '\nmountWorkbench()');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(document.documentElement.dataset.theme, 'dark');
  document.querySelector('#theme').click();
  assert.equal(document.documentElement.dataset.theme, 'light');
  assert.equal(theme, 'light');
  const visible = attr => [...document.querySelectorAll('[data-' + attr + ']:not([hidden])')].map(n => n.id);
  assert.deepEqual(visible('panel'), ['backup']);
  assert.deepEqual(visible('view'), ['recover']);
  for (const page of ['live','handoff','verify','backup']) {
    document.querySelector('[data-page=' + page + ']').click();
    assert.deepEqual(visible('panel'), [page]);
  }
  for (const tab of ['bundle','branches','recover']) {
    document.querySelector('[data-tab=' + tab + ']').click();
    assert.deepEqual(visible('view'), [tab]);
  }
  const inputs = document.querySelectorAll('input[type=file]');
  assert.equal(inputs.length, 8);
  for (const input of inputs) {
    const events = [];
    for (const type of ['input','change']) input.addEventListener(type, () => events.push(type));
    Object.defineProperty(input, 'files', { writable: true, value: [] });
    const files = [new window.File(['{}'], 'sample.json')];
    if (input.multiple) files.push(new window.File(['{}'], 'second.json'));
    const drop = new window.Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', { value: { files, types: ['Files'] } });
    input.closest('.drop').dispatchEvent(drop);
    assert.ok(drop.defaultPrevented);
    assert.equal(input.files, files);
    assert.deepEqual(events, ['input','change']);
  }
});

for (const path of ['https://chatgpt.com/c/synthetic', 'https://gemini.google.com/app/synthetic']) {
  const target = identify(path);
  test(target.platform + ' page selection, Shift, copy, dynamic nodes, Esc and SPA cleanup', async t => {
    const markup = ['user','assistant','user','assistant'].map((role, i) => {
      const tag = role === 'user' ? 'user-query' : 'model-response';
      return target.api ? '<article data-turn="' + role + '"><div data-message-author-role="' + role +
        '">synthetic' + i + '</div></article>' : '<' + tag + '>synthetic' + i + '</' + tag + '>';
    }).join('');
    const { window } = new JSDOM('<main>' + markup + '</main>', { url: path,
      runScripts: 'outside-only', pretendToBeVisual: true });
    t.after(() => window.close());
    const { document } = window;
    let scrolls = 0;
    Object.defineProperty(document.documentElement, 'scrollTop', { get: () => 820, set: () => scrolls++ });
    window.Element.prototype.scrollIntoView = window.scrollTo = () => scrolls++;
    const attach = window.Element.prototype.attachShadow;
    let root, copied;
    window.Element.prototype.attachShadow = function(opts) {
      assert.equal(opts.mode, 'closed');
      return root = attach.call(this, opts);
    };
    window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
    window.chrome = { runtime: { id: 'test' }, storage: { local: { get: async () => ({}) } } };
    window.identify = identify;
    window.writeClipboard = async payload => { copied = payload.md; };
    window.runExport = async ({ options }, signal, progress, snapshot) => ({
      payload: { md: toMarkdown(selectMessages(snapshot, options)) }, notes: [],
    });
    window.eval(source('adapters/dom.js'));
    window.eval(source('content/selection.js').replace(/^import .*$/gm, '').replace('export function', 'function') +
      '\nwindow.openPicker = openSelection');
    const host = () => document.querySelector('[data-threadpick-selection]');
    const el = id => root.getElementById(id);
    const boxes = () => [...root.querySelectorAll('.box')];
    const selected = () => boxes().flatMap((box, i) => box.checked ? [i] : []);
    assert.equal(window.openPicker(path), true);
    assert.equal(host().shadowRoot, null);
    assert.equal(boxes().length, 4);
    assert.ok(el('export').disabled);
    for (const [action, indices] of [['all',[0,1,2,3]],['assistant',[1,3]],['invert',[0,2]],['clear',[]]]) {
      el(action).click();
      assert.deepEqual(selected(), indices);
      assert.equal(root.querySelector('strong').textContent, '已选 ' + indices.length + ' / 4 条');
    }
    boxes()[1].click();
    boxes()[3].dispatchEvent(new window.MouseEvent('click', { shiftKey: true, bubbles: true }));
    assert.deepEqual(selected(), [1,2,3]);
    el('copy').click();
    await new Promise(resolve => setImmediate(resolve));
    assert.match(copied, /002 · 助手[\s\S]*synthetic3/);
    assert.doesNotMatch(copied, /synthetic0/);
    el('export').click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(scrolls, 0);
    document.querySelector('main').prepend(document.querySelector('main').firstElementChild.cloneNode(true));
    await new Promise(resolve => window.setTimeout(resolve, 180));
    assert.deepEqual(selected(), [2,3,4]);
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
    assert.equal(host(), null);
    assert.equal(document.querySelector('[style]'), null);
    window.openPicker(path);
    assert.deepEqual(selected(), []);
    el('all').click();
    window.history.pushState({}, '', path + '-next');
    window.dispatchEvent(new window.PopStateEvent('popstate'));
    assert.equal(host(), null);
    window.openPicker(path + '-next');
    assert.deepEqual(selected(), []);
    el('exit').click();
    assert.equal(host(), null);
  });
}
