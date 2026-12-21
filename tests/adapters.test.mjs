import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { identify, toMarkdown, filename, validate } from '../extension/adapters/schema.js';
import { toHTML, safeSource } from '../extension/popup-html.js';
import { readExport } from '../extension/reader.js';

const source = name => readFileSync('extension/' + name, 'utf8');
const chat = 'https://chatgpt.com/g/g-demo/c/demo';
const gem = 'https://gemini.google.com/u/0/app/test';
const exportedAt = '2026-12-21T01:30:00.000Z';

function fixture(url, body = '') {
  const { window } = new JSDOM('<title>测试 / 会话</title><main>' + body + '</main>',
    { url, runScripts: 'outside-only' });
  const target = identify(url);
  // Use Node's unref'd timeout signal. jsdom otherwise keeps each mock request alive for 30s.
  window.AbortSignal = AbortSignal;
  const load = name => window.eval(source(name));
  load('adapters/dom.js');
  if (target.platform === 'chatgpt') {
    load('adapters/tree.js');
    load('adapters/upstream.js');
  }
  load('adapters/' + target.platform + '.js');
  const progress = [];
  const adapter = target.platform === 'gemini' ? window.threadPickGemini : window.threadPickChatGPT;
  const run = async (options = {}) => {
    const data = await adapter(target, text => progress.push(text), undefined, options);
    if (options.inspectOnly) return structuredClone(data);
    const { id, platform, url } = target;
    return validate(structuredClone({ ...data, id, platform, url, exportedAt }));
  };
  return { window, run, progress };
}

test('conversation routes are origin-bound, scoped and canonicalized', () => {
  for (const url of [chat, 'https://chat.openai.com/c/demo', 'https://chatgpt.com/c/demo']) {
    assert.deepEqual(identify(url + '/?token=omit#test'), { platform: 'chatgpt', id: 'demo', url, api: true });
    assert.equal(safeSource(url), url);
  }
  assert.equal(identify('https://chatgpt.com/share/abc').api, false);
  for (const path of ['app/abc', 'gem/g-1/abc', 'share/abc', 'u/3/share/abc', 'u/1/gem/g-1/abc']) {
    const url = 'https://gemini.google.com/' + path;
    assert.deepEqual(identify(url), { platform: 'gemini', id: 'abc', url, api: false });
    assert.equal(safeSource(url), url);
  }
  for (const url of ['https://chatgpt.com/', 'https://gemini.google.com/app', 'https://chatgpt.com/x/c/test',
    'https://gemini.google.com/gem/g-id', 'https://x@chatgpt.com/c/demo', 'http://chatgpt.com/c/demo',
    'https://chatgpt.com.example.org/c/demo', 'https://chatgpt.com:444/c/test']) assert.equal(identify(url), null);
  assert.equal(safeSource('https://gemini.google.com.evil.test/app/a'), '');
});

function conversation() {
  const mapping = { root: { parent: null } };
  let parent = 'root';
  const add = (id, role, content, metadata, recipient) => {
    mapping[id] = { id, parent, message: { id, author: { role }, content, metadata, recipient } };
    parent = id;
  };
  add('system', 'system', { parts: ['private'] });
  add('hidden', 'user', { parts: ['private'] }, { is_visually_hidden_from_conversation: true });
  add('tool', 'assistant', { parts: ['private'] }, {}, 'python');
  for (let i = 1; i <= 220; i++) {
    add('u' + i, 'user', { parts: ['问题 ' + i] }, i === 1 ? { attachments: [{ name: '笔记.pdf' }] } : {});
    if (i === 3) {
      add('thought', 'assistant', { content_type: 'thoughts', thoughts: [{ content: '中间思路' }] });
      add('recap', 'assistant', { content_type: 'reasoning_recap', content: '思考摘要' });
    }
    const parts = [{ text: '回答 ' + i }];
    if (i === 4) parts.push({ content_type: 'code', text: 'x = 1\n\n\nprint(x)', language: 'python' },
      '| a | b |\n| --- | --- |\n| 1 | 2 |', '$x^2$', { content_type: 'image_asset_pointer', asset_pointer: 'secret' },
      { type: 'citation', title: '论文' });
    add('a' + i, 'assistant', { parts });
    mapping['branch' + i] = { parent: 'u' + i, message: { author: { role: 'assistant' }, content: { parts: ['废分支'] } } };
  }
  return { id: 'demo', title: '主线 <script> / ? 🚀', mapping, current_node: parent };
}

const json = (status, data) => ({ status, json: async () => data });

test('ChatGPT API exports precisely 220 turns on the selected path and preserves rich content', async () => {
  const { window, run } = fixture(chat);
  const calls = [];
  window.fetch = async (url, options) => {
    calls.push([url, options]);
    return json(200, calls.length === 1 ? { accessToken: 'fixture-token' } : conversation());
  };
  const conv = await run();
  assert.deepEqual(calls.map(([url]) => url), ['https://chatgpt.com/api/auth/session', 'https://chatgpt.com/backend-api/conversation/demo']);
  assert.ok(calls.every(([, o]) => o.credentials === 'same-origin' && o.mode === 'same-origin' &&
    o.redirect === 'error' && o.cache === 'no-store' && o.referrerPolicy === 'no-referrer'));
  assert.equal(calls[0][1].headers.Authorization, undefined);
  assert.equal(calls[1][1].headers.Authorization, 'Bearer fixture-token');
  assert.equal(conv.source, 'api');
  assert.equal(conv.messages.length, 440);
  for (let i = 1; i <= 220; i++) {
    const [q, a] = conv.messages.slice(2 * i - 2, 2 * i);
    assert.deepEqual([q.id, q.role, q.content, a.id, a.role, a.content.split('\n')[0]],
      ['u' + i, 'user', '问题 ' + i, 'a' + i, 'assistant', '回答 ' + i]);
  }
  assert.deepEqual(conv.messages[0].attachments, ['笔记.pdf']);
  assert.equal(conv.messages[5].thinking, '中间思路\n\n思考摘要');
  const md = toMarkdown(conv);
  assert.doesNotMatch(md, /中间思路|思考摘要|废分支|private|secret|fixture-token/);
  for (const s of ['笔记.pdf', '```python\nx = 1\n\n\nprint(x)\n```', '| 1 | 2 |', '$x^2$',
    '媒体引用', '引用 · 论文', '共 440 条', '来源 api', exportedAt, chat]) assert.ok(md.includes(s), s);
  assert.match(toMarkdown(conv, { includeThinking: true }), /中间思路/);
  const file = toMarkdown(conv, { indexed: true });
  assert.equal(readExport(file, 'demo').rows.at(-1).text, '回答 220');
  assert.doesNotMatch(filename(conv, 'md'), /[<>:"/\\|?*]/);
  assert.throws(() => validate({ ...conv, source: 'unknown' }));
  assert.throws(() => validate({ ...conv, messages: [{ role: 'tool' }] }));
  const html = new JSDOM(toHTML(conv)).window.document;
  assert.equal(html.querySelectorAll('article').length, 440);
  assert.equal(html.querySelector('script,details'), null);
  assert.equal(html.querySelector('code').textContent, 'x = 1\n\n\nprint(x)');
  assert.match(toHTML(conv, { includeThinking: true }), /思考摘要/);
});

const rich = '<h3>要点</h3><ul><li><strong>加粗</strong> <a href="https://example.org/">链接</a></li></ul>' +
  '<code-block><div class="code-block-decoration"><span>js</span><button>复制代码</button></div>' +
  '<pre><code>const n = 1;\n\n\nalert(n)</code></pre></code-block>' +
  '<table><tr><th>列</th></tr><tr><td>a|b</td></tr></table>' +
  '<span class="katex"><math><annotation encoding="application/x-tex">\\pi</annotation></math>噪声</span>' +
  '<span data-math="x^2">噪声</span><button>复制代码</button>';
const checkRich = text => {
  for (const part of ['### 要点', '- **加粗** [链接](https://example.org/)', '```js\nconst n = 1;\n\n\nalert(n)\n```',
    '| 列 |\n| --- |\n| a\\|b |', '$\\pi$', '$x^2$']) assert.ok(text.includes(part), part + ' in ' + text);
  assert.doesNotMatch(text, /复制代码|噪声/);
};
const visible = '<div data-turn="user"><div data-message-author-role="user">问题</div></div>' +
  '<div data-message-author-role="assistant">' + rich + '</div>';

test('ChatGPT session 401, missing token, backend 500 or share use explicit DOM fallback', async () => {
  for (const [path, session, count] of [['c', json(401), 1], ['c', json(200, {}), 1],
    ['c', json(200, { accessToken: 'fixture' }), 2], ['share', null, 0]]) {
    const { window, run } = fixture('https://chat.openai.com/' + path + '/demo', visible);
    let requests = 0;
    window.fetch = async () => ++requests === 1 ? session : json(500);
    const conv = await run();
    assert.equal(requests, count);
    assert.equal(conv.source, 'dom');
    assert.equal(readExport(toMarkdown(conv, { indexed: true })).partial, true);
    assert.equal(conv.messages.length, 2);
    assert.match(conv.warnings[0], /本次通过页面 DOM 降级导出，超长会话建议核对首尾/);
    checkRich(conv.messages[1].content);
  }
});

test('a corrupt mainline or wrong ID cannot appear as a successful export', async () => {
  const { window, run } = fixture(chat, visible);
  const doc = conversation();
  window.fetch = async url => json(200, url.endsWith('session') ? { accessToken: 'fixture' } : doc);
  doc.mapping.a220.parent = 'a220';
  await assert.rejects(run, /循环/);
  doc.mapping.a220.parent = 'absent';
  await assert.rejects(run, /缺少/);
  delete doc.mapping.a220.parent;
  await assert.rejects(run, /缺少/);
  doc.mapping.a220.parent = 'u220';
  doc.mapping.a220.message.id = 'a219';
  await assert.rejects(run, /重复/);
  delete doc.id;
  await assert.rejects(run, /不匹配/);
  doc.id = 'wrong';
  await assert.rejects(run, /不匹配/);
});

test('ChatGPT navigation during auth cancels before sending the bearer header', async () => {
  const { window, run } = fixture(chat, visible);
  const calls = [];
  window.fetch = async (url, options) => {
    calls.push(options.headers);
    window.history.pushState(null, '', '/c/other');
    return json(200, { accessToken: 'fake-session' });
  };
  await assert.rejects(run, /切换/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].Authorization, undefined);
});

test('ChatGPT keeps analysis and tool-directed text private even when thinking is selected', async () => {
  const { window, run } = fixture(chat);
  const doc = conversation();
  doc.mapping.thought.message.recipient = 'python';
  doc.mapping.recap.message.channel = 'analysis';
  doc.mapping.a220.message.status = 'in_progress';
  window.fetch = async url => json(200, url.endsWith('session') ? { accessToken: 'fixture' } : doc);
  const conv = await run();
  assert.doesNotMatch(toMarkdown(conv, { includeThinking: true }), /中间思路|思考摘要|private/);
  assert.match(filename(conv, 'md'), /待核对/);
  assert.equal(readExport(toMarkdown(conv, { indexed: true })).partial, true);
});

test('DOM excludes hidden branches, signed URLs, fragments and toolbar noise', async () => {
  const { run } = fixture('https://chatgpt.com/share/demo',
    '<section style="display:none"><div data-turn="assistant">secret</div></section>' +
    '<div data-turn="assistant">visible<span style="visibility:hidden">secret</span>' +
    '<a href="https://example.org/a?%74oken=secret">文件</a>' +
    '<a href="https://example.org/a#access_token=secret">https://example.org/a#access_token=secret</a>' +
    '<a href="https://files.oaiusercontent.com/secret">照片</a>' +
    '<div class="thinking-content">思考示例</div><button>secret</button></div>');
  const conv = await run();
  assert.equal(conv.messages.length, 1);
  assert.equal(conv.messages[0].thinking, '思考示例');
  assert.doesNotMatch(toMarkdown(conv), /secret|思考示例/);
  assert.doesNotMatch(toHTML(conv), /secret|思考示例/);
});

test('Gemini prepends 40 turns at a time, from 20 to all 200, then restores the container', async () => {
  const { window, run, progress } = fixture(gem, '<div id="history"></div>');
  const history = window.document.querySelector('#history');
  let first = 201, top = 734, loads = 0;
  function prepend(n) {
    let html = '';
    const from = Math.max(1, first - n);
    for (let i = from; i < first; i++) {
      html += `<user-query data-message-id="u${i}"><div class="query-text">问题 ${i}</div></user-query>
        <model-response data-message-id="a${i}"><message-content>回答 ${i}${i === 12 ? rich : ''}</message-content>
        ${i === 12 ? '<details><summary>Show thinking</summary><p>思路示例</p></details>' : ''}</model-response>`;
    }
    first = from;
    history.insertAdjacentHTML('afterbegin', html);
  }
  prepend(20);
  Object.defineProperties(history, {
    clientHeight: { value: 400 },
    scrollHeight: { get: () => history.children.length * 90 },
    scrollTop: {
      get: () => top,
      set(value) {
        top = value;
        if (value === 0 && first > 1) {
          loads++;
          queueMicrotask(() => prepend(40));
        }
      },
    },
  });
  window.setTimeout = cb => queueMicrotask(cb);
  const conv = await run();
  assert.equal(conv.source, 'dom');
  assert.equal(top, 734);
  assert.equal(loads, 5);
  assert.equal(progress.length, 8);
  assert.equal(conv.messages.length, 400);
  assert.deepEqual(conv.warnings, []);
  for (let i = 1; i <= 200; i++) {
    const [q, a] = conv.messages.slice(2 * i - 2, 2 * i);
    assert.deepEqual([q.id, q.role, q.content, a.id, a.role, a.content.split('\n')[0]],
      ['u' + i, 'user', '问题 ' + i, 'a' + i, 'assistant', '回答 ' + i]);
  }
  checkRich(conv.messages[23].content);
  assert.equal(conv.messages[23].thinking, '思路示例');
  assert.doesNotMatch(toMarkdown(conv), /Show thinking|思路示例/);
  assert.match(toMarkdown(conv, { includeThinking: true }), /思路示例/);
  assert.equal(new JSDOM(toHTML(conv)).window.document.querySelector('a').href, gem);
});

test('Gemini retains overlapping virtual windows even when node count and height never change', async () => {
  const { window, run, progress } = fixture(gem, '<div id="history"></div>');
  const list = window.document.querySelector('#history');
  let first = 181, top = 777;
  function render() {
    list.innerHTML = Array.from({ length: 20 }, (_, i) =>
      '<user-query data-message-id="u' + (first + i) + '">继续</user-query>' +
      '<model-response data-message-id="a' + (first + i) + '">回答 ' + (first + i) + '</model-response>').join('');
  }
  render();
  Object.defineProperties(list, {
    clientHeight: { value: 320 }, scrollHeight: { value: 3000 },
    scrollTop: { get: () => top, set(value) {
      top = value;
      if (value === 0 && first > 1) { first -= 15; render(); }
    } },
  });
  window.setTimeout = cb => queueMicrotask(cb);
  const conv = await run();
  assert.equal(progress.length, 15);
  assert.equal(top, 777);
  assert.deepEqual(conv.messages.map(m => m.id),
    Array.from({ length: 200 }, (_, i) => ['u' + (i + 1), 'a' + (i + 1)]).flat());
  assert.equal(conv.messages.at(-1).content, '回答 200');
  assert.equal(conv.partial, false);
});

test('Gemini refuses to splice disjoint virtual windows and restores scroll on failure', async () => {
  const { window, run } = fixture(gem, '<user-query>last</user-query><model-response>A</model-response>');
  const root = window.document.documentElement;
  root.scrollTop = 37;
  window.setTimeout = cb => {
    window.document.querySelector('main').innerHTML = '<user-query>first</user-query><model-response>B</model-response>';
    cb();
  };
  await assert.rejects(run, /重叠/);
  assert.equal(root.scrollTop, 37);
});

test('Gemini respects loading, the round cap and navigation during reads', async () => {
  const { window, run, progress } = fixture(gem, '<section><div data-message-id="a" data-role="user">Q</div>' +
    '<message-content>A</message-content><span role="progressbar"></span></section>');
  const root = window.document.documentElement;
  root.scrollTop = 27;
  window.setTimeout = cb => queueMicrotask(cb);
  const conv = await run();
  assert.equal(progress.length, 40);
  assert.equal(conv.messages.length, 2);
  assert.match(conv.warnings[0], /40 次/);
  assert.equal(readExport(toMarkdown(conv, { indexed: true })).partial, true);
  assert.equal(root.scrollTop, 27);
  window.setTimeout = cb => {
    window.history.replaceState(null, '', '/app/other');
    root.scrollTop = 51;
    cb();
  };
  await assert.rejects(run, /切换/);
  assert.equal(root.scrollTop, 51, 'do not reposition the new conversation');
});

test('popup copy retries with a fresh click, honors thinking and rejects a changed route', async t => {
  const page = new JSDOM('<title>Test</title>', { url: chat, runScripts: 'outside-only' }).window;
  const popup = new JSDOM(source('popup.html')).window;
  const el = id => popup.document.getElementById(id);
  let requests = 0, attempts = 0, copied = '', listen;
  page.AbortSignal = AbortSignal;
  page.fetch = async url => {
    requests++;
    return json(200, url.endsWith('session') ? { accessToken: 'fixture-token' } : conversation());
  };
  page.chrome = { runtime: { sendMessage: async msg => {
    let ack;
    listen(msg, { id: 'local', tab: { id: 17 }, documentId: 'fixture', frameId: 0 }, value => { ack = value; });
    return ack;
  } } };
  const chrome = {
    storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {} } },
    tabs: { sendMessage: async () => null, query: async () => [{ id: 17, url: page.location.href, title: 'Test' }] },
    runtime: { id: 'local', onMessage: {
      addListener: f => { listen = f; },
      removeListener: f => { assert.equal(listen, f); listen = null; },
    } },
    scripting: {
      executeScript: async ({ target, files, func, args, world }) => {
        assert.equal(world, 'ISOLATED');
        assert.equal(target.tabId, 17);
        if (files) {
          for (const file of files) page.eval(source(file));
          return [{ documentId: 'fixture' }];
        }
        assert.deepEqual(target.documentIds, ['fixture']);
        const result = await page.eval('(' + func.toString() + ')')(...args);
        assert.doesNotMatch(JSON.stringify(result), /fixture-token/);
        if (!args[1]) assert.doesNotMatch(JSON.stringify(result), /中间思路/);
        return [{ result: structuredClone(result) }];
      },
    },
  };
  const clipboard = { writeText: async text => {
    if (!attempts++) throw Error('activation expired');
    copied = text;
  } };
  for (const [key, value] of Object.entries({ chrome, document: popup.document, navigator: { clipboard } })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }
  await import('../extension/popup.js');
  async function copy() {
    el('copy').click();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(el('platform').textContent, 'ChatGPT');
  assert.equal(el('thinking').checked, false);
  await copy();
  assert.match(el('status').textContent, /再次点击/);
  await copy();
  assert.equal(requests, 2);
  assert.doesNotMatch(copied, /中间思路|<!-- ThreadPick/);
  assert.equal(el('count').textContent, '440 条消息');
  assert.match(el('stats').textContent, /用户 220 条 · 助手 220 条/);
  assert.match(el('status').textContent, /440 .*440 条 · 来源：API/);
  el('thinking').click();
  await copy();
  assert.match(copied, /中间思路/);
  attempts = 0;
  await copy();
  assert.match(el('status').textContent, /再次点击/);
  page.history.replaceState(null, '', '/c/changed');
  await copy();
  assert.match(el('status').textContent, /切换/);
  assert.equal(attempts, 1, 'must not retry stale clipboard text');
  assert.equal(requests, 6);
  assert.equal(el('copy').disabled, false);
  assert.equal(listen, null);
  page.history.replaceState(null, '', chat);
  let responses = 0;
  const acknowledge = page.chrome.runtime.sendMessage;
  page.chrome.runtime.sendMessage = async msg => ++responses === 1 ? acknowledge(msg) : undefined;
  await copy();
  assert.equal(requests, 7, 'no bearer request after popup closes during auth');
  assert.match(el('status').textContent, /已关闭/);
  assert.equal(listen, null);
  page.chrome.runtime.sendMessage = acknowledge;
  page.fetch = async url => {
    requests++;
    if (url.endsWith('session')) return json(200, { accessToken: 'fixture-token' });
    const doc = forked();
    doc.id = 'demo';
    delete doc.parent_conversation_id;
    doc.mapping.reply.message.content.parts.push({ type: 'thoughts', text: '中间思路' });
    return json(200, doc);
  };
  el('thinking').click();
  el('inspect').click();
  await new Promise(resolve => setImmediate(resolve));
  const mode = el('branch-mode');
  assert.equal(mode.length, 5);
  attempts = 0;
  await copy();
  mode.value = 'all';
  mode.dispatchEvent(new popup.Event('change'));
  await copy();
  assert.match(copied, /分支目录/);
  assert.doesNotMatch(copied, /中间思路/);
  attempts = 0;
  await copy();
  const before = requests;
  el('trace-upstream').click();
  await copy();
  assert.equal(requests, before + 2, 'trace change invalidates cached Markdown');
});

function chain(id, parentId, rows) {
  const mapping = { root: { parent: null } };
  let parent = 'root';
  for (const [key, content, role = 'user'] of rows) {
    mapping[key] = { id: key, parent, message: { id: key, author: { role }, content: { parts: [content] } } };
    parent = key;
  }
  return { id, parent_conversation_id: parentId, title: id, mapping, current_node: parent };
}

function forked() {
  const doc = chain('C', 'B', [['u', '共同前文'], ['a', '回复', 'assistant'], ['q', '初稿'], ['r', '原回答', 'assistant']]);
  const edit = chain('C', 'B', [['edit', '改用 Python'], ['reply', '新版回答', 'assistant']]);
  doc.mapping.edit = { ...edit.mapping.edit, parent: 'a' };
  doc.mapping.reply = edit.mapping.reply;
  doc.mapping.again = { parent: 'q', message: { author: { role: 'assistant' }, content: { parts: ['重新生成'] } } };
  doc.mapping.tool = { parent: 'r', message: { author: { role: 'tool' }, content: { parts: ['内部数据'] } } };
  doc.mapping.hidden = { parent: 'a', message: { author: { role: 'assistant' }, metadata: { is_hidden: true } } };
  doc.current_node = 'tool';
  return doc;
}

function mockChain(docs, body) {
  const f = fixture('https://chatgpt.com/c/C', body), calls = [], bad = [];
  f.window.fetch = async (url, options) => {
    if (options.mode !== 'same-origin' || options.credentials !== 'same-origin' ||
        options.redirect !== 'error' || options.cache !== 'no-store' || options.referrerPolicy !== 'no-referrer') bad.push(url);
    if (url === 'https://chatgpt.com/api/auth/session') {
      calls.push('session');
      if (options.headers.Authorization) bad.push(url);
      return json(200, { accessToken: 'fixture-only' });
    }
    const id = url.split('/').at(-1);
    if (url !== 'https://chatgpt.com/backend-api/conversation/' + id ||
        options.headers.Authorization !== 'Bearer fixture-only') bad.push(url);
    calls.push(id);
    const value = docs[id];
    if (!value) throw Error('network');
    return typeof value === 'number' ? json(value) : json(200, value);
  };
  return { ...f, calls, bad };
}

test('all effective leaves, current hidden tail, stable forks, inspection and strict selection', async () => {
  const doc = forked();
  const { threadPickBranches, threadPickMainline } = await import('../extension/recovery.js');
  assert.equal(globalThis.threadPickBranches, threadPickBranches);
  assert.equal(threadPickMainline(doc, 'C').at(-1).key, 'tool');
  const tree = threadPickBranches(doc, 'C');
  assert.equal(tree.currentLeafId, 'r');
  assert.deepEqual(tree.branches.map(b => [b.leafId, b.index, b.isCurrent, b.forkIndex]),
    [['r', 1, true, 0], ['reply', 2, false, 3], ['again', 3, false, 4]]);
  assert.deepEqual(tree.branches[1].path.map(n => n.key), ['u', 'a', 'edit', 'reply']);
  const { run, calls } = mockChain({ C: doc });
  const info = await run({ inspectOnly: true, traceUpstream: true });
  assert.deepEqual(calls, ['session', 'C']);
  assert.equal(info.hasUpstreamHint, true);
  assert.equal(info.branches.length, 3);
  assert.equal(info.branches[1].messageCount, 4);
  assert.match(info.branches[1].label, /第 3 条分叉「改用 Python」/);
  assert.doesNotMatch(JSON.stringify(info), /"messages"|"path"|内部数据|fixture-only/);
  const chosen = await run({ branchMode: 'selected', branchLeafId: 'reply' });
  assert.deepEqual(chosen.messages.map(m => m.content), ['共同前文', '回复', '改用 Python', '新版回答']);
  assert.match(toMarkdown(chosen), /所选分支.*分支 2/);
  assert.doesNotMatch(toHTML(chosen), /原回答|重新生成/);
  await assert.rejects(run({ branchMode: 'selected', branchLeafId: 'q' }), /已不存在/);
  const all = await run({ branchMode: 'all' });
  assert.deepEqual(all.warnings, []);
  assert.deepEqual(all.messages, all.branches[0].messages);
  const md = toMarkdown(all, { indexed: true }), html = new JSDOM(toHTML(all)).window.document;
  assert.match(md, /## 分支目录/);
  assert.match(md, /## 分支 01（当前）/);
  assert.match(md, /## 分支 02（第 3 条分叉）/);
  assert.equal(readExport(md).rows.length, 4);
  assert.match(filename(all, 'md'), /-全分支\.md$/);
  assert.equal(html.querySelectorAll('nav a').length, 3);
  assert.match(html.querySelector('nav').textContent, /分支目录/);
  for (const [i, reply] of ['原回答', '新版回答', '重新生成'].entries()) {
    assert.ok(md.includes(reply));
    const section = html.querySelector(html.querySelectorAll('nav a')[i].hash);
    assert.equal(section.querySelectorAll('article').length, 4);
    assert.equal(section.querySelector('article:last-child .message').textContent, reply);
  }
  for (const mutate of [c => c.branchLabel = 42, c => c.branches[1].index = 1,
    c => c.branches[1].messages[0].role = 'tool', c => c.branches[2].leafId = 'r']) {
    const copy = structuredClone(all);
    mutate(copy);
    assert.throws(() => validate(copy));
  }
});

test('invalid side branches fail the whole-tree check without breaking current-only export', async () => {
  for (const mutate of [d => d.mapping.reply.parent = 'reply', d => d.mapping.reply.parent = 'missing',
    d => d.mapping.edit.id = 'a', d => d.mapping.reply.message.id = 'r']) {
    const doc = forked();
    mutate(doc);
    const { run } = mockChain({ C: doc });
    assert.equal((await run()).messages.length, 4);
    await assert.rejects(run({ inspectOnly: true }), /循环|缺少|重复/);
    await assert.rejects(run({ branchMode: 'all' }), /循环|缺少|重复/);
  }
  await assert.rejects(mockChain({ C: { ...forked(), conversation_id: 'wrong' } }).run({ inspectOnly: true }), /不匹配/);
  for (const options of [{ inspectOnly: true }, { branchMode: 'all' }, { branchMode: 'selected' }, { traceUpstream: true }]) {
    await assert.rejects(mockChain({ C: 403 }, visible).run(options), /会话接口/);
  }
});

const trace = { traceUpstream: true };
const upstreamDocs = () => ({
  A: chain('A', null, [['early', '早期'], ['shared', '共享前文'], ['other', '无关后续']]),
  B: chain('B', 'A', [['shared', '共享前文'], ['b', 'B 新增'], ['old', '旧回答']]),
  C: chain('C', 'B', [['shared', '共享前文'], ['b', 'B 新增'], ['c', 'C 新增']]),
});

test('trace C → B → A uses one token, reconstructs inherited prefixes and excludes parent tails', async () => {
  const docs = upstreamDocs();
  delete docs.B.parent_conversation_id;
  docs.B.mapping.b.message.metadata = { branched_from_conversation_id: 'A' };
  const f = mockChain(docs);
  const conv = await f.run(trace);
  assert.deepEqual(f.calls, ['session', 'C', 'B', 'A']);
  assert.deepEqual(f.bad, []);
  assert.deepEqual(f.progress.slice(-2), ['正在追溯第 1 层上游会话…', '正在追溯第 2 层上游会话…']);
  assert.deepEqual(conv.messages.map(m => m.content), ['早期', '共享前文', 'B 新增', 'C 新增']);
  assert.deepEqual(conv.lineage.map(l => [l.id, l.messageCount]), [['A', 2], ['B', 2], ['C', 3]]);
  assert.equal(conv.partial, false);
  const md = toMarkdown(conv, { indexed: true });
  assert.equal(readExport(md).source, 'trace');
  assert.match(filename(conv, 'html'), /-含上游2层\.html$/);
  for (const text of [md, toHTML(conv)]) {
    assert.match(text, /上游追溯路径/);
    assert.match(text, /A（2 条） → B（2 条） → C（3 条）/);
    assert.doesNotMatch(text, /无关后续|旧回答|fixture-only/);
  }
  conv.lineage[0].url = 'https://chat.openai.com/c/A';
  assert.throws(() => validate(conv));
});

test('combined trace handles a non-current parent path, exact text overlap and independent sections', async () => {
  const B = chain('B', null, [['start', '起点'], ['u', '共同前文'], ['later', '其他分支']]);
  B.mapping.u.parent = 'start';
  B.mapping.later.parent = 'start';
  const conv = await mockChain({ B, C: forked() }).run({ ...trace, branchMode: 'all' });
  assert.match(filename(conv, 'md'), /-全分支-含上游1层\.md$/);
  for (const b of conv.branches) assert.deepEqual(b.messages.slice(0, 2).map(m => m.id), ['start','u']);
  assert.deepEqual(conv.branches.map(b => b.forkIndex), [0, 4, 5]);
  assert.doesNotMatch(toMarkdown(conv), /其他分支/);
  const docs = {
    C: chain('C', 'B', [['x', '相同'], ['y', '重复'], ['z', '新增']]),
    B: chain('B', 'A', [['a','历史'], ['b','相同'], ['c','重复']]),
    A: chain('A', null, [['p', '无锚点']]),
  };
  const result = await mockChain(docs).run(trace);
  assert.deepEqual(result.messages.map(m => m.content), ['无锚点', '历史', '相同', '重复', '新增']);
  assert.deepEqual(result.warnings, ['未能确认精确分叉点，已按层顺序保留']);
  assert.match(toMarkdown(result), /会话分段 · B/);
  assert.match(toHTML(result), /会话分段 · B/);
});

test('partial trace keeps successful layers on failure, loop and ten-parent cap', async () => {
  for (const status of [401, 403, 404, 0]) {
    const conv = await mockChain({ ...upstreamDocs(), A: status }).run(trace);
    assert.equal(conv.partial, true);
    assert.deepEqual(conv.lineage.map(l => l.id), ['B', 'C']);
    assert.deepEqual(conv.messages.map(m => m.id), ['shared', 'b', 'c']);
    assert.match(conv.warnings[0], new RegExp('第 2 层.*' + (status || '网络')));
  }
  const loop = upstreamDocs();
  loop.A.parent_conversation_id = 'B';
  const f = mockChain(loop);
  assert.match((await f.run(trace)).warnings[0], /循环/);
  assert.deepEqual(f.calls, ['session', 'C', 'B', 'A']);
  const levels = { C: chain('C','P1',[['x','shared']]) };
  for (let i=1; i<=11; i++) levels['P'+i] = chain('P'+i, 'P'+(i+1), [['x','shared']]);
  const deep = mockChain(levels), result = await deep.run(trace);
  assert.equal(result.lineage.length, 11);
  assert.deepEqual(result.warnings, ['上游分支超过 10 层上限，已截断']);
  assert.equal(deep.calls.at(-1), 'P10');
});

test('only strict IDs and explicit same-origin branch markers can initiate a parent request', async () => {
  for (const id of ['../B','//evil.test/c/B','B?secret', 'B'.repeat(151), 123, ['B']]) {
    const f = mockChain({ C: chain('C', id, [['c','分支自 /c/B']]) });
    assert.equal((await f.run(trace)).partial, true);
    assert.deepEqual(f.calls, ['session', 'C']);
  }
  for (const link of ['https://other.test/c/B', 'https://chatgpt.com.evil.test/c/B',
    'https://chat.openai.com/c/B', 'https://name@chatgpt.com/c/B', '//evil.test/c/B', '/c/../c/B']) {
    const f = mockChain({ C: chain('C', null, [['c','Branched from ' + link]]) },
      '<div>分支自 <a href="' + link + '">原会话</a></div>');
    await f.run(trace);
    assert.deepEqual(f.calls, ['session', 'C']);
  }
  for (const [text, body] of [['接续自 [B](/c/B)', ''], ['Continued from https://chatgpt.com/c/B', ''],
    ['子会话', '<div>Branched from <a href="/c/B">原会话</a></div>']]) {
    const f = mockChain({ C: chain('C', null, [['c',text]]), B: chain('B',null,[['b','原文']]) }, body);
    await f.run(trace);
    assert.deepEqual(f.calls, ['session', 'C', 'B']);
    assert.deepEqual(f.bad, []);
  }
  const f = mockChain(upstreamDocs());
  const target = identify(f.window.location.href);
  await assert.rejects(f.window.threadPickChatGPT(target, text => {
    if (text.includes('第 1 层')) f.window.history.pushState({}, '', '/c/other');
  }, undefined, trace), /切换/);
  assert.deepEqual(f.calls, ['session','C']);
});

test('local fallback keys cannot drop a child turn, and sparse inherited IDs keep intervening history', async () => {
  const B = chain('B', null, [['x', '前文']]), C = chain('C', 'B', [['x', '新增']]);
  delete B.mapping.x.message.id;
  delete C.mapping.x.message.id;
  const result = await mockChain({ B, C }).run(trace);
  assert.deepEqual(result.messages.map(m => m.content), ['前文', '新增']);
  assert.equal(result.partial, true);
  const sparse = await mockChain({
    B: chain('B', null, [['a','开头'],['b','中间'],['c','继承'],['d','被截断']]),
    C: chain('C', 'B', [['a','开头'],['c','继承'],['z','新增']]),
  }).run(trace);
  assert.deepEqual(sparse.messages.map(m => m.id), ['a','b','c','z']);
});

test('popup cancellation at an upstream boundary aborts before sending the next Bearer request', async () => {
  const f = mockChain(upstreamDocs());
  await assert.rejects(f.window.threadPickChatGPT(identify(f.window.location.href), async text => {
    if (text.includes('第 2 层')) throw Error('弹窗已关闭');
  }, undefined, trace), /弹窗已关闭/);
  assert.deepEqual(f.calls, ['session', 'C', 'B']);
});

test('popup filters every branch without exposing skipped prompts or indexing alternate answers', async () => {
  const out = await import('../extension/export.js');
  const f = mockChain({ C: forked() });
  const all = await f.run({ branchMode: 'all' });
  const filtered = out.selectMessages(all, { assistant: true, start: 2, end: 2 });
  assert.deepEqual(filtered.branches.map(b => b.messages.map(m => m.content)),
    [['原回答'], ['新版回答'], ['重新生成']]);
  const file = out.toMarkdown(filtered, { indexed: true });
  assert.equal(readExport(file).partial, true);
  assert.equal(readExport(file).rows.length, 1);
  assert.match(filename(filtered, 'md'), /已筛选-全分支/);
  for (const text of [file, out.toHTML(filtered)]) {
    assert.doesNotMatch(text, /共同前文|初稿|改用 Python/);
    assert.match(text, /新版回答/);
  }
  const single = await f.run({ branchMode: 'selected', branchLeafId: 'reply' });
  const selected = out.selectMessages(single, { assistant: true });
  assert.doesNotMatch(out.toMarkdown(selected), /改用 Python/);
  assert.match(out.toHTML(selected), /href="#m0"/);
});

test('MV3 references, PNG sizes, disk tree and Vite downloads list agree', () => {
  const manifest = JSON.parse(source('manifest.json'));
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.permissions, ['activeTab', 'scripting', 'storage']);
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.optional_host_permissions.length, 3);
  assert.equal(manifest.action.default_popup, 'popup.html');
  for (const domain of ['chatgpt.com', 'chat.openai.com', 'gemini.google.com']) {
    assert.ok(manifest.optional_host_permissions.includes('https://' + domain + '/*'));
  }
  const files = readdirSync('extension', { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => (entry.parentPath + '/' + entry.name)
      .replaceAll('\\', '/').replace(/^extension\//, '')).sort();
  for (const size of [16, 48, 128]) {
    const bytes = readFileSync('extension/' + manifest.icons[size]);
    assert.equal(bytes.toString('hex', 0, 8), '89504e470d0a1a0a');
    assert.equal(bytes.readUInt32BE(16), size);
    assert.equal(bytes.readUInt32BE(20), size);
  }
  for (const html of [manifest.action.default_popup, manifest.options_page]) {
    const { document } = new JSDOM(source(html)).window;
    for (const n of document.querySelectorAll('[src],[href]')) {
      const path = n.getAttribute('src') || n.getAttribute('href');
      if (!path.startsWith('https:')) assert.ok(files.includes(path), path);
    }
  }
  for (const name of [manifest.background.service_worker, 'adapters/schema.js', 'adapters/chatgpt.js',
    'adapters/gemini.js', 'adapters/dom.js', 'popup-html.js', 'page.js', 'recovery.js']) assert.ok(files.includes(name), name);
  const cfg = readFileSync('frontend/vite.config.ts', 'utf8');
  const list = cfg.match(/function downloads\(\)[\s\S]*?const names = \[([\s\S]*?)\]/)[1];
  assert.deepEqual([...list.matchAll(/'([^']+)'/g)].map(m => m[1]).sort(), files);
});
