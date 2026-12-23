import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { identify, toMarkdown, filename, validate, filterConversation } from '../extension/adapters/schema.js';
import { toHTML, safeSource, toNotionHTML } from '../extension/popup-html.js';
import * as exporter from '../extension/export.js';
import { archive } from '../extension/archive.js';
import { readExport } from '../extension/reader.js';

const source = name => readFileSync('extension/' + name, 'utf8');
const chat = 'https://chatgpt.com/g/g-demo/c/demo';
const gem = 'https://gemini.google.com/u/0/app/test';
const exportedAt = '2026-12-21T01:30:00.000Z';

function fixture(url, body = '') {
  const { window } = new JSDOM('<title>测试 / 会话</title><main>' + body + '</main>',
    { url, runScripts: 'outside-only' });
  const target = identify(url);
  // Use Node's unref'd timeout signal so deadlines don't keep mock requests alive.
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

const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

function apiRows(rows, html = '') {
  const { window, run } = fixture(chat, html);
  const mapping = { root: { parent: null } };
  let parent = 'root';
  rows.forEach(([role, parts, metadata], i) => {
    const id = 'm' + i;
    mapping[id] = { parent, message: { id, author: { role }, content: { parts }, metadata } };
    parent = id;
  });
  window.fetch = async url => json(200, url.endsWith('/session') ? { accessToken: 'fixture' } :
    { id: 'demo', mapping, current_node: parent });
  return run({ archive: true });
}

const control = type => '\uE200' + type + '\uE202{"citation":{"refs":["turn0search0"]}}\uE201';

test('ChatGPT cleans control spans, maps only exact safe references and formats question replies across exports', async () => {
  const reply = '<send_user_message_question_reply>[{"questionItemId":"local","question":"甲","answer":"乙"},' +
    '{"question":"丙","answer":"丁"}]</send_user_message_question_reply>';
  const cite = control('cite');
  const content = '前  ' + ['genui','filecite','entity','navlist','image_group','unknown'].map(control).join(' ') +
    ' 后\uE202。\n\n来源' + cite + '。' + control('unsafe') + '\uE201';
  const conv = await apiRows([['user', [reply]], ['assistant', [content], { content_references: [
    { matched_text: cite, start_idx: content.indexOf(cite), end_idx: content.indexOf(cite) + cite.length,
      items: [{ title: '文章', url: 'https://example.org/a' }] },
    { matched_text: control('unsafe'), url: 'https://example.org/?token=omit' },
    { matched_text: control('entity'), url: 'javascript:omit' },
  ] }]]);
  assert.equal(conv.messages[0].content, '- **问题**：甲 / **回答**：乙\n- **问题**：丙 / **回答**：丁');
  assert.equal(conv.messages[1].content, '前 后。\n\n来源[文章](https://example.org/a)。');
  const files = unzipStored(Buffer.from(await (await archive(conv)).arrayBuffer()), 'demo');
  for (const output of [toMarkdown(conv), toHTML(conv), files.get('conversation.md'), files.get('conversation.html')]) {
    const text = output.toString();
    assert.doesNotMatch(text, /[\uE200-\uE202]|genui|turn0search0|omit|questionItemId|send_user_message/);
    assert.match(text, /https:\/\/example.org\/a/);
    assert.match(text, /回答/);
  }
});

test('ChatGPT preserves literal Markdown, math, malformed replies and code parts while cleaning adjacent prose', async () => {
  const token = control('genui');
  const bad = '<send_user_message_question_reply>[invalid]</send_user_message_question_reply>';
  const literals = ['`' + token + '`', '``a`' + token + '``', '$' + token + '$', '$$\n' + token + '\n$$',
    '\\(' + token + '\\)', '\\[' + token + '\\]', '[链接](https://example.org)',
    '```js\n  ' + token + '\n```', '~~~\n' + token + '\n~~~'].join('\n');
  const conv = await apiRows([['user', [bad]], ['assistant', [literals + '\n结束' + token]],
    ['assistant', [{ type: 'code', text: token }]]]);
  assert.equal(conv.messages[0].content, bad);
  assert.equal(conv.messages[1].content, literals + '\n结束');
  assert.equal(conv.messages[2].content, '```\n' + token + '\n```');
});

test('Gemini fallback reads only rendered slot text and never unassigned light DOM', async () => {
  const { window, run } = fixture(gem, '<user-query>unassigned</user-query>' +
    '<user-query><span slot="prompt">visible</span>unassigned</user-query><model-response>answer</model-response>');
  for (const node of window.document.querySelectorAll('user-query')) {
    node.attachShadow({ mode: 'open' }).innerHTML = '<div role="toolbar"><slot name="prompt"></slot>' +
      '<button>复制</button><span hidden>hidden</span></div>';
  }
  window.setTimeout = queueMicrotask;
  const conv = await run();
  assert.deepEqual(conv.messages.map(m => m.content), ['visible', 'answer']);
  assert.equal(conv.partial, true);
  assert.match(conv.warnings.join(''), /空壳 1 条/);
});

test('ChatGPT ZIP keeps same-label previews at distinct URLs and reuses an exact URL', async () => {
  const html = '<div data-message-author-role="assistant" data-message-id="m0">' +
    ['YQ==', 'Yg==', 'YQ=='].map(value => '<img alt="chart" src="data:image/png;base64,' + value + '">').join('') + '</div>';
  const conv = await apiRows([['assistant', ['A']]], html);
  const files = unzipStored(Buffer.from(await (await archive(conv)).arrayBuffer()), 'demo');
  assert.equal(files.get('assets/01_chart.png').toString(), 'a');
  assert.equal(files.get('assets/02_chart.png').toString(), 'b');
  assert.equal(JSON.parse(files.get('manifest.json')).files.length, 4);
});

test('ChatGPT keeps safe URL-shaped citation titles without exposing signed URLs', async () => {
  const url = 'https://example.org/a', signed = url + '?token=omit';
  const refs = [url, signed].map((value, i) => ({ matched_text: control('cite' + i), url: value, title: value }));
  const conv = await apiRows([['assistant', ['A ' + refs.map(ref => ref.matched_text).join(' ')],
    { content_references: refs }]]);
  assert.equal(conv.messages[0].content, 'A [example.org](https://example.org/a)');
  assert.doesNotMatch(toHTML(conv), /omit/);
});

test('ChatGPT original thought and interruption states are notes across filenames, indexes, HTML and ZIP', async () => {
  const { window, run } = fixture(chat);
  const msg = (role, content) => ({ author: { role }, content });
  const doc = { id: 'demo', current_node: 'b', mapping: {
    u: { parent: null, message: msg('user', { parts: ['Q'] }) },
    a: { parent: 'u', message: { ...msg('assistant', { parts: ['A', { type: 'thoughts', text: '' }] }), status: 'in_progress' } },
    v: { parent: 'a', message: msg('user', { parts: ['Q2'] }) },
    b: { parent: 'v', message: msg('assistant', { content_type: 'thoughts', thoughts: ['T'] }) },
  } };
  window.fetch = async url => json(200, url.endsWith('/session') ? { accessToken: 'fixture' } : doc);
  const conv = await run();
  assert.equal(conv.notes.length, 3);
  for (const text of ['缺少可读取的文字','缺少对应的最终回复','尚未生成完毕或已中断']) assert.ok(conv.notes.join('').includes(text));
  assert.equal(conv.partial, false);
  assert.deepEqual(conv.issues, []);
  for (const format of ['md', 'html', 'pdf', 'zip']) assert.doesNotMatch(filename(conv, format), /待核对/);
  const md = exporter.toMarkdown(conv, { indexed: true });
  assert.equal(readExport(md).issues, 0);
  assert.equal(readExport(md).partial, false);
  for (const text of [md, exporter.report(conv, conv.messages.length), toHTML(conv)]) {
    assert.match(text, /导出完成（完整）/);
    assert.doesNotMatch(text, /需核对|待核对/);
  }
  const files = unzipStored(Buffer.from(await (await archive(conv)).arrayBuffer()), 'demo');
  const manifest = JSON.parse(files.get('manifest.json'));
  assert.deepEqual(manifest.notes, conv.notes);
  assert.deepEqual(manifest.issues, []);
  assert.equal(manifest.partial, false);
  const html = new JSDOM(files.get('conversation.html').toString()).window.document;
  assert.equal(html.querySelectorAll('header .note').length, 3);
  assert.ok(html.querySelector('#show-review'));
  assert.equal(html.querySelectorAll('article[data-review]').length, 2);
});

test('ChatGPT ZIP keeps all 42 messages complete with unreadable reasoning and four addressless files', async () => {
  const names = ['a.pdf', 'b.txt', 'c.md', 'd.zip'];
  const rows = Array.from({ length: 42 }, (_, i) => [i % 2 ? 'assistant' : 'user', ['sample ' + i]]);
  rows[0].push({ attachments: names.map(name => ({ name })) });
  rows[1][1].push({ type: 'thoughts', text: '' });
  const current = await apiRows(rows);
  const { notes, issues, ...legacy } = structuredClone(current);
  legacy.partial = true;
  for (const conv of [current, legacy]) {
    const files = unzipStored(Buffer.from(await (await archive(conv)).arrayBuffer()), 'demo');
    const manifest = JSON.parse(files.get('manifest.json'));
    assert.equal(manifest.messageCount, 42);
    assert.equal(manifest.partial, false);
    assert.deepEqual(manifest.issues, []);
    assert.deepEqual(manifest.failed.map(f => f.name), names);
    assert.deepEqual(manifest.notes, ['有思考过程缺少可读取的文字。',
      '另有 4 个附件无页面直链，已保留文件名占位（详见 manifest.json）']);
    assert.equal(manifest.status, '导出完成（完整）');
    assert.doesNotMatch(filename(conv, 'zip'), /待核对/);
    const report = exporter.report(conv, 42);
    assert.match(report, /导出完成（完整）· 42 \/ 42 条 · 来源：API/);
    assert.equal(report.match(/说明 · /g).length, 2);
    const md = files.get('conversation.md').toString();
    assert.equal(readExport(md).rows.length, 42);
    assert.equal(readExport(md).partial, false);
    for (const text of [md, files.get('conversation.html').toString(), report]) {
      assert.doesNotMatch(text, /需核对|待核对/);
    }
  }
});

test('Legacy API notes never suppress unknown, explicit or unexplained integrity failures', async () => {
  const { notes, issues, ...legacy } = await apiRows([['user', ['Q']]]);
  const thought = '有思考过程缺少可读取的文字。';
  const summary = '另有 4 个附件无页面直链，已保留文件名占位（详见 manifest.json）';
  const conv = { ...legacy, partial: true, warnings: [thought, summary] };
  assert.doesNotMatch(exporter.report(conv, 1), /需核对/);
  assert.doesNotMatch(filename(conv, 'md'), /待核对/);
  for (const change of [{ warnings: [] }, { warnings: [thought, '未取回 1 个附件（HTTP 403）'] },
    { warnings: [summary + '…'] }, { issues: [thought], notes: [] }, { issues: [], notes: [thought, summary] },
    { source: 'dom' }]) {
    assert.match(exporter.report({ ...conv, ...change }, 1), /需核对/);
    assert.match(filename({ ...conv, ...change }, 'md'), /待核对/);
  }
});

test('ChatGPT reads a supplied recap when the thoughts array is empty and respects opt-in', async () => {
  const conv = await apiRows([['assistant', [{ type: 'thoughts', thoughts: [], summary: 'recap text' }, 'A']]]);
  assert.deepEqual(conv.notes, []);
  assert.equal(conv.messages[0].thinking, 'recap text');
  assert.doesNotMatch(toMarkdown(conv), /recap text/);
  assert.match(toMarkdown(conv, { includeThinking: true }), /recap text/);
});

test('ChatGPT ZIP recovers a matching standalone file card but never borrows another message’s file', async () => {
  const conv = await apiRows([['user', ['Q'], { attachments: [{ name: 'a.txt' }, { name: 'b.txt' }] }]],
    '<div data-message-author-role="user" data-message-id="m0"><div class="file-card" ' +
    'data-file-name="a.txt" data-download-url="data:text/plain,local">a.txt</div></div>' +
    '<div data-message-author-role="user" data-message-id="other"><div class="file-card" ' +
    'data-file-name="b.txt" data-download-url="data:text/plain,unrelated">b.txt</div></div>');
  const files = unzipStored(Buffer.from(await (await archive(conv)).arrayBuffer()), 'demo');
  const manifest = JSON.parse(files.get('manifest.json'));
  assert.equal(files.get('assets/01_a.txt').toString(), 'local');
  assert.deepEqual(manifest.failed.map(f => f.name), ['b.txt']);
  assert.match(manifest.notes[0], /1 个附件无页面直链/);
  assert.equal(manifest.partial, false);
});

test('ZIP notes keep anonymous media auditable per message without marking the export partial', async () => {
  const conv = await apiRows(['user','assistant'].map(role => [role, [{ type: 'image' }, { type: 'image' }]]));
  const files = unzipStored(Buffer.from(await (await archive(conv)).arrayBuffer()), 'demo');
  const manifest = JSON.parse(files.get('manifest.json'));
  assert.deepEqual(manifest.failed.map(f => [f.messageIndex, f.mediaIndex]), [[1, 1], [2, 1]]);
  assert.equal(manifest.partial, false);
  assert.deepEqual(manifest.issues, []);
  assert.match(manifest.notes[0], /2 个附件无页面直链/);
  assert.doesNotMatch(filename(conv, 'zip'), /待核对/);
  assert.match(files.get('conversation.html').toString(), /导出完成（完整）/);
  assert.equal(readExport(files.get('conversation.md').toString()).issues, 0);
});

test('ZIP reports download failures separately from missing-address notes', async () => {
  const conv = await apiRows([['user', ['Q'], { attachments: [{ name: 'a.pdf' },
    { name: 'b.pdf', url: 'https://example.invalid/file' }] }]]);
  const files = unzipStored(Buffer.from(await (await archive(conv)).arrayBuffer()), 'demo');
  const manifest = JSON.parse(files.get('manifest.json'));
  assert.equal(manifest.partial, true);
  assert.equal(manifest.issues.length, 1);
  assert.equal(manifest.notes.length, 1);
  assert.equal(readExport(files.get('conversation.md').toString()).issues, 1);
  assert.match(filename(conv, 'zip'), /待核对/);
});

test('Markdown shifts only prose headings, normalizes TeX and keeps indexed bodies intact', async () => {
  const code = ['````md', '# literal', '```', '\\[x\\]', '````', '~~~', '## raw', '\\(x\\)', '~~~~'].join('\n');
  const literal = '`\\(raw\\)` and ``\\[raw\\]``';
  const text = ['# A','## B','### C','#### D','##### E','###### F',code,literal,'\\(x+y\\)','\\[','a=b','\\]'].join('\n');
  const conv = await apiRows([['user', [text]]]);
  for (const preset of ['standard', 'notion', 'obsidian']) {
    const md = toMarkdown(conv, { preset });
    assert.ok(md.includes('## 001 · 用户\n\n### A\n#### B\n##### C\n###### D\n###### E\n###### F'));
    assert.ok(md.includes(code) && md.includes(literal));
    assert.ok(md.includes('$x+y$\n$$\na=b\n$$'));
  }
  const indexed = exporter.toMarkdown(conv, { indexed: true });
  assert.ok(readExport(indexed).rows[0].text.startsWith('### A'));
  const doc = new JSDOM(toHTML(conv)).window.document;
  assert.equal(doc.querySelector('.formula-block').textContent, '$$\na=b\n$$');
  assert.equal(doc.querySelectorAll('pre').length, 2);
  assert.ok(doc.querySelector('pre').textContent.includes('\\[x\\]'));
});

test('HTML filters, readable sandbox labels, long sources and plain navigation stay script-free', async () => {
  const label = '文'.repeat(121);
  const link = '[' + label + '](https://example.org/page)';
  const conv = await apiRows([['user', ['## **摘要**  `名称`\n> *内容*']],
    ['assistant', ['![图示](sandbox:/mnt/data/sample.png)\n[sandbox:/tmp/note.pdf]\n' + link + '\n`' + link + '`']]]);
  const md = toMarkdown(conv);
  assert.ok(md.includes(label + ' [来源](https://example.org/page)'));
  assert.ok(md.includes('`' + link + '`'));
  const doc = new JSDOM(toHTML(conv)).window.document;
  assert.equal(doc.querySelector('nav a').textContent, '1 · 用户 · 摘要 名称 内容');
  assert.doesNotMatch(doc.querySelector('nav').textContent, /[*`#>]|sandbox:/);
  assert.deepEqual([...doc.querySelectorAll('.sandbox')].map(n => n.textContent), ['附件 · 图示 · sample.png','附件 · note.pdf']);
  assert.equal(doc.querySelector('article a').textContent, '来源');
  assert.equal(doc.querySelector('article.assistant code').textContent, link);
  assert.equal(doc.querySelector('script,img,[onclick]'), null);
  assert.deepEqual([...doc.querySelectorAll('.filters label')].map(n => n.textContent), ['全部','仅用户','仅助手']);
  assert.equal(doc.querySelector('nav a[href="#m1"]').dataset.role, 'assistant');
  assert.equal(new JSDOM(toNotionHTML(conv)).window.document.querySelector('.filters'), null);
});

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

test('ChatGPT scopes the valid session workspace header to conversation requests', async () => {
  for (const [auth, expected] of [
    [{ account: { id: ' team-demo ' }, user: { account_id: 'other' } }, 'team-demo'],
    [{ account: { id: ' ' }, user: { account_id: 'user-team' } }, 'user-team'],
    [{ account: { id: 'bad\r\nheader' }, user: { account_id: 1 } }, undefined],
  ]) {
    const { window, run } = fixture(chat);
    const calls = [];
    window.fetch = async (url, options) => {
      calls.push([new URL(url).origin, options.headers['ChatGPT-Account-Id']]);
      return json(200, url.endsWith('session') ? { accessToken: 'fixture', ...auth } :
        chain('demo', null, [['question', '合成样本']]));
    };
    const result = await run();
    assert.deepEqual(calls, [[new URL(chat).origin, undefined], [new URL(chat).origin, expected]]);
    assert.doesNotMatch(JSON.stringify(result), /team-demo|user-team/);
  }
});

test('ChatGPT rejects HTML, incomplete 200 bodies and error envelopes even with visible DOM', async () => {
  const html = '会话接口返回了网页而非数据（可能触发人机验证或登录态已过期），请刷新当前 ChatGPT 页面后重试。';
  const broken = '会话接口返回了不完整或非 JSON 数据（HTTP 200），请刷新页面后重试。';
  for (const [body, type, message] of [
    ['challenge', 'Text/HTML; charset=UTF-8', html], ['\n<!DOCTYPE html>', 'application/json', html],
    [' <HTML lang="en">', 'text/plain', html], ['', 'application/json', broken], ['{"a":', 'text/plain', broken],
    ['{"detail":"Conversation not found: synthetic-reference"}', 'application/json', /未找到该会话/],
    ['{"error":{"message":"Access denied"}}', 'application/json', /无权访问/],
    ['{"mapping":{},"current_node":"absent"}', 'application/json', /缺少有效的消息树/],
  ]) {
    const { window, run } = fixture(chat, visible);
    window.fetch = async url => url.endsWith('session') ? json(200, { accessToken: 'fixture' }) :
      new Response(body, { headers: { 'Content-Type': type } });
    await assert.rejects(run(), error => {
      assert.doesNotMatch(error.message, /synthetic-reference/);
      if (typeof message === 'string') {
        assert.ok(error.message.startsWith(message));
        assert.match(error.message, /HTTP 200 · Content-Type: [\w/+.-]+ · 长度: \d+ 字节 · 错误: (HTML|响应为空|SyntaxError)$/);
      }
      else assert.match(error.message, message);
      return true;
    });
  }
});

test('ChatGPT keeps one 120s deadline through a large streamed body beyond 30s', async () => {
  const { window, run } = fixture(chat);
  const deadlines = [];
  let now = 0;
  window.AbortSignal = { timeout(ms) {
    const controller = new AbortController();
    deadlines.push({ controller, at: now + ms });
    return controller.signal;
  } };
  const size = 20 * 1024 * 1024;
  const doc = chain('demo', null, [['q', 'x'.repeat(size)]]);
  const raw = Buffer.from(JSON.stringify(doc));
  window.fetch = async (url, { signal, headers }) => {
    assert.equal(headers.Accept, 'application/json');
    if (url.endsWith('session')) return json(200, { accessToken: 'fixture' });
    let offset = 0;
    return new Response(new ReadableStream({
      pull(stream) {
        now += 2000;
        for (const { at, controller } of deadlines) if (now >= at) controller.abort();
        signal.throwIfAborted();
        stream.enqueue(raw.subarray(offset, offset += 1024 * 1024));
        if (offset >= raw.length) stream.close();
      },
    }), { headers: { 'Content-Type': 'application/json' } });
  };
  const conv = await run();
  assert.deepEqual(deadlines.map(d => d.at), [120000, 120000]);
  assert.ok(now > 30000 && now < 120000);
  assert.equal(conv.messages[0].content.length, size);
});

test('ChatGPT retries one empty or aborted body, never retries a manual stop or navigation', async () => {
  for (const failure of ['empty', 'abort', 'timeout', 'stop', 'navigate', 'offline']) {
    const { window, run } = fixture(chat, visible);
    const ctrl = new AbortController();
    let count = 0;
    window.fetch = async (url, { signal }) => {
      if (url.endsWith('session')) return json(200, { accessToken: 'fixture' });
      if (++count === 2 && failure !== 'timeout') {
        if (failure === 'offline') throw Error('synthetic-private');
        return json(200, chain('demo', null, [['q', '重试成功']]));
      }
      return { status: 200, headers: new Headers(), async text() {
        if (failure === 'empty' || failure === 'offline') return '  ';
        if (failure === 'navigate') window.history.replaceState(null, '', '/c/other');
        if (failure === 'stop') {
          ctrl.abort();
          assert.equal(signal.aborted, true);
        }
        throw new DOMException('synthetic-private', 'AbortError');
      } };
    };
    const request = run({ signal: ctrl.signal });
    if (failure === 'stop') await assert.rejects(request, { name: 'AbortError' });
    else if (failure === 'navigate') await assert.rejects(request, /切换/);
    else if (failure === 'offline') await assert.rejects(request, /重试会话接口时网络请求失败/);
    else if (failure === 'timeout') await assert.rejects(request, {
      message: '读取超长会话响应超时（已等待 120 秒），请检查网络后重试。',
    });
    else assert.equal((await request).messages[0].content, '重试成功');
    assert.equal(count, ['stop', 'navigate'].includes(failure) ? 1 : 2);
  }
});

test('ChatGPT failure summaries expose byte counts but never raw bodies, parser messages or MIME parameters', async () => {
  for (const [raw, mime, reason, calls] of [
    ['', 'application/json', '响应为空', 2],
    ['{"示例":synthetic-marker}', 'application/json; boundary=synthetic-marker', 'SyntaxError', 1],
    ['<html>synthetic-marker', 'text/html; private=synthetic-marker', 'HTML', 1],
    ['synthetic-marker', 'application/x-synthetic-marker', 'SyntaxError', 1],
  ]) {
    const { window, run } = fixture(chat, visible);
    let count = 0;
    window.fetch = async url => {
      if (url.endsWith('session')) return json(200, { accessToken: 'synthetic-marker' });
      count++;
      return new Response(raw, { headers: { 'Content-Type': mime } });
    };
    await assert.rejects(run(), error => {
      assert.ok(error.message.includes('长度: ' + Buffer.byteLength(raw) + ' 字节 · 错误: ' + reason));
      assert.doesNotMatch(error.message, /synthetic-marker|示例|Unexpected/);
      return true;
    });
    assert.equal(count, calls);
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

test('ChatGPT keeps explicitly streaming reasoning blocking even before the final response exists', async () => {
  for (const empty of [true, false]) {
    const { window, run } = fixture(chat);
    const mapping = {
      u: { parent: null, message: { author: { role: 'user' }, content: { parts: ['Q'] } } },
      a: { parent: 'u', message: { author: { role: 'assistant' },
        ...(empty ? { is_streaming: true } : { metadata: { is_streaming: true } }),
        content: { content_type: 'thoughts', thoughts: empty ? [] : ['summary'] } } },
    };
    window.fetch = async url => json(200, url.endsWith('/session') ? { accessToken: 'fixture' } :
      { id: 'demo', mapping, current_node: 'a' });
    const conv = await run();
    assert.equal(conv.partial, true);
    assert.match(conv.issues.join(), /仍在流式生成/);
    assert.match(filename(conv, 'zip'), /待核对/);
    assert.equal(readExport(toMarkdown(conv, { indexed: true })).partial, true);
  }
});

test('ChatGPT keeps analysis and tool-directed text private even when thinking is selected', async () => {
  const { window, run } = fixture(chat);
  const doc = conversation();
  doc.mapping.thought.message.recipient = 'python';
  doc.mapping.recap.message.channel = 'analysis';
  doc.mapping.a220.message.status = 'in_progress';
  doc.mapping.a220.message.is_streaming = true;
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

test('Gemini scopes pagination to infinite-scroller.chat-history and reads past the latest 20 messages', async () => {
  const { window, run, progress } = fixture(gem,
    '<div class="sidebar"><mat-progress-spinner aria-label="正在加载 Gem 和近期对话" ' +
    'style="display:block;visibility:hidden;width:0;height:0"></mat-progress-spinner></div>' +
    '<mat-spinner id="outside"></mat-spinner><header><message-content>其他区域</message-content></header>' +
    '<infinite-scroller class="chat-history extra" style="overflow-y:visible"><section style="overflow-y:auto"></section></infinite-scroller>' +
    '<form><i class="loading"></i></form>');
  const doc = window.document, box = doc.querySelector('infinite-scroller'), list = box.querySelector('section');
  const outside = doc.querySelector('#outside');
  let inspected = 0, top = 1400, first = 31, reads = 0;
  outside.getBoundingClientRect = () => { inspected++; return { width: 18, height: 18 }; };
  const query = window.Element.prototype.querySelectorAll;
  window.Element.prototype.querySelectorAll = function(selector) {
    if (selector.includes('mat-progress-spinner')) assert.ok(box === this || box.contains(this));
    return query.call(this, selector);
  };
  function prepend() {
    const rows = [];
    for (let i = first - 10; i < first; i++) {
      rows.push('<user-query>合成问' + i + '</user-query><model-response>合成答' + i + '</model-response>');
    }
    first -= 10;
    list.insertAdjacentHTML('afterbegin', rows.join(''));
  }
  prepend();
  assert.equal(list.children.length, 20);
  Object.defineProperties(list, {
    clientHeight: { value: 200 }, scrollHeight: { value: 4000 },
    scrollTop: { get: () => 70, set: () => assert.fail('nested pane must not be scrolled') },
  });
  Object.defineProperties(box, {
    clientHeight: { value: 500 }, scrollHeight: { get: () => list.children.length * 100 },
    scrollTop: { get: () => top, set(value) {
      top = value;
      if (value === 0 && first > 1) {
        reads++;
        queueMicrotask(() => { prepend(); top = 2000; });
      }
    } },
  });
  window.setTimeout = queueMicrotask;
  const conv = await run({ archive: true });
  assert.equal(inspected, 0);
  assert.equal(reads, 2);
  assert.equal(top, 1400);
  assert.equal(progress.length, 5);
  assert.deepEqual(conv.issues, []);
  assert.deepEqual(conv.messages.map(row => row.content),
    Array.from({ length: 30 }, (_, i) => ['合成问' + (i + 1), '合成答' + (i + 1)]).flat());
});

test('Gemini document scroll fallback checks only messages and still detects streaming', async () => {
  const { window, run } = fixture(gem, '<mat-progress-spinner></mat-progress-spinner>' +
    '<user-query>合成问题</user-query><model-response>合成回复</model-response>');
  const doc = window.document;
  doc.querySelector('main').replaceWith(...doc.querySelector('main').childNodes);
  doc.querySelector('mat-progress-spinner').getBoundingClientRect = () => assert.fail('outside the messages');
  window.setTimeout = queueMicrotask;
  assert.deepEqual((await run()).issues, []);
  const response = doc.querySelector('model-response');
  response.dataset.streaming = 'true';
  response.getBoundingClientRect = () => ({ width: 40, height: 24 });
  assert.match((await run()).issues.join(), /仍在加载/);
});

test('Gemini waits for chat pagination above a nested message list and rejects an unreachable top', async () => {
  for (const pinned of [false, true]) {
    const { window, run } = fixture(gem, '<infinite-scroller class="chat-history">' +
      '<mat-progress-spinner></mat-progress-spinner><div><user-query>后问</user-query><model-response>后答</model-response></div>' +
      '</infinite-scroller>');
    const box = window.document.querySelector('infinite-scroller'), spinner = box.firstElementChild;
    let top = 600, elapsed = 0;
    Object.defineProperties(box, {
      clientHeight: { value: 250 }, scrollHeight: { value: 1200 },
      scrollTop: { get: () => top, set(value) { if (!pinned) top = value; } },
    });
    spinner.getBoundingClientRect = () => ({ width: 16, height: 16 });
    window.setTimeout = (cb, ms) => {
      elapsed += ms;
      if (elapsed > 1800 && spinner.isConnected) {
        spinner.remove();
        box.firstElementChild.insertAdjacentHTML('afterbegin', '<user-query>前问</user-query><model-response>前答</model-response>');
      }
      queueMicrotask(cb);
    };
    const conv = await run();
    assert.equal(top, 600);
    assert.equal(conv.partial, pinned);
    if (pinned) assert.match(conv.issues.join(), /顶部/);
    else assert.deepEqual(conv.messages.map(row => row.content), ['前问', '前答', '后问', '后答']);
  }
});

test('Gemini preserves skipped pure and attached prompts through hidden ancestors without duplicate file chips', async () => {
  const prompts = ['合成纯文本问题', '合成带附件问题'];
  const { window, run } = fixture(gem, prompts.map((text, i) =>
    '<div style="visibility:hidden;content-visibility:auto"><user-query>' +
    '<span class="user-query-container" style="visibility:hidden"><user-query-content class="user-query-container">' +
    '<div class="user-query-container"><div class="file-preview-container">' +
    (i ? '<button class="attachment-chip" data-file-name="sample.pdf">sample.pdf</button>' : '') +
    '</div><div class="query-content"' + (i ? ' role="toolbar"' : '') + '><span>  ' + text + '  </span>' +
    '<button aria-label="朗读此消息">操作</button><svg>图标</svg></div></div>' +
    '</user-query-content></span></user-query></div><model-response>合成答' + i + '</model-response>').join(''));
  const doc = window.document;
  for (const el of doc.querySelectorAll('user-query,span.user-query-container')) {
    Object.defineProperty(el, 'innerText', { value: '' });
    assert.ok(el.textContent.trim());
  }
  const original = doc.querySelector('main').innerHTML;
  window.setTimeout = queueMicrotask;
  const conv = await run();
  const users = conv.messages.filter(m => m.role === 'user');
  assert.deepEqual(users.map(row => row.content), prompts);
  assert.deepEqual(users[1].attachments, ['sample.pdf']);
  assert.equal(users[1].media.length, 1);
  assert.deepEqual(conv.emptyShells, []);
  assert.deepEqual(conv.issues, []);
  assert.equal(doc.querySelector('main').innerHTML, original);
});

test('Gemini recovers normalized text beside an attachment and keeps attachment-only messages out of emptyShells', async () => {
  const chip = '<div class="file-preview-container"><file-chip data-file-name="fixture.txt">fixture.txt</file-chip></div>';
  const { window, run } = fixture(gem, '<user-query>' + chip +
    '<span class="user-query-container" role="toolbar" style="visibility:hidden">甲   乙\n 丙' +
    '<button aria-label="更多操作">菜单</button><button aria-label="编辑">操作</button></span></user-query>' +
    '<model-response>回答</model-response><user-query>' + chip + '</user-query>');
  window.setTimeout = queueMicrotask;
  const conv = await run();
  assert.deepEqual(conv.messages.map(m => m.content), ['甲 乙 丙', '回答', '']);
  assert.deepEqual(conv.messages.filter(m => m.role === 'user').map(m => m.attachments), [['fixture.txt'], ['fixture.txt']]);
  assert.deepEqual(conv.emptyShells, []);
  assert.equal(conv.partial, false);
});

test('Gemini keeps eleven skipped-paint prompts and ignores a resident zero-size mat-progress-spinner', async () => {
  const questions = Array.from({ length: 11 }, (_, i) => '合成问题' + i + '甲'.repeat(150));
  const { window, run, progress } = fixture(gem, '<section>' +
    '<mat-progress-spinner style="display:block;visibility:hidden;width:0;height:0"></mat-progress-spinner>' +
    '<mat-progress-spinner style="opacity:0.00"></mat-progress-spinner>' +
    questions.map((q, i) => '<user-query style="content-visibility:auto;visibility:' + (i ? 'hidden' : 'visible') + '">' +
      '<span class="user-query-container" style="visibility:hidden"' + (i === 2 ? ' role="toolbar"' : '') + '>' + q +
      '<button aria-label="复制">操作</button><svg>图标</svg><button aria-label="编辑">操作</button>' +
      '<button aria-label="更多操作">菜单</button><button aria-label="点赞">反馈</button><i hidden>忽略</i>' +
      '</span></user-query><model-response>答' + i + '</model-response>').join('') + '</section>');
  window.setTimeout = queueMicrotask;
  for (const node of window.document.querySelectorAll('user-query,span.user-query-container')) {
    Object.defineProperty(node, 'innerText', { value: '' });
    node.getBoundingClientRect = () => ({ width: 400, height: 280 });
    node.scrollIntoView = () => assert.fail('loaded prompt should never require centering');
  }
  window.document.querySelectorAll('mat-progress-spinner')[1].getBoundingClientRect = () => ({ width: 12, height: 12 });
  const conv = await run({ archive: true });
  assert.deepEqual(conv.messages.filter(row => row.role === 'user').map(row => row.content), questions);
  assert.equal(conv.messages.length, 22);
  assert.equal(conv.messages.some(row => row.gapBefore || row.gapAfter || row.pending), false);
  assert.deepEqual(conv.emptyShells, []);
  assert.deepEqual(conv.issues, []);
  assert.equal(conv.partial, false);
  assert.equal(progress.length, 3);
  const files = unzipStored(Buffer.from(await (await archive(conv)).arrayBuffer()), 'test');
  assert.equal(JSON.parse(files.get('manifest.json')).status, '导出完成（完整）');
  for (const text of questions) assert.ok(files.get('conversation.md').includes(text));
});

test('Gemini ignores one-dimensional, hidden and unrelated loaders but reports a visible live response', async () => {
  const { window, run, progress } = fixture(gem, '<section><div><i aria-busy="true"></i></div>' +
    '<mat-spinner></mat-spinner><mat-progress-bar></mat-progress-bar><i class="spinner" style="visibility:hidden"></i>' +
    '<div style="opacity:0"><i class="loading"></i></div><user-query>Q</user-query><model-response>A</model-response></section>');
  window.setTimeout = queueMicrotask;
  for (const tag of window.document.querySelectorAll('i,mat-spinner,mat-progress-bar')) {
    tag.getBoundingClientRect = () => ({ width: tag.matches('mat-spinner') ? 0 : 12, height: tag.matches('mat-progress-bar') ? 0 : 12 });
  }
  const full = await run();
  assert.equal(full.partial, false);
  assert.equal(progress.length, 3);
  const answer = window.document.querySelector('model-response');
  answer.dataset.streaming = 'true';
  answer.getBoundingClientRect = () => ({ width: 100, height: 30 });
  const live = await run();
  assert.equal(live.partial, true);
  assert.match(live.issues.join(), /仍在加载|生成/);
  assert.match(filename(live, 'md'), /待核对/);
});

test('Gemini centers eleven remaining user shells, waits, hydrates open and collapsed prompts and restores position', async () => {
  const { window, run } = fixture(gem, Array.from({ length: 11 }, (_, i) =>
    '<user-query data-message-id="u' + i + '"></user-query><model-response>A' + i + '</model-response>').join(''));
  const root = window.document.documentElement;
  root.scrollTop = 140;
  let hydrate, calls = 0;
  for (const [i, node] of window.document.querySelectorAll('user-query').entries()) {
    node.scrollIntoView = opts => {
      assert.equal(opts.block, 'center');
      calls++;
      root.scrollTop = 20 + i;
      hydrate = () => {
        const wrapper = i % 2 ? node.attachShadow({ mode: 'open' }) : node;
        wrapper.innerHTML = '<user-query-content><div class="collapsed-text"><span class="query-text-line">Q' + i +
          '</span></div><button aria-label="展开">展开</button><mat-icon>edit</mat-icon></user-query-content>';
      };
    };
  }
  window.setTimeout = (cb, ms) => {
    if (hydrate) { assert.ok(ms >= 150 && ms <= 300); hydrate(); hydrate = null; }
    queueMicrotask(cb);
  };
  const conv = await run();
  assert.equal(calls, 11);
  assert.equal(root.scrollTop, 140);
  assert.deepEqual(conv.messages.map(m => m.content), Array.from({ length: 11 }, (_, i) => ['Q' + i, 'A' + i]).flat());
  assert.deepEqual(conv.emptyShells, []);
  assert.deepEqual(conv.issues, []);
  assert.equal(conv.partial, false);
});

test('Gemini never certifies a stale response if a turn changes during a centered retry', async () => {
  for (const append of [true, false]) {
    const { window, run } = fixture(gem, '<user-query></user-query><model-response>A</model-response>');
    const doc = window.document;
    window.setTimeout = queueMicrotask;
    doc.querySelector('user-query').scrollIntoView = function() {
      this.textContent = 'Q';
      if (append) doc.querySelector('main').insertAdjacentHTML('beforeend', '<user-query>Q2</user-query>');
      else doc.querySelector('model-response').textContent = 'B';
    };
    const conv = await run();
    assert.equal(conv.partial, true);
    assert.match(conv.issues.join(), /变化/);
    const next = await run();
    assert.equal(next.partial, false);
    assert.deepEqual(next.messages.map(row => row.content), append ? ['Q', 'A', 'Q2'] : ['Q', 'B']);
  }
});

test('Gemini accepts toolbar file cards and reports only sanitized persistent shells', async () => {
  const { window, run } = fixture(gem, '<user-query><div role="toolbar">操作<file-card data-file-name="图表.pdf"></file-card>' +
    '<button>复制</button></div></user-query><user-query data-message-id="omit"><button>编辑</button></user-query><model-response>A</model-response>');
  window.setTimeout = queueMicrotask;
  const calls = [];
  window.HTMLElement.prototype.scrollIntoView = function() { calls.push(this.localName); };
  const conv = await run();
  assert.deepEqual(calls, ['user-query']);
  assert.deepEqual(conv.messages[0].attachments, ['图表.pdf']);
  assert.equal(conv.messages[0].content, '');
  assert.deepEqual(conv.emptyShells, [{ role: 'user', tagName: 'user-query', childCount: 1 }]);
  assert.equal(conv.partial, true);
  assert.equal(conv.issues.length, 1);
  assert.doesNotMatch(JSON.stringify(conv.emptyShells), /omit|编辑|pdf/);
});

test('Gemini reacquires a remounted anonymous shell by its unchanged neighbour', async () => {
  const { window, run } = fixture(gem, '<user-query></user-query><model-response>A</model-response>');
  window.setTimeout = queueMicrotask;
  window.document.querySelector('user-query').scrollIntoView = function() {
    const fresh = window.document.createElement('user-query');
    fresh.textContent = 'Q';
    this.replaceWith(fresh);
  };
  const conv = await run();
  assert.equal(conv.partial, false);
  assert.deepEqual(conv.messages.map(m => m.content), ['Q', 'A']);
});

test('Gemini cancellation during a centered shell retry preserves the reading position', async () => {
  const { window, run } = fixture(gem, '<user-query></user-query><model-response>A</model-response>');
  const ctrl = new AbortController(), root = window.document.documentElement;
  window.setTimeout = queueMicrotask;
  root.scrollTop = 32;
  window.document.querySelector('user-query').scrollIntoView = () => { root.scrollTop = 99; ctrl.abort(); };
  await assert.rejects(run({ signal: ctrl.signal }), { name: 'AbortError' });
  assert.equal(root.scrollTop, 32);
});

test('Gemini walks open roots, slots and turn wrappers once and keeps chip-only turns', async () => {
  const { window, run } = fixture(gem, '<section id="host"><user-query-content slot="query">甲</user-query-content></section>' +
    '<div class="conversation-container" data-turn-id="b"><message-content><div class="user-query-container">' +
    '<button aria-label="展开"><span class="query-text-line">乙</span><span class="query-text-line">丙</span></button>' +
    '<button>复制</button></div></message-content><model-response>答二</model-response></div>' +
    '<div data-message-author-role="user"><file-chip data-file-name="文档.pdf"></file-chip></div>' +
    '<model-response>答三</model-response><user-query id="shadow"></user-query><model-response>答四</model-response>' +
    '<div hidden><user-query>隐藏</user-query></div>');
  window.document.querySelector('#host').attachShadow({ mode: 'open' }).innerHTML =
    '<slot name="query"></slot><model-response>答一</model-response>';
  window.document.querySelector('#shadow').attachShadow({ mode: 'open' }).innerHTML =
    '<div class="image-chip"><img alt="图.png"></div>';
  window.setTimeout = queueMicrotask;
  const conv = await run();
  assert.deepEqual(conv.messages.map(m => m.content), ['甲', '答一', '乙\n丙', '答二', '', '答三', '〔图片 · 图.png〕', '答四']);
  assert.deepEqual(conv.messages[4].attachments, ['文档.pdf']);
  assert.equal(conv.messages[6].media[0].kind, 'image');
  assert.deepEqual(conv.warnings, []);
});

test('Gemini rescans shell and unmounted user rows, retaining hydrated turns as they leave the viewport', async () => {
  const { window, run, progress } = fixture(gem, '<section></section>');
  const box = window.document.querySelector('section');
  const writes = [];
  let top = 1600;
  function render() {
    box.innerHTML = Array.from({ length: 20 }, (_, i) => {
      const visible = i * 100 >= top && i * 100 < top + 400;
      const text = visible || i < 4 || i >= 14 ? '问' + i : '';
      const query = i === 8 && !visible ? '' : '<user-query>' + text + '</user-query>';
      return '<div class="conversation-container" data-turn-id="t' + i + '">' + query +
        '<model-response>答' + i + '</model-response></div>';
    }).join('');
  }
  Object.defineProperties(box, {
    clientHeight: { value: 400 }, scrollHeight: { value: 2000 },
    scrollTop: { get: () => top, set(value) { top = value; writes.push(top); render(); } },
  });
  render();
  window.setTimeout = queueMicrotask;
  const conv = await run();
  assert.deepEqual(conv.messages.map(m => m.content), Array.from({ length: 20 }, (_, i) => ['问' + i, '答' + i]).flat());
  assert.equal(new Set(conv.messages.map(m => m.id)).size, 40);
  assert.equal(conv.partial, false);
  assert.ok(writes.includes(600) && writes.includes(1200) && progress.length < 15);
  assert.equal(top, 1600);
  writes.length = 0;
  assert.deepEqual((await run()).messages, conv.messages);
  assert.deepEqual(writes, []);
});

test('Gemini follows recycled fixed-size windows down to recover shells behind a trailing spacer', async () => {
  const { window, run } = fixture(gem, '<section></section>');
  const box = window.document.querySelector('section');
  let top = 600, descending = false;
  function render() {
    const first = Math.floor(top / 100);
    box.innerHTML = '<div class="spacer"></div>' + Array.from({ length: 5 }, (_, i) => {
      const k = i + first;
      const text = k !== 4 || descending ? '问' + k : '';
      return '<user-query data-message-id="q' + k + '">' + text + '</user-query>' +
        '<model-response data-message-id="a' + k + '">答' + k + '</model-response>';
    }).join('') + '<div class="spacer"></div>';
    box.firstElementChild.getBoundingClientRect = () => ({ height: first * 100 });
    box.lastElementChild.getBoundingClientRect = () => ({ height: 1200 - top });
    box.querySelector('user-query').getBoundingClientRect = () => ({ top: 0, bottom: 50 });
  }
  Object.defineProperties(box, {
    clientHeight: { value: 400 }, scrollHeight: { value: 1600 },
    scrollTop: { get: () => top, set(value) { descending = value > top; top = value; render(); } },
  });
  render();
  window.setTimeout = queueMicrotask;
  const conv = await run();
  assert.equal(conv.partial, false);
  assert.deepEqual(conv.messages.map(m => m.content), Array.from({ length: 17 }, (_, i) => ['问' + i, '答' + i]).flat());
  assert.equal(top, 600);
});

test('Gemini retries a disjoint top jump in overlapping steps when virtualization has no spacer', async () => {
  const { window, run } = fixture(gem, '<section></section>');
  const box = window.document.querySelector('section');
  const writes = [];
  let top = 1200;
  function render() {
    const first = Math.floor(top / 100);
    box.innerHTML = Array.from({ length: 4 }, (_, i) =>
      '<user-query data-message-id="q' + (first + i) + '">问' + (first + i) + '</user-query>').join('');
  }
  Object.defineProperties(box, {
    clientHeight: { value: 400 }, scrollHeight: { value: 1600 },
    scrollTop: { get: () => top, set(value) { top = value; writes.push(top); render(); } },
  });
  render();
  window.setTimeout = queueMicrotask;
  const conv = await run();
  assert.deepEqual(conv.messages.map(m => m.content), Array.from({ length: 16 }, (_, i) => '问' + i));
  assert.equal(conv.partial, false);
  assert.deepEqual(writes.slice(0, 4), [0, 900, 600, 300]);
  assert.equal(top, 1200);
});

test('Gemini distinguishes persistent empty shells from anonymous or attachment turns', async () => {
  const { window, run } = fixture(gem, '<user-query></user-query><model-response>甲</model-response>' +
    '<div class="user-query-container"><button class="attachment-chip">a.zip</button></div><model-response>乙</model-response>');
  window.setTimeout = queueMicrotask;
  const partial = await run();
  assert.equal(partial.partial, true);
  assert.match(partial.warnings.join(''), /空壳 1 条，其中用户 1 条/);
  assert.deepEqual(partial.messages[1].attachments, ['a.zip']);
  window.document.querySelector('user-query').textContent = '已加载';
  assert.equal((await run()).partial, false);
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

test('Gemini jumps over a large real header, debounces prepends and restores the reading anchor', async () => {
  const { window, run, progress } = fixture(gem, '<section><header>说明</header>' +
    '<user-query>后问</user-query><model-response>后答</model-response></section>');
  const box = window.document.querySelector('section');
  const anchor = box.querySelector('user-query');
  let top = 4000, added = 0;
  const writes = [], waits = [];
  anchor.getClientRects = () => [{}];
  anchor.getBoundingClientRect = () => ({ top: 4010 + added - top, bottom: 4100 + added - top });
  box.firstElementChild.getBoundingClientRect = () => ({ height: 4010 });
  Object.defineProperties(box, {
    clientHeight: { value: 300 }, scrollHeight: { get: () => 5000 + added },
    scrollTop: { get: () => top, set(value) {
      top = value;
      writes.push(value);
      if (!value && !added) queueMicrotask(() => {
        added = 430;
        anchor.insertAdjacentHTML('beforebegin', '<user-query>前问</user-query><model-response>前答</model-response>');
      });
    } },
  });
  const timers = new Set();
  window.clearTimeout = id => timers.delete(id);
  window.setTimeout = (cb, ms) => {
    const id = Symbol();
    timers.add(id);
    setImmediate(() => { if (timers.delete(id)) { waits.push(ms); cb(); } });
    return id;
  };
  const conv = await run();
  assert.deepEqual(conv.messages.map(m => m.content), ['前问', '前答', '后问', '后答']);
  assert.deepEqual(waits, [180, 350, 120, 120]);
  assert.deepEqual(writes, [0, 0, 4430]);
  assert.equal(progress.length, 4);
  assert.equal(top, 4430);
  assert.equal(anchor.getBoundingClientRect().top, 10);
});

test('Gemini steps with overlap for a virtual top spacer and preserves every window', async () => {
  const { window, run } = fixture(gem, '<section></section>');
  const box = window.document.querySelector('section');
  let top = 900;
  const writes = [];
  function render() {
    const first = Math.floor(top / 100);
    box.innerHTML = '<div class="spacer"></div>' + Array.from({ length: 5 }, (_, i) =>
      '<user-query data-message-id="q' + (first+i) + '">问题' + (first+i) + '</user-query>').join('');
    box.firstElementChild.getBoundingClientRect = () => ({ height: top });
    const node = box.querySelector('user-query');
    node.getClientRects = () => node.isConnected ? [{}] : [];
    node.getBoundingClientRect = () => ({ top: 0, bottom: 100 });
  }
  render();
  Object.defineProperties(box, {
    clientHeight: { value: 400 }, scrollHeight: { value: 1400 },
    scrollTop: { get: () => top, set(value) { writes.push(value); top = value; render(); } },
  });
  window.setTimeout = queueMicrotask;
  const conv = await run();
  assert.deepEqual(writes.slice(0, 3), [600, 300, 0]);
  assert.equal(top, 900);
  assert.deepEqual(conv.messages.map(m => m.id), Array.from({ length: 14 }, (_, i) => 'q' + i));
  assert.equal(conv.partial, false);
  writes.length = 0;
  assert.deepEqual((await run()).messages, conv.messages);
  assert.deepEqual(writes, []);
});

test('Gemini waits for slow history even when the loader is stable or replaced, and never caches a stalled result', async () => {
  for (const mode of ['stable', 'replaced', 'stalled']) {
    const { window, run, progress } = fixture(gem, '<section><mat-spinner></mat-spinner>' +
      '<user-query>后问</user-query><model-response>后答</model-response></section>');
    const box = window.document.querySelector('section');
    let spinner = box.firstElementChild, elapsed = 0;
    const rect = () => ({ width: 16, height: 16 });
    spinner.getBoundingClientRect = rect;
    window.setTimeout = (cb, ms) => {
      elapsed += ms;
      if (spinner.isConnected && mode !== 'stalled' && elapsed >= 4200) {
        spinner.remove();
        box.insertAdjacentHTML('afterbegin', '<user-query>前问</user-query><model-response>前答</model-response>');
      } else if (spinner.isConnected && mode !== 'stable') {
        spinner.replaceWith(spinner.cloneNode());
        spinner = box.firstElementChild;
        spinner.getBoundingClientRect = rect;
      }
      queueMicrotask(cb);
    };
    const conv = await run();
    assert.ok(progress.length < 200);
    if (mode === 'stalled') {
      assert.ok(conv.partial);
      assert.match(conv.warnings[0], /仍在加载/);
      spinner.remove();
      const before = progress.length;
      assert.equal((await run()).partial, false);
      assert.ok(progress.length > before);
    } else {
      assert.deepEqual(conv.messages.map(m => m.content), ['前问', '前答', '后问', '后答']);
      assert.equal(conv.partial, false);
    }
  }
});

test('Gemini reuses a complete isolated snapshot across injection and formats until edits, new turns, TTL or options change', async () => {
  const { window, run } = fixture(gem, '<user-query>问题<img alt="样本.png" src="data:image/png;base64,YQ=="></user-query>' +
    '<model-response>回答</model-response>');
  const root = window.document.documentElement;
  const main = window.document.querySelector('main');
  let top = 64, writes = 0, now = 0;
  window.Date.now = () => now;
  window.setTimeout = queueMicrotask;
  Object.defineProperty(root, 'scrollTop', { get: () => top, set(v) { top = v; writes++; } });
  const first = await window.threadPickGemini(identify(gem), () => {});
  delete first.messages[0].media;
  first.messages[0].content = 'mutated';
  window.eval(source('adapters/gemini.js'));
  writes = 0;
  const archived = await window.threadPickGemini(identify(gem), () => {}, undefined, { archive: true });
  assert.equal(writes, 0);
  assert.match(archived.messages[0].content, /问题/);
  assert.equal(archived.messages[0].media[0].name, '样本.png');
  for (const change of [
    () => { main.lastElementChild.textContent = '修改'; },
    () => { main.insertAdjacentHTML('beforeend', '<user-query>新问</user-query>'); },
    () => { now += 60001; },
    () => window.threadPickGemini.clearCache(),
    () => ({ includeThinking: true }),
  ]) {
    writes = 0;
    const conv = await run(change());
    assert.ok(writes > 0);
    assert.equal(conv.messages[1].content, '修改');
    assert.equal(conv.messages.length, main.children.length);
    assert.equal(top, 64);
  }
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

test('Gemini stops after three stable snapshots despite off-topic or persistent busy nodes and snap offsets', async () => {
  for (const minimum of [0, 12]) {
    const { window, run, progress } = fixture(gem, '<section><nav><span role="progressbar"></span></nav>' +
      '<aside aria-busy="true"></aside><div style="opacity:0"><mat-spinner></mat-spinner></div>' +
      '<form><div data-loading="true"></div></form><span aria-hidden="true" class="loading"></span>' +
      '<div role="progressbar" id="empty"></div><user-query>合成问题</user-query>' +
      '<model-response>回答</model-response><mat-progress-spinner></mat-progress-spinner></section>');
    const box = window.document.querySelector('section');
    let top = minimum, elapsed = 0;
    Object.defineProperties(box, {
      clientHeight: { value: 300 }, scrollHeight: { value: 900 },
      scrollTop: { get: () => top, set: value => { top = Math.max(minimum, value); } },
    });
    const rect = () => ({ width: 10, height: 10 });
    window.setTimeout = (cb, ms) => {
      elapsed += ms;
      // Even replacing irrelevant loaders on each render must not reset stability.
      for (const n of box.querySelectorAll('nav span,aside,mat-spinner,form div,.loading,#empty')) {
        n.replaceWith(n.cloneNode());
      }
      for (const n of box.querySelectorAll('nav span,aside,mat-spinner,form div,.loading,mat-progress-spinner')) {
        n.getBoundingClientRect = rect;
      }
      queueMicrotask(cb);
    };
    box.querySelector('mat-progress-spinner').getBoundingClientRect = rect;
    const conv = await run();
    assert.deepEqual([progress.length, elapsed, top, conv.messages.length], [3, 590, minimum, 2]);
    assert.deepEqual(conv.warnings, []);
  }
});

test('Gemini respects loading, the round cap and navigation during reads', async () => {
  const { window, run, progress } = fixture(gem, '<section><div data-message-id="a" data-role="user">Q</div>' +
    '<message-content>A</message-content><span role="progressbar"></span></section>');
  const root = window.document.documentElement;
  root.scrollTop = 27;
  const spinner = window.document.querySelector('[role="progressbar"]');
  spinner.getBoundingClientRect = () => ({ width: 16, height: 16 });
  Object.defineProperty(root, 'scrollHeight', { get: () => 1000 + progress.length });
  window.setTimeout = cb => queueMicrotask(cb);
  const conv = await run();
  assert.equal(progress.length, 200);
  assert.equal(conv.messages.length, 2);
  assert.match(conv.warnings[0], /200 次/);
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
  let requests = 0, attempts = 0, copied = '', pending;
  page.AbortSignal = AbortSignal;
  page.fetch = async url => {
    requests++;
    return json(200, url.endsWith('session') ? { accessToken: 'fixture-token' } : conversation());
  };
  const capture = page.eval('(' + exporter.capture.toString() + ')');
  for (const name of ['dom','tree','upstream','chatgpt']) page.eval(source('adapters/' + name + '.js'));
  const chrome = {
    storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {} } },
    tabs: { sendMessage: async () => null, query: async () => [{ id: 17, url: page.location.href, title: 'Test' }] },
    runtime: { sendMessage: async ({ type, target, tabId, requestId, format, options }) => {
      assert.equal(tabId, 17);
      if (type === 'threadpick-export-status') return pending;
      if (type === 'threadpick-export-copied') { pending = null; return; }
      assert.equal(type, 'threadpick-start-export');
      const data = await capture(target, options.includeThinking, null, null, { ...options, inspectOnly: format === 'inspect' });
      assert.doesNotMatch(JSON.stringify(data), /fixture-token/);
      if (!options.includeThinking) assert.doesNotMatch(JSON.stringify(data), /中间思路/);
      if (format === 'inspect') return { requestId, info: data };
      const users = data.messages.filter(m => m.role === 'user').length;
      pending = { requestId, stats: { users, assistants: data.messages.length - users, rounds: users,
        title: data.title, source: data.source }, text: exporter.report(data, data.messages.length),
        payload: { md: exporter.toMarkdown(data, options) } };
      return pending;
    } },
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
  page.history.replaceState(null, '', chat);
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

test('only structured IDs on the chosen path can initiate a parent request', async () => {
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
    assert.deepEqual(f.calls, ['session', 'C']);
    assert.deepEqual(f.bad, []);
  }
  const inactive = chain('C', null, [['c', '当前']]);
  inactive.mapping.other = { parent: null, message: { author: { role: 'assistant' },
    metadata: { parent_conversation_id: 'B' }, content: { parts: ['旁支'] } } };
  const sibling = mockChain({ C: inactive });
  await sibling.run(trace);
  assert.deepEqual(sibling.calls, ['session', 'C']);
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

test('manual stop at an upstream boundary aborts before sending the next Bearer request', async () => {
  const f = mockChain(upstreamDocs());
  const controller = new AbortController();
  await assert.rejects(f.window.threadPickChatGPT(identify(f.window.location.href), async text => {
    if (text.includes('第 2 层')) controller.abort();
  }, undefined, { ...trace, signal: controller.signal }), { name: 'AbortError' });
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

const mediaDOM = '<user-query><button><img alt="cat.png" src="data:image/png;base64,iVBORw0KGgo="></button></user-query>' +
  '<model-response><code-execution><pre>internal_python()</pre></code-execution>' +
  '<details><summary>代码执行</summary><pre>print(debug)</pre></details>' +
  '<pre><code class="language-python">print(answer)</code></pre><button>复制</button></model-response>' +
  '<user-query><button class="attachment-chip">report.pdf</button></user-query><model-response>答</model-response>' +
  '<user-query>检查一下<span role="button" data-url="/files/table.csv">table.csv</span></user-query>' +
  '<model-response>结果<div data-canvas>const a = 42</div></model-response>';

test('Gemini keeps image-only and file-only prompts, hiding execution traces but not answer code', async () => {
  const { window, run } = fixture(gem, mediaDOM);
  window.setTimeout = queueMicrotask;
  const conv = await run();
  assert.deepEqual(conv.messages.map(m => m.role), ['user','assistant','user','assistant','user','assistant']);
  const [image, answer, pdf, , csv] = conv.messages;
  assert.equal(image.media[0].name, 'cat.png');
  assert.match(image.media[0].src, /^data:image/);
  assert.deepEqual(pdf.attachments, ['report.pdf']);
  assert.deepEqual(csv.attachments, ['table.csv']);
  assert.equal(csv.content, '检查一下');
  assert.match(answer.thinking, /internal_python[\s\S]*print\(debug\)/);
  assert.match(answer.content, /python\nprint\(answer\)/);
  assert.doesNotMatch(toMarkdown(conv), /internal_python|debug|复制|base64/);
  assert.match(toMarkdown(conv, { includeThinking: true }), /internal_python/);
  assert.match(toHTML(conv), /report\.pdf/);
});

test('Gemini retains seven interactive, short, long and media-only prompts without action labels', async () => {
  const short = '可以再给一个具体的例子吗？', long = '一段用来验证换行的合成文本。'.repeat(120);
  const prompts = [
    '<div role="button"><span>' + short + '</span><button>复制</button></div>',
    '<button aria-label="展开"><user-query-content><p>' + long + '</p></user-query-content></button>',
    '<div role="button"><span class="query-text">请核对附件</span>' +
      '<button class="attachment-chip">说明.md</button><button>展开</button></div>',
    '<button><span class="query-text-line">请比较两个结果</span></button>',
    '<button class="attachment-chip">示例.zip</button>',
    '<button><img alt="样本.png" src="data:image/png;base64,YQ=="></button>',
    '常规提问',
  ];
  const { window, run } = fixture(gem, prompts.map((prompt, i) =>
    '<user-query>' + prompt + '<span role="button">编辑</span><button>朗读</button><button>更多</button>' +
    '</user-query><model-response>回答' + i + '</model-response>').join(''));
  window.setTimeout = queueMicrotask;
  const conv = await run();
  assert.deepEqual(conv.warnings, []);
  assert.deepEqual(conv.messages.map(m => m.role), prompts.flatMap(() => ['user', 'assistant']));
  const users = conv.messages.filter(m => m.role === 'user');
  assert.deepEqual(users.map(m => m.content), [short, long, '请核对附件', '请比较两个结果', '', '〔图片 · 样本.png〕', '常规提问']);
  assert.deepEqual(users[2].attachments, ['说明.md']);
  assert.deepEqual(users[4].attachments, ['示例.zip']);
  assert.equal(users[5].media[0].kind, 'image');
  assert.doesNotMatch(toMarkdown(conv), /复制|编辑|展开|朗读|更多/);
});

test('Gemini recovers nine early user prompts from unfamiliar wrappers without hidden or action text', async () => {
  const prompts = Array.from({ length: 9 }, (_, i) => '请进一步说明合成问题' + i);
  const { window, run } = fixture(gem, prompts.map((text, i) =>
    '<user-query><custom-query role="toolbar"><x-expand role="button"><span>' + text + '</span></x-expand>' +
    '<span style="display:none">隐藏文字</span><span aria-hidden="true">隐藏说明</span>' +
    '<svg><title>图标</title></svg><button aria-label="复制">操作</button><button>编辑</button>' +
    '</custom-query></user-query><model-response>答' + i + '</model-response>').join('') +
    '<user-query><div role="button">请帮我分析这个文件 sample.pdf</div></user-query>' +
    '<user-query><div role="button"><span class="query-text">短追问</span><span>展开</span></div></user-query>');
  window.setTimeout = queueMicrotask;
  const before = window.document.querySelector('main').innerHTML;
  const conv = await run();
  assert.deepEqual(conv.messages.filter(m => m.role === 'user').map(m => m.content),
    [...prompts, '请帮我分析这个文件 sample.pdf', '短追问']);
  assert.equal(window.document.querySelector('main').innerHTML, before);
  assert.deepEqual(conv.warnings, []);
  assert.doesNotMatch(toMarkdown(conv), /操作|编辑|隐藏|展开|图标/);
});

test('Gemini fallback cannot resurrect hidden messages, controls or signed links', async () => {
  const { window, run } = fixture(gem, '<user-query><button aria-label="复制">复制</button><span hidden>hidden-only</span></user-query>' +
    '<user-query><div role="toolbar"><a href="https://example.org/?token=omit">https://example.org/?token=omit</a></div></user-query>' +
    '<model-response>回答</model-response>');
  window.setTimeout = queueMicrotask;
  const conv = await run();
  assert.deepEqual(conv.messages.map(m => m.content), ['〔临时链接〕', '回答']);
  assert.match(conv.warnings[0], /未加载/);
});

test('Gemini trims pasted headings while preserving literal fenced code in Markdown and print HTML', async () => {
  const lines = ['  ## 标题   ', '   ### 小节 ', '  ~~~js ', '  if (x &lt; y) {', '    run()', '  }', '  ~~~ '];
  const { window, run } = fixture(gem, '<user-query>' + lines.map(s =>
    '<p class="query-text-line">' + s + '</p>').join('') + '</user-query>');
  window.setTimeout = queueMicrotask;
  const conv = await run();
  assert.equal(conv.messages[0].content, '## 标题\n### 小节\n~~~js\n  if (x < y) {\n    run()\n  }\n~~~');
  conv.messages.push({ id: 'raw', role: 'user', content: '  ## 原始标题\n   ### 原始小节' });
  const doc = new JSDOM(toHTML(conv)).window.document;
  assert.deepEqual(Array.from(doc.querySelectorAll('article h3'), n => n.textContent),
    ['标题', '小节', '原始标题', '原始小节']);
  assert.equal(doc.querySelector('pre code').textContent, '  if (x < y) {\n    run()\n  }');
});

test('Gemini pasted lines preserve indentation, blank code lines, tables and attachment previews', async () => {
  const lines = ['```js', 'if (ok) {', '  run()', '}', '```', '~~~py', 'one', '', '', 'two', '~~~',
    '| 左 | 右 |', '|---|---|', '| 1 | 2 |'];
  for (const tag of ['p', 'div class="query-text-line"']) {
    const { window, run } = fixture(gem, '<user-query><div class="query-text" role="button">' +
      lines.map(s => '<' + tag + '>' + s + '</' + tag.split(' ')[0] + '>').join('\n  ') +
      '</div></user-query><user-query><button class="attachment-chip">附件.zip</button></user-query>');
    window.setTimeout = queueMicrotask;
    const conv = await run();
    assert.equal(conv.messages[0].content, lines.join('\n'));
    conv.messages.push({ id: 'asset', role: 'user', content: '  ', assets: [{ name: '示例.pdf', path: 'assets/01_示例.pdf' }] });
    const doc = new JSDOM(toHTML(conv)).window.document;
    assert.equal(doc.querySelectorAll('article.user').length, 3);
    assert.equal(doc.querySelector('pre code').textContent, 'if (ok) {\n  run()\n}');
    assert.equal(doc.querySelector('.file-overview table tbody td').textContent, '示例.pdf');
    assert.equal(doc.querySelector('article.user table tbody td').textContent, '1');
    assert.equal(doc.querySelector('nav a[href="#m1"]').textContent, '2 · 用户 · 附件：附件.zip');
    assert.equal(doc.querySelector('nav a[href="#m2"]').textContent, '3 · 用户 · 附件：示例.pdf');
  }
});

test('bare URLs stay plain while named links and signed URL redaction survive', async () => {
  const { window, run } = fixture(gem, '<user-query><a href="https://example.org/"> https://example.org/ </a> ' +
    '<a href="https://example.org/path/">example.org/path</a> <a href="https://example.org/path.pdf">example.org/path.pdf</a> ' +
    '<a href="https://example.org">示例</a> ' +
    '<a href="https://example.org/?token=omit">https://example.org/?token=omit</a></user-query>');
  window.setTimeout = queueMicrotask;
  assert.equal((await run()).messages[0].content,
    'https://example.org/ example.org/path example.org/path.pdf [示例](https://example.org/) 〔临时链接〕');
});

test('Gemini loads all 220 turns over 55 prepends and waits for three stable top rounds', async () => {
  const { window, run, progress } = fixture(gem, '<section></section>');
  const box = window.document.querySelector('section');
  let top = 420, first = 221, loads = 0;
  function prepend(n) {
    let html = '';
    for (let i = first - n; i < first; i++) {
      html += `<user-query>问${i}</user-query><model-response>答${i}</model-response>`;
    }
    first -= n;
    box.insertAdjacentHTML('afterbegin', html);
  }
  prepend(3);
  Object.defineProperties(box, {
    clientHeight: { value: 200 },
    scrollHeight: { get: () => box.children.length * 50 },
    scrollTop: { get: () => top, set(value) {
      top = value;
      if (!top && first > 1) { loads++; prepend(Math.min(first - 1, 4)); }
    } },
  });
  window.setTimeout = queueMicrotask;
  const conv = await run();
  assert.equal(loads, 55);
  assert.equal(progress.length, 58);
  assert.equal(top, 420);
  assert.deepEqual(conv.warnings, []);
  assert.deepEqual(conv.messages.map(m => m.content),
    Array.from({ length: 220 }, (_, i) => ['问' + (i+1), '答' + (i+1)]).flat());
});

test('Gemini abort interrupts the wait, restores the viewport and enforces a wall clock deadline', async () => {
  const { window, run } = fixture(gem, '<user-query>question</user-query>');
  const root = window.document.documentElement;
  root.scrollTop = 128;
  const ctrl = new AbortController();
  const result = run({ signal: ctrl.signal });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(root.scrollTop, 0);
  ctrl.abort();
  await assert.rejects(result, { name: 'AbortError' });
  assert.equal(root.scrollTop, 128);
  let now = 0;
  window.Date.now = () => now;
  window.setTimeout = cb => { now += 181000; cb(); };
  assert.match((await run()).warnings[0], /180 秒/);
});

function unzipStored(bytes, id = 'test') {
  const files = new Map();
  let i = 0;
  while (bytes.readUInt32LE(i) === 0x04034b50) {
    assert.equal(bytes.readUInt16LE(i + 8), 0);
    const size = bytes.readUInt32LE(i + 18);
    const start = i + 30 + bytes.readUInt16LE(i + 26);
    const name = bytes.toString('utf8', i + 30, start);
    assert.ok(name.split('/')[0].endsWith('-' + id));
    files.set(name.slice(name.indexOf('/') + 1), bytes.subarray(start, start + size));
    i = start + size;
  }
  assert.equal(bytes.readUInt32LE(i), 0x02014b50);
  return files;
}

test('ZIP sets UTF-8 in both headers for every Chinese directory and filename', async () => {
  const { window, run } = fixture(gem, '<user-query><a download="中文笔记.md" href="data:text/plain,test">中文笔记.md</a></user-query>');
  window.setTimeout = queueMicrotask;
  const conv = await run();
  conv.title = '测试会话';
  const bytes = Buffer.from(await (await archive(conv)).arrayBuffer());
  const end = bytes.length - 22;
  assert.equal(bytes.readUInt32LE(end), 0x06054b50);
  let dir = bytes.readUInt32LE(end + 16);
  const names = [];
  for (let i = 0; i < bytes.readUInt16LE(end + 10); i++) {
    assert.equal(bytes.readUInt32LE(dir), 0x02014b50);
    const local = bytes.readUInt32LE(dir + 42);
    assert.equal(bytes.readUInt32LE(local), 0x04034b50);
    assert.equal(bytes.readUInt16LE(local + 6) & 0x0800, 0x0800);
    assert.equal(bytes.readUInt16LE(dir + 8) & 0x0800, 0x0800);
    const len = bytes.readUInt16LE(dir + 28);
    const name = bytes.toString('utf8', dir + 46, dir + 46 + len);
    assert.equal(bytes.toString('utf8', local + 30, local + 30 + bytes.readUInt16LE(local + 26)), name);
    names.push(name);
    dir += 46 + len + bytes.readUInt16LE(dir + 30) + bytes.readUInt16LE(dir + 32);
  }
  assert.equal(dir, end);
  assert.deepEqual(names, ['conversation.md', 'conversation.html', 'manifest.json', 'assets/01_中文笔记.md']
    .map(path => '测试会话-test/' + path));
});

test('ZIP keeps every missing chip in manifest and summarizes repeated causes for the progress pill', async t => {
  const names = Array.from({ length: 11 }, (_, i) => '合成 附件' + i + ['.zip', '.pdf', '.md'][i % 3]);
  const { window, run } = fixture(gem, '<user-query>' +
    names.map(name => '<button class="attachment-chip">' + name + '</button>').join('') +
    '<a download="a.pdf" href="/files/a">a.pdf</a><a download="b.pdf" href="/files/b">b.pdf</a></user-query>');
  window.setTimeout = queueMicrotask;
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 403 }));
  const conv = await run();
  const files = unzipStored(Buffer.from(await (await archive(conv)).arrayBuffer()));
  const manifest = JSON.parse(files.get('manifest.json'));
  assert.deepEqual(manifest.failed, [...names.map(name => ({ name, reason: '没有可读取的文件地址' })),
    ...['a.pdf', 'b.pdf'].map(name => ({ name, reason: 'HTTP 403' }))]);
  assert.deepEqual(conv.warnings, ['另有 11 个附件无页面直链，已保留文件名占位（详见 manifest.json）', '未取回 2 个附件（HTTP 403）']);
  assert.deepEqual(manifest.warnings, conv.warnings);
  const report = exporter.report(conv, 1);
  assert.equal(report.split('\n').length, 3);
  assert.doesNotMatch(report, /合成 附件|没有可读取/);
  for (const name of names) assert.ok(files.get('conversation.md').toString().includes(name));
});

test('ZIP preserves local assets, Canvas, hashes and failed placeholders without fetching remote URLs', async t => {
  const { window, run } = fixture(gem, mediaDOM +
    '<user-query><button><img alt="expired" src="https://other.invalid/file?sig=PRIVATE"></button>' +
    '<a download="bad.pdf" href="/files/expired?sig=PRIVATE">bad.pdf</a>' +
    '<a download="large.zip" href="/files/large">large.zip</a>' +
    '<a download="auth.txt" href="/api/auth/session">auth.txt</a></user-query>');
  window.setTimeout = queueMicrotask;
  const conv = await run();
  const original = fetch;
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (url.startsWith('data:')) return original(url, opts);
    calls.push([url, opts.mode, opts.redirect, opts.headers]);
    if (url.includes('expired')) return new Response('expired', { status: 403 });
    if (url.includes('large')) return new Response('data', { headers: { 'content-length': 16 * 1024 * 1024 } });
    return new Response('a,b');
  });
  const blob = await archive(conv);
  assert.equal(calls.length, 3);
  for (const [url, mode, redirect, headers] of calls) {
    assert.equal(new URL(url).origin, new URL(gem).origin);
    assert.deepEqual([mode, redirect, headers], ['same-origin','error',undefined]);
  }
  const files = unzipStored(Buffer.from(await blob.arrayBuffer()));
  const manifest = JSON.parse(files.get('manifest.json'));
  assert.equal(manifest.failed.length, 5);
  assert.equal(conv.warnings.length, 5);
  assert.match(conv.warnings.join(' '), /15 MiB/);
  assert.equal(files.get('assets/03_Canvas.txt').toString(), 'const a = 42');
  assert.equal(files.get('assets/02_table.csv').toString(), 'a,b');
  assert.equal(files.get('assets/01_cat.png').toString('base64'), 'iVBORw0KGgo=');
  assert.match(files.get('conversation.md').toString(), /!\[cat\.png\]\(assets\/01_cat\.png\)/);
  assert.match(files.get('conversation.md').toString(), /report\.pdf/);
  assert.match(files.get('conversation.html').toString(), /src="assets\/01_cat.png"/);
  assert.match(files.get('conversation.html').toString(), /href="assets\/03_Canvas.txt"/);
  assert.doesNotMatch(Buffer.concat([...files.values()]).toString(), /PRIVATE|internal_python|base64/);
  assert.equal(manifest.files.length, files.size - 1);
  for (const { path, size, sha256 } of manifest.files) {
    const bytes = files.get(path);
    assert.equal(bytes.length, size);
    assert.equal(Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex'), sha256);
  }
});

const library = id => 'https://chatgpt.com/library?file_id=' + id;
async function libraryFixture(rows, respond, zip = true) {
  const { window, run } = fixture(chat);
  const mapping = { root: { parent: null } }, calls = [];
  let parent = 'root', fileFetch;
  for (const [i, [role, parts, metadata, extra]] of rows.entries()) {
    const id = 'm' + i;
    mapping[id] = { parent, message: { id, author: { role }, content: { parts }, metadata, ...extra } };
    parent = id;
  }
  window.fetch = async (raw, init) => {
    const url = new URL(raw);
    if (url.pathname === '/api/auth/session') return json(200, { accessToken: 'fixture', account: { id: 'team-demo' } });
    if (url.pathname === '/backend-api/conversation/demo') {
      return json(200, { id: 'demo', title: '  Sample\n  Title\r\n ', mapping, current_node: parent });
    }
    calls.push({ url, init });
    return respond(url, init);
  };
  const conv = await run({ archive: zip, bindFileFetch: fn => { fileFetch = fn; } });
  const pack = async (selected = conv, options = {}) => {
    const bytes = Buffer.from(await (await archive(selected, { fileFetch, ...options })).arrayBuffer());
    const files = unzipStored(bytes, 'demo');
    return { bytes, files, manifest: JSON.parse(files.get('manifest.json')),
      md: files.get('conversation.md').toString(), html: files.get('conversation.html').toString() };
  };
  return { conv, calls, pack };
}

test('Library deduplicates string references and literal image pointers after precise selection', async () => {
  const url = library('libfile_sample');
  const { conv, calls, pack } = await libraryFixture([
    ['user', [library('libfile_omitted')]],
    ['assistant', ['下载 ' + url + '.'], { content_references: [url] }],
    ['user', ['skip-this-row']],
    ['assistant', [{ image_asset_pointer: 'file-service://libfile_sample', name: 'sample.png' }]],
  ], () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'image/png' } }));
  assert.equal(conv.messages[1].fileRefs.length, 1);
  assert.ok(conv.messages[1].content.endsWith(').'));
  const { manifest, md, html, bytes } = await pack(filterConversation(conv,
    { selectedIndices: [1, 3], preserveOriginalNumbers: true }));
  assert.deepEqual(calls.map(c => c.url.pathname), ['/backend-api/files/libfile_sample/download']);
  assert.deepEqual(manifest.files[2].messageIndices, [2, 4]);
  assert.match(md, /#002、#004/);
  assert.match(html, /#002、#004/);
  assert.doesNotMatch(bytes.toString(), /libfile_omitted|skip-this-row/);
});

test('Library selection resolves a DOM file chip without fetching or scrolling through the conversation', async () => {
  const url = library('libfile_selected');
  const { window, run } = fixture(chat, '<div data-turn="assistant">&lt;card&gt;{#each data}raw{/each}&lt;/card&gt;' +
    '<a href="' + url + '">demo.txt</a></div>');
  const snapshot = () => ({ source: 'dom', title: 'DOM\nSample', warnings: [], issues: [], notes: [],
    messages: window.threadPickDOM.readMessages(window.document, '[data-turn]', new Set()) });
  let fileFetch;
  const calls = [];
  window.fetch = async (raw, init) => {
    const path = new URL(raw).pathname;
    calls.push(path);
    if (path === '/api/auth/session') return json(200, { accessToken: 'synthetic' });
    assert.equal(init.headers.Authorization, 'Bearer synthetic');
    return new Response('offline text');
  };
  const plain = await run({ snapshot: snapshot() });
  assert.match(plain.messages[0].content, /交互卡片/);
  assert.ok(toMarkdown(plain).includes('[demo.txt](' + url + ')'));
  assert.deepEqual(calls, []);
  const conv = await run({ archive: true, snapshot: snapshot(), bindFileFetch: fn => { fileFetch = fn; } });
  const files = unzipStored(Buffer.from(await (await archive(conv, { fileFetch })).arrayBuffer()), 'demo');
  assert.deepEqual(calls, ['/api/auth/session', '/backend-api/files/libfile_selected/download']);
  assert.equal(files.get('assets/01_demo.txt').toString(), 'offline text');
  assert.equal(conv.title, 'DOM Sample');
});

test('Library ZIP recovers 71 distinct HTTP 200 envelopes using the conversation route and signed content', async () => {
  const links = Array.from({ length: 71 }, (_, i) => '[sample' + i + '.zip](' + library('libfile_demo_' + i) + ')');
  const { calls, pack } = await libraryFixture([
    ['assistant', [links.join('\n')]], ['assistant', [links[0]]],
  ], (u, init) => {
    if (u.pathname === '/backend-api/estuary/content') {
      assert.equal(init.headers, undefined);
      assert.equal(init.credentials, 'same-origin');
      return new Response(new Uint8Array([80, 75, 3, Number(u.searchParams.get('id'))]),
        { headers: { 'Content-Type': 'application/zip' } });
    }
    if (u.pathname.endsWith('/download')) return json(200, { download_url: null, debug: 'omit' });
    assert.equal(u.searchParams.get('conversation_id'), 'demo');
    assert.equal(u.searchParams.get('inline'), 'false');
    assert.equal(init.headers.Authorization, 'Bearer fixture');
    const i = u.pathname.split('_').at(-1);
    return json(200, { data: { file: { downloadUrl: '/backend-api/estuary/content?id=' + i + '&sig=omit' } } });
  });
  const { manifest, files, md, html } = await pack();
  assert.equal(calls.length, 1 + 71 * 2);
  const counts = { total: 71, downloaded: 71, failed: 0, successRate: 100 };
  assert.deepEqual(manifest.downloadStats, { ...counts, noAddress: 0, library: counts });
  assert.equal(manifest.failed.length, 0);
  assert.deepEqual(manifest.files[2].messageIndices, [1, 2]);
  assert.equal(manifest.files.length, 73);
  manifest.files.slice(2).forEach((f, i) => assert.equal(files.get(f.path)[3], i));
  for (const doc of [md, html]) assert.ok(doc.includes('附件已打包 71 / 71（100%）') && doc.includes('Library 71 / 71'));
  const raw = files.get(manifest.downloadDiagnostics.path);
  assert.equal(manifest.downloadDiagnostics.sha256, Buffer.from(await crypto.subtle.digest('SHA-256', raw)).toString('hex'));
  assert.doesNotMatch(raw.toString(), /libfile_|sample|fixture|demo|omit|https?:|sig=|debug|Bearer|chatgpt/i);
  const trace = JSON.parse(raw);
  assert.deepEqual(trace.stats, manifest.downloadStats);
  assert.equal(trace.files.length, 71);
  assert.deepEqual(trace.files[0].attempts.map(a => [a.endpoint, a.status, a.outcome]),
    [['file', 200, '文件下载地址为空'], ['conversation-file', 200, 'url'], ['content', 200, 'bytes']]);
});

test('Library diagnostics separate application errors, malformed JSON and blocked addresses without response data', async () => {
  for (const [response, reason] of [
    [() => json(200, { success: false, error: 'private-value', download_url: '/files/omit' }), '下载接口返回错误状态'],
    [() => json(200, { 'private-key': 'private-value', data: { message: 'private-message' } }), '未返回文件下载地址'],
    [() => new Response('{"private-key":', { headers: { 'Content-Type': 'application/private-type' } }), '文件元数据 JSON 不完整'],
    [() => json(200, { result: { url: '/private-path?sig=private-value' } }), '非资源地址'],
    [() => json(200, { download_url: 'https://files.oaiusercontent.com.evil.invalid/private-value' }), '跨域或不支持的地址'],
  ]) {
    const { calls, pack } = await libraryFixture([['assistant', ['[sample.sh](' + library('libfile_demo') + ')']]], response);
    const { manifest, files, bytes } = await pack();
    assert.equal(manifest.failed[0].reason, reason);
    assert.equal(manifest.downloadStats.library.failed, 1);
    assert.equal(manifest.downloadStats.successRate, 0);
    assert.equal(manifest.files.length, 2);
    assert.equal(calls.length, 3);
    assert.ok(calls.every(c => c.url.pathname.startsWith('/backend-api/files/')));
    const raw = files.get('download-diagnostics.json').toString();
    assert.doesNotMatch(raw, /sample|demo|libfile|chatgpt|fixture|https?:|sig=/i);
    assert.doesNotMatch(bytes.toString(), /private-|evil\.invalid/);
    const attempts = JSON.parse(raw).files[0].attempts;
    assert.equal(attempts.filter(a => a.status === 200).length, 3);
    assert.ok(attempts.some(a => a.outcome === reason));
  }
});

test('Library ZIP uses only explicit backing IDs and de-duplicates a referenced upload across turns', async () => {
  const { calls, pack } = await libraryFixture([
    ['assistant', ['[sheet.xlsx](' + library('libfile_sheet') + ')']],
    ['user', ['Q'], { attachments: [{ id: 'file_backing', name: 'sheet.xlsx' }] }],
    ['assistant', ['A'], { content_references: [{ name: 'sheet.xlsx', library_file_id: 'libfile_sheet', file_id: 'file_backing' }] }],
    ['user', ['Q'], { attachments: [{ name: 'sheet.xlsx' }] }],
  ], u => u.pathname === '/backend-api/files/file_backing/download' ?
    json(200, { result: { links: { download: { href: '/files/demo' } } } }) : new Response('sheet', {
      headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
    }));
  const { manifest, html } = await pack();
  assert.deepEqual(calls.map(c => c.url.pathname), ['/backend-api/files/file_backing/download', '/files/demo']);
  assert.equal(manifest.files.length, 3);
  assert.equal(manifest.files[2].fileId, 'libfile_sheet');
  assert.deepEqual(manifest.files[2].messageIndices, [1, 2, 3]);
  assert.equal(manifest.failed.length, 1);
  assert.equal(manifest.failed[0].name, 'sheet.xlsx');
  assert.equal(manifest.failed[0].possibleDuplicateOfMessage, 3);
  assert.equal(manifest.downloadStats.noAddress, 1);
  assert.equal(manifest.downloadStats.successRate, 50);
  assert.equal(manifest.partial, false);
  assert.equal(new JSDOM(html).window.document.querySelectorAll('.file-overview tbody tr').length, 1);
});

test('Library ZIP follows a returned file_id once and preserves content failures over later metadata errors', async () => {
  const { pack, calls } = await libraryFixture([['assistant', [library('libfile_demo')]]], u => {
    if (u.pathname.includes('libfile_')) return json(200, { data: { file_id: 'file_generated' } });
    if (u.pathname.endsWith('/download')) return json(200, { signed_url: '/files/demo' });
    if (u.pathname === '/files/demo') return json(404, { detail: 'omit' });
    return json(200, { file_id: 'file_unrelated' });
  });
  const { manifest, files } = await pack();
  assert.equal(manifest.failed[0].status, 404);
  assert.equal(manifest.failed[0].reason, 'HTTP 404');
  assert.ok(!calls.some(c => c.url.pathname.includes('unrelated')));
  assert.ok(JSON.parse(files.get('download-diagnostics.json')).files[0].attempts.some(a => a.outcome === 'file-id'));
});

test('Library ZIP stops metadata requests after rate limiting while accounting for every unique file', async () => {
  const { calls, pack } = await libraryFixture([['assistant', [[library('libfile_one'), library('libfile_two')].join('\n')]]],
    () => json(429, { detail: 'omit' }));
  const { manifest, files } = await pack();
  assert.equal(calls.length, 1);
  assert.equal(manifest.failed.length, 2);
  assert.equal(manifest.downloadStats.library.failed, 2);
  assert.equal(JSON.parse(files.get('download-diagnostics.json')).files[1].attempts[0].outcome, 'skipped');
});

test('ChatGPT ZIP pairs sediment pointers with named PNG files and suppresses unresolved generic previews', async () => {
  const image = asset_pointer => ({ content_type: 'image_asset_pointer', asset_pointer });
  const { pack, calls } = await libraryFixture([
    ['user', [image('sediment://file_image')], { attachments: [{ id: 'file_image', name: 'sample.png' }] }],
    ['user', [image('opaque-preview')], { attachments: [{ name: 'preview.png', id: 'opaque-upload' }] }],
  ], () => new Response('image', { headers: { 'content-type': 'image/png' } }));
  const { manifest } = await pack();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.pathname, '/backend-api/files/file_image/download');
  assert.equal(manifest.files[2].name, 'sample.png');
  assert.deepEqual(manifest.failed.map(f => f.name), ['preview.png']);
  assert.equal(manifest.downloadStats.total, 2);
  assert.equal(manifest.downloadStats.failed, manifest.failed.length);
  assert.match(manifest.notes[0], /另有 1 个附件/);
});

test('Library ZIP accepts wrapped file URLs but rejects disguised JSON at the content step', async () => {
  for (const data of ['/files/demo', { download_url: { url: '/files/demo' } }]) {
    const { pack } = await libraryFixture([['assistant', ['[sample.zip](' + library('libfile_demo') + ')']]],
      u => u.pathname === '/files/demo' ? new Response('{"status":"error","message":"omit"}',
        { headers: { 'content-type': 'application/octet-stream' } }) : json(200, { data }));
    const { files, bytes, manifest } = await pack();
    assert.equal(manifest.failed[0].reason, '响应不是可用文件');
    assert.equal(manifest.downloadStats.downloaded, 0);
    assert.equal(JSON.parse(files.get('download-diagnostics.json')).files[0].attempts[1].endpoint, 'content');
    assert.doesNotMatch(bytes.toString(), /omit/);
  }
});

test('Library merges absolute, relative, citation and structured links, preserving filtered message numbers', async () => {
  const url = library('libfile_demo');
  const { conv, calls } = await libraryFixture([
    ['user', ['Q']],
    ['assistant', ['[report.zip](/library?file_id=libfile_demo)'], { content_references: [{ items: [{ url }] }] }],
    ['user', [url]],
    ['assistant', ['A'], { citations: [{ file_id: 'libfile_demo', filename: 'report.zip' }] }],
  ], undefined, false);
  assert.equal(conv.title, 'Sample Title');
  assert.equal(calls.length, 0);
  assert.equal(conv.messages[1].fileRefs.length, 1);
  const md = exporter.toMarkdown(conv, { indexed: true });
  assert.ok(md.indexOf('## 会话文件与附件总览') < md.indexOf('## 001'));
  assert.match(md, /#002、#003、#004/);
  assert.ok(md.includes('[report.zip](' + url + ')'));
  assert.ok(readExport(md).rows[1].text.includes(url));
  const doc = new JSDOM(toHTML(conv)).window.document;
  assert.equal(doc.querySelectorAll('.file-overview tbody tr').length, 1);
  assert.equal(doc.querySelector('.file-overview a').href, url);
  assert.equal(doc.querySelectorAll('article a').length, 3);
  const subset = exporter.toMarkdown(filterConversation(conv, { startRound: 2, assistantOnly: true }));
  assert.match(subset, /#001/);
  assert.doesNotMatch(subset, /#002|#003|#004/);
});

test('Library ZIP resolves one authenticated metadata response, writes original bytes and dual links and hashes', async () => {
  const url = library('libfile_demo');
  const { calls, conv, pack } = await libraryFixture([
    ['assistant', ['[report.zip](' + url + ')']],
    ['user', ['Q']],
    ['assistant', ['A'], { content_references: [{ file_id: 'libfile_demo', name: 'report.zip' }] }],
  ], u => u.pathname.startsWith('/backend-api/') ?
    json(200, { download_url: 'https://files.oaiusercontent.com/test?sig=temporary-only' }) :
    new Response(new Uint8Array([80, 75, 3, 4]), { headers: { 'Content-Type': 'application/zip' } }));
  assert.doesNotMatch(JSON.stringify(conv), /Bearer|team-demo|fixture/);
  const { manifest, files, bytes, md, html } = await pack();
  assert.deepEqual(calls.map(c => c.url.pathname), ['/backend-api/files/libfile_demo/download', '/test']);
  assert.equal(calls[0].init.headers.Authorization, 'Bearer fixture');
  assert.equal(calls[0].init.headers['ChatGPT-Account-Id'], 'team-demo');
  assert.equal(calls[0].init.credentials, 'same-origin');
  assert.equal(calls[1].init.credentials, 'omit');
  assert.equal(calls[1].init.mode, 'cors');
  assert.equal(calls[1].init.headers, undefined);
  for (const { init } of calls) assert.deepEqual([init.redirect, init.cache, init.referrerPolicy], ['error', 'no-store', 'no-referrer']);
  assert.ok(bytes.includes('Sample_Title-demo/conversation.md'));
  assert.doesNotMatch(bytes.toString(), /Bearer|team-demo|fixture|temporary-only|oaiusercontent/);
  assert.equal(manifest.failed.length, 0);
  assert.equal(manifest.files.length, 3);
  const file = manifest.files[2];
  assert.deepEqual(file.messageIndices, [1, 3]);
  assert.equal(file.fileId, 'libfile_demo');
  assert.equal(file.sourceUrl, url);
  assert.equal(file.size, 4);
  assert.deepEqual([...files.get(file.path)], [80, 75, 3, 4]);
  assert.equal(file.sha256, Buffer.from(await crypto.subtle.digest('SHA-256', files.get(file.path))).toString('hex'));
  assert.ok(md.includes('[report.zip](' + file.path + ')（[在线原链](' + url + ')）'));
  assert.ok(readExport(md).rows[0].text.includes(file.path));
  const doc = new JSDOM(html).window.document;
  for (const selector of ['.file-overview', 'article.assistant']) {
    const links = [...doc.querySelector(selector).querySelectorAll('a')].map(a => a.getAttribute('href'));
    assert.deepEqual(links, [file.path, url]);
  }
});

test('Library prefers later direct metadata, resolves image pointers via fallback and separates duplicate names', async () => {
  const { calls, pack } = await libraryFixture([
    ['assistant', ['[a.png](' + library('libfile_img') + ')']],
    ['assistant', ['A'], { attachments: [{ name: 'a.png', id: 'libfile_img', download_url: '/files/a?token=direct-only' }] }],
    ['user', [{ content_type: 'image_asset_pointer', asset_pointer: 'file-service://file-image' }],
      { attachments: [{ name: 'a.png', file_id: 'file-image' }] }],
  ], u => u.pathname.endsWith('/download') ? json(404, {}) :
    u.pathname.endsWith('/file-image') ? json(200, { download_url: '/files/b' }) :
      new Response('img', { headers: { 'content-type': 'image/png' } }));
  const { manifest, bytes } = await pack();
  assert.deepEqual(calls.map(c => c.url.pathname), ['/files/a', '/backend-api/files/file-image/download',
    '/backend-api/files/download/file-image', '/files/b']);
  assert.doesNotMatch(bytes.toString(), /direct-only|file-service/);
  assert.deepEqual(manifest.files.slice(2).map(f => f.path), ['assets/01_a.png', 'assets/02_a.png']);
  assert.deepEqual(manifest.files.slice(2).map(f => f.messageIndices), [[1, 2], [3]]);
});

test('Library failures reject HTML, HTTP errors, empty streams and untrusted destinations with original links intact', async () => {
  for (const mode of ['html','disguised','empty','404','foreign','session']) {
    const url = library('libfile_demo');
    const { calls, pack } = await libraryFixture([['assistant', ['[sample.sh](' + url + ')']]], () => {
      if (mode === '404') return json(404, { detail: 'omit' });
      if (mode === 'foreign' || mode === 'session') return json(200, {
        download_url: mode === 'foreign' ? 'https://example.invalid/omit' : '/api/auth/session',
      });
      return new Response(mode === 'empty' ? '' : '  <!doctype html><html>omit</html>',
        { headers: { 'Content-Type': mode === 'html' ? 'text/html' : 'application/octet-stream' } });
    });
    const { manifest, md, html, bytes } = await pack();
    assert.equal(manifest.files.length, 2);
    assert.equal(manifest.failed.length, 1);
    const failed = manifest.failed[0];
    assert.equal(failed.fileId, 'libfile_demo');
    assert.equal(failed.name, 'sample.sh');
    assert.equal(failed.url, url);
    assert.ok(failed.reason);
    if (mode === '404') assert.equal(failed.status, 404);
    assert.equal(manifest.partial, true);
    assert.ok(calls.every(c => c.url.pathname.startsWith('/backend-api/files/')));
    for (const text of [md, html]) {
      assert.ok(text.includes(url));
      assert.match(text, /〔未离线打包〕/);
    }
    assert.doesNotMatch(bytes.toString(), /omit|example\.invalid/);
  }
});

test('Library tool descriptors resolve interpreter files without disclosing tool content or hidden nodes', async () => {
  const { pack, calls } = await libraryFixture([
    ['user', ['Q']],
    ['tool', ['omit execution'], { files: [{ sandbox_path: '/mnt/data/demo.sh', name: 'demo.sh' }] }],
    ['tool', ['omit'], { is_hidden: true, files: [{ file_id: 'libfile_hidden' }] }],
    ['assistant', ['[demo.sh](sandbox:/mnt/data/demo.sh)']],
  ], u => u.pathname.endsWith('/interpreter/download') ? json(200, { download_url: '/files/demo' }) : new Response('sample'));
  const { files, bytes, manifest } = await pack();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url.searchParams.get('sandbox_path'), 'sandbox:/mnt/data/demo.sh');
  assert.equal(calls[0].url.searchParams.get('conversation_id'), 'demo');
  assert.equal(calls[0].url.searchParams.get('message_id'), 'm1');
  assert.equal(files.get('assets/01_demo.sh').toString(), 'sample');
  assert.deepEqual(manifest.files[2].messageIndices, [2]);
  assert.doesNotMatch(bytes.toString(), /omit|libfile_hidden/);
});

test('Library refuses stale credentials, propagates cancellation and never fetches filtered files', async () => {
  const rows = [
    ['user', ['Q']], ['assistant', [library('libfile_first')]],
    ['user', ['Q2']], ['assistant', [library('libfile_second')]],
  ];
  const { conv, calls, pack } = await libraryFixture(rows, () => json(403, { detail: 'omit' }));
  const { manifest, bytes } = await pack(filterConversation(conv, { startRound: 2 }));
  assert.equal(calls.length, 1);
  assert.deepEqual(manifest.failed[0].messageIndices, [2]);
  assert.equal(manifest.failed[0].status, 403);
  assert.doesNotMatch(bytes.toString(), /libfile_first|omit/);
  const controller = new AbortController();
  const task = await libraryFixture(rows, (_, init) => {
    controller.abort();
    assert.ok(init.signal.aborted);
    throw new DOMException('stopped', 'AbortError');
  });
  await assert.rejects(task.pack(task.conv, { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(task.calls.length, 1);
});

test('Library bare links use the returned filename and exclude signed query parameters from every entry', async () => {
  const { pack, conv } = await libraryFixture([['assistant', [library('libfile_demo') + '&token=omit']]], u =>
    u.pathname.startsWith('/backend-api/') ? json(200, { file_name: 'sample_1.sh', download_url: '/files/demo?sig=omit' }) :
      new Response('local'));
  assert.doesNotMatch(toMarkdown(conv), /omit/);
  const { manifest, bytes, md } = await pack();
  assert.equal(manifest.files[2].name, 'sample_1.sh');
  assert.ok(md.includes('[sample_1.sh](assets/01_sample_1.sh)'));
  assert.doesNotMatch(bytes.toString(), /omit|sig=/);
});

test('Library and card scanning leaves code and foreign lookalikes inert', async () => {
  const sample = '<card type="demo">{#each items as i}literal{/each}</card>';
  const literal = '`' + sample + '`\n~~~md\n' + library('libfile_inert') + '\n' + sample + '\n~~~';
  const { conv, calls } = await libraryFixture([['assistant', [
    '<card type="demo">\n{#each items as i}template-only{/each}\n</card>\n' + literal +
    '\nhttps://example.invalid/library?file_id=libfile_other',
  ]]], undefined, false);
  assert.equal(calls.length, 0);
  assert.equal(conv.messages[0].fileRefs, undefined);
  const md = toMarkdown(conv);
  assert.ok(md.includes(literal));
  for (const output of [md, toHTML(conv)]) {
    assert.match(output, /交互卡片/);
    assert.doesNotMatch(output, /template-only|会话文件与附件总览/);
  }
});

test('ChatGPT ZIP joins file IDs, pointers, previews and anonymous placeholders per message', async () => {
  const image = { content_type: 'image_asset_pointer' };
  const png = { name: '图.png', id: 'file-a' };
  const conv = await apiRows([
    ['user', [{ ...image, asset_pointer: 'file-service://file-a' }, image], { attachments: [png] }],
    ['assistant', [image, image]],
    ['user', [{ ...image, file_id: 'file-b' }, { ...image, asset_pointer: 'file-service://file-b' }],
      { attachments: [png] }],
    ['user', [image], { attachments: [{ name: '文档.pdf' }] }],
    ['assistant', [{ ...image, url: 'data:image/png;base64,YQ==' }],
      { attachments: [{ name: '图.png', download_url: 'data:image/png;base64,YQ==' }] }],
  ]);
  const files = unzipStored(Buffer.from(await (await archive(conv)).arrayBuffer()), 'demo');
  const manifest = JSON.parse(files.get('manifest.json'));
  assert.deepEqual(manifest.failed.map(f => f.name), ['图.png', '媒体', '图.png', '媒体', '文档.pdf', '媒体']);
  assert.equal(manifest.warnings.length, 1);
  assert.equal(Number(manifest.warnings[0].match(/\d+/)[0]), manifest.failed.length);
  assert.equal(files.get('assets/01_图.png').toString(), 'a');
  assert.doesNotMatch(Buffer.concat([...files.values()]).toString(), /file-service|file-a|file-b/);
});

test('ChatGPT ZIP prioritizes named images but keeps same-name files with different identities', async () => {
  const conv = await apiRows([['user', [{ type: 'image' }, { type: 'image', file_id: 'one' }], {
    attachments: [{ name: '图.png', id: 'one' }, { name: '图.png', id: 'two' }],
  }]]);
  const files = unzipStored(Buffer.from(await (await archive(conv)).arrayBuffer()), 'demo');
  const manifest = JSON.parse(files.get('manifest.json'));
  assert.deepEqual(manifest.failed.map(f => f.name), ['图.png', '图.png']);
  assert.match(manifest.warnings[0], /另有 2 个附件/);
});

test('ChatGPT ZIP counts a failed URL once per message, not once per file list or conversation', async () => {
  const url = 'https://example.invalid/image';
  const conv = await apiRows(['user', 'assistant'].map(role =>
    [role, [{ type: 'image', url }], { attachments: [{ name: '图.png', url }] }]));
  const files = unzipStored(Buffer.from(await (await archive(conv)).arrayBuffer()), 'demo');
  const manifest = JSON.parse(files.get('manifest.json'));
  assert.deepEqual(manifest.failed.map(f => f.name), ['图.png', '图.png']);
  assert.match(manifest.warnings[0], /未取回 2 个附件/);
});

test('ChatGPT ZIP pairs DOM images by message ID and records inaccessible API media', async () => {
  const { window, run } = fixture(chat,
    '<div data-message-author-role="assistant" data-message-id="a4"><img alt="chart" src="data:image/png;base64,YQ=="></div>' +
    '<div data-message-author-role="assistant" data-message-id="branch4"><img alt="unrelated" src="/other"></div>');
  const doc = conversation();
  doc.mapping.u1.message.metadata.attachments[0].download_url = 'data:application/pdf;base64,Yg==';
  doc.mapping.a7.message.content.parts.push({ type: 'image_asset_pointer', asset_pointer: 'file-service://private' });
  window.fetch = async url => json(200, url.endsWith('/session') ? { accessToken: 'fixture-token' } : doc);
  const conv = await run({ archive: true });
  const files = unzipStored(Buffer.from(await (await archive(conv)).arrayBuffer()), 'demo');
  assert.equal(files.get('assets/01_笔记.pdf').toString(), 'b');
  assert.equal(files.get('assets/02_chart.png').toString(), 'a');
  assert.equal(JSON.parse(files.get('manifest.json')).failed.length, 1);
  assert.doesNotMatch(Buffer.concat([...files.values()]).toString(), /fixture-token|unrelated|private|secret/);
});

test('action dispatch survives a closed popup, rejects duplicate starts, restores on stop and clears stale copies', async t => {
  const { window } = fixture(gem, '<user-query>question</user-query><model-response>answer</model-response>');
  const target = identify(gem), tabId = 17, listeners = [], worker = [];
  const getURL = file => 'chrome-extension://fixture/' + file;
  const popup = { id: 'fixture', url: getURL('popup.html') };
  const sender = { id: 'fixture', url: gem, frameId: 0, tab: { id: tabId } };
  const deliver = (list, msg, from) => new Promise(resolve => {
    for (const fn of list) if (fn(msg, from, resolve)) return;
    resolve(null);
  });
  let module, count = 0, loading = true;
  const chrome = {
    action: { onClicked: { addListener() {} } },
    runtime: { id: 'fixture', getURL, onMessage: { addListener: fn => worker.push(fn) },
      sendMessage: msg => deliver(worker, msg, sender) },
    scripting: { executeScript: async ({ files, target, args, world }) => {
      assert.equal(world, 'ISOLATED');
      if (files) return [{ documentId: 'doc' }];
      assert.equal(target.documentIds[0], 'doc');
      return [{ result: module.start(args[0]) }];
    } },
    tabs: { get: async () => ({ url: gem, active: false }),
      sendMessage: async (_, msg) => deliver(listeners, msg, { id: 'fixture' }) },
  };
  window.chrome = chrome;
  window.eval(source('action.js'));
  chrome.runtime.onMessage = { addListener: fn => listeners.push(fn) };
  const root = window.document.documentElement;
  root.scrollTop = 77;
  const waits = [];
  window.setTimeout = cb => loading ? waits.push(cb) : queueMicrotask(cb);
  window.HTMLAnchorElement.prototype.click = function () {
    assert.match(this.download, /\.md$/);
    URL.revokeObjectURL(this.href);
    count++;
  };
  for (const [key, value] of Object.entries({ chrome, document: window.document, location: window.location,
    addEventListener: window.addEventListener.bind(window), threadPickGemini: window.threadPickGemini })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
  }
  // Don't keep the test process alive for Blob URL and progress-bar cleanup.
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => timer(fn, ms).unref());
  module = await import('../extension/task.js?lifecycle');
  const { ENTITLEMENT_CONFIG } = await import('../extension/entitlements.js');
  chrome.storage = { local: { get: async () => ({}) } };
  ENTITLEMENT_CONFIG.unlockAll = false;
  try {
    for (const [format, options] of [['pdf', {}], ['md', { preset: 'obsidian' }],
      ['copy', { preset: 'notion' }], ['html', { startRound: 1, endRound: 1 }]]) {
      await assert.rejects(module.runExport({ target, format, options }, new AbortController().signal, () => {}),
        /激活 Pro/);
    }
    assert.equal(waits.length, 0, 'blocked tasks must not read the conversation');
  } finally {
    ENTITLEMENT_CONFIG.unlockAll = true;
  }
  const send = (type, requestId, format = 'md') => deliver(worker,
    { type: 'threadpick-' + type, requestId, tabId, target, format, options: {} }, popup);
  const tick = () => new Promise(resolve => setImmediate(resolve));
  assert.equal((await send('start-export', 'first')).running, true);
  await tick();
  assert.equal(root.scrollTop, 0, JSON.stringify(await send('export-status')));
  assert.equal(root.lastElementChild.shadowRoot, null);
  assert.match((await send('export-status')).text, /Gemini/);
  assert.match((await send('start-export', 'duplicate')).error, /正在读取/);
  await send('export-stop', 'first');
  await tick();
  assert.equal(root.scrollTop, 77);
  assert.equal(count, 0);
  loading = false;
  await send('start-export', 'second');
  await tick(); // No popup listeners or progress acknowledgements.
  assert.equal(count, 1);
  assert.equal((await send('export-status')).running, false);
  loading = true; // After a status poll a warm copy must not enter another scroll wait.
  await send('start-export', 'copy', 'copy');
  await tick();
  assert.match((await send('export-status', 'copy')).payload.md, /question/);
  assert.equal((await send('export-status', 'other')).payload, undefined);
  const prior = waits.length;
  window.history.pushState(null, '', '/app/changed');
  window.dispatchEvent(new window.PopStateEvent('popstate'));
  assert.equal(await send('export-status', 'copy'), null);
  window.history.pushState(null, '', gem);
  assert.equal((await send('start-export', 'returned')).running, true);
  await tick();
  assert.ok(waits.length > prior, 'leaving and returning invalidates the snapshot');
  await send('export-stop', 'returned');
  await tick();
  window.close();
});

test('filterConversation is pure, handles leading assistants, validates rounds and names every output', () => {
  const messages = Array.from({ length: 30 }, (_, i) => [
    { id: 'u' + i, role: 'user', content: '问题 ' + (i + 1) },
    { id: 'a' + i, role: 'assistant', content: '回复 ' + (i + 1) },
  ]).flat();
  const original = { ...identify(gem), title: '筛选', messages, warnings: [], source: 'dom', exportedAt };
  const before = structuredClone(original);
  const range = { startRound: 10, endRound: 25 };
  const selected = filterConversation(original, range);
  assert.deepEqual(selected.roundRange, { start: 10, end: 25, totalRounds: 30 });
  assert.deepEqual(selected.messages, messages.slice(18, 50));
  assert.equal(selected.messages.length, 32);
  const replies = filterConversation(original, { ...range, assistantOnly: true });
  assert.deepEqual(replies.messages, messages.slice(18, 50).filter(m => m.role === 'assistant'));
  for (const ext of ['md','html','pdf','zip']) {
    assert.ok(filename(replies, ext).endsWith('-R10-25-仅助手.' + ext));
    assert.ok(filename(original, ext, range).endsWith('-R10-25.' + ext));
  }
  assert.match(filename(filterConversation(original, { assistantOnly: true }), 'md'), /-仅助手\.md$/);
  assert.doesNotMatch(filename(filterConversation(original), 'md'), /-R\d/);
  assert.deepEqual(original, before);
  for (const [startRound, endRound] of [[0, 1], [25, 10], [1, 31], [1.1, 12], ['1', 12], [null, 1], [1, NaN]]) {
    assert.throws(() => filterConversation(original, { startRound, endRound }), /整数/);
  }
  const prefix = messages.slice(0, 2).map(m => ({ ...m, role: 'assistant' }));
  assert.deepEqual(filterConversation({ ...original, messages: [...prefix, ...messages.slice(2)] },
    { endRound: 1 }).messages, prefix);
  assert.throws(() => filterConversation({ ...original, messages: messages.slice(0,1) }, { assistantOnly: true }), /没有可导出/);
});

test('Obsidian frontmatter escapes YAML, Notion preserves semantic blocks and excludes indexes', () => {
  const title = 'quote: "x" \\ ok\n---\ntags: [bad]\u0085\u2028\u2029';
  const conv = { ...identify(chat), source: 'api', exportedAt, title, warnings: [], messages: [
    { role: 'assistant', id: '1', thinking: '内部\n记录', attachments: ['文档.pdf'],
      content: '# 第一节\n- **重点**\n- 次项\n\n```js\nlet a = 1;\n```\n\n| 名称 | 值 |\n| --- | --- |\n| 项目 | 2 |\n\n$x^2$\n<script>bad()</script>' },
  ] };
  const obsidian = toMarkdown(conv, { preset: 'obsidian', includeThinking: true });
  const [front] = obsidian.split('\n---\n');
  assert.equal(JSON.parse(front.split('\n')[1].slice(7)), title);
  assert.doesNotMatch(front, /[\u0085\u2028\u2029]/);
  assert.ok(front.startsWith('---\ntitle: "'));
  assert.ok(front.includes('source: "' + chat + '"\nplatform: chatgpt\nconversation_id: "demo"'));
  assert.ok(front.endsWith('exported_at: "' + exportedAt + '"\nmessages: 1\ntags:\n  - ai-chat\n  - chatgpt'));
  assert.match(obsidian, /> \[!note\]- 思考过程\n> 内部\n> 记录/);
  assert.doesNotMatch(toMarkdown(conv, { preset: 'obsidian' }), /内部|!note/);
  const notion = exporter.toMarkdown(conv, { preset: 'notion', indexed: true, includeThinking: true });
  assert.doesNotMatch(notion, /ThreadPick |!note|conversation_id:/);
  for (const text of [notion, obsidian]) {
    assert.ok(text.includes('```js\nlet a = 1;\n```'));
    assert.match(text, /\$x\^2\$/);
    assert.match(text, /文档.pdf/);
  }
  const doc = new JSDOM(toNotionHTML(conv, { includeThinking: true })).window.document;
  for (const sel of ['h1','article h3','blockquote','ul li strong','pre code.language-js','thead th','tbody td']) {
    assert.ok(doc.querySelector(sel), sel);
  }
  assert.equal(doc.querySelector('style,script,nav,details'), null);
});

test('A4 printing styles preserve code, repeat table headers and identify selected output', async () => {
  const conv = { ...identify(gem), source: 'dom', exportedAt, title: '打印', warnings: [], messages: [
    { role: 'user', id: 'u', content: 'skip', media: [{ name: 'secret', src: 'data:image/png;base64,AA==' }] },
    { role: 'assistant', id: 'a', content: '```ts\n' + 'x'.repeat(800) + '\n```\n| 列 |\n|---|\n| 值 |' },
  ] };
  const selected = filterConversation(conv, { startRound: 1, endRound: 1, assistantOnly: true });
  const html = toHTML(selected);
  for (const fragment of ['@page', 'size: A4', 'margin: 16mm 14mm', 'white-space: pre-wrap',
    'overflow-wrap: anywhere', 'word-break: break-word', 'thead { display: table-header-group',
    'break-inside: avoid', 'counter(page)', '<thead>', '第 1 至 1 轮 · 仅助手', exportedAt, gem]) {
    assert.ok(html.includes(fragment), fragment);
  }
  const files = unzipStored(Buffer.from(await (await archive(selected)).arrayBuffer()));
  assert.doesNotMatch(Buffer.concat([...files.values()]).toString(), /skip|secret/);
  const manifest = JSON.parse(files.get('manifest.json'));
  assert.equal(manifest.messageCount, 1);
  assert.equal(manifest.assistantOnly, true);
  assert.deepEqual(manifest.roundRange, selected.roundRange);
  assert.deepEqual(readExport(files.get('conversation.md').toString()).rows.map(m => m.role), ['assistant']);
});

test('precise indices and IDs retain page order, numbering and scope across all output formats', async () => {
  const conv = { ...identify(gem), source: 'dom', exportedAt, title: '合成夹具', warnings: [],
    panels: [{ name: 'omit-canvas', text: 'omit-body' }],
    messages: ['user','assistant','user','assistant'].map((role, i) => ({
      id: 'item' + i, role, content: (i % 2 ? 'include' : 'omit') + i,
      ...(i === 0 && { media: [{ name: 'omit-file', src: 'data:text/plain,secret' }] }),
    })) };
  for (const preserveOriginalNumbers of [false, true]) {
    const convByIndex = filterConversation(conv, { selectedIndices: [3,1,1], preserveOriginalNumbers });
    const selected = exporter.selectMessages(conv, { selectedMessageIds: ['item3','item1'], preserveOriginalNumbers });
    assert.deepEqual(selected, convByIndex);
    assert.deepEqual(selected.messages.map(m => m.id), ['item1','item3']);
    const numbers = preserveOriginalNumbers ? [2,4] : [1,2];
    for (const format of ['md','html','pdf','zip']) assert.ok(filename(selected, format).endsWith('-精选2条.' + format));
    const md = exporter.toMarkdown(selected, { indexed: true });
    assert.deepEqual(readExport(md).rows.map(r => r.text), ['include1','include3']);
    const files = unzipStored(Buffer.from(await (await archive(selected)).arrayBuffer()));
    assert.deepEqual(JSON.parse(files.get('manifest.json')).selection, { count: 2, preserveOriginalNumbers });
    assert.doesNotMatch(Buffer.concat([...files.values()]).toString(), /omit|secret/);
    for (const output of [md, toMarkdown(selected, { preset: 'obsidian' }), toMarkdown(selected, { preset: 'notion' }),
        toHTML(selected), toNotionHTML(selected), files.get('conversation.md').toString(), files.get('conversation.html').toString()]) {
      assert.ok(output.includes('已筛选 2 条 · ' + (preserveOriginalNumbers ? '保留原序号' : '重新编号')));
      assert.doesNotMatch(output, /omit/);
      assert.deepEqual([...output.matchAll(/(?:## |<h2>)(\d+) · 助手/g)].map(match => +match[1]), numbers);
    }
  }
  assert.deepEqual(filterConversation(conv, { selectedIndices: [0,1,3], assistantOnly: true, startRound: 2 })
    .messages.map(m => m.id), ['item3']);
  for (const options of [{ selectedIndices: [] }, { selectedIndices: [4] }, { selectedMessageIds: ['missing'] }]) {
    assert.throws(() => filterConversation(conv, options));
  }
  assert.equal(conv.messages[1].originalNumber, undefined);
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
