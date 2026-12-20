import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { makeHandoff } from '../extension/handoff.js';
import { readExport } from '../extension/reader.js';

const user = (text) => ({ role: 'user', text });
const assistant = (text) => ({ role: 'assistant', text });
const draft = (...rows) => makeHandoff({ id: 'example', rows }, '示例', '备份').markdown;
const section = (md, name) => md.split('## ' + name + '\n')[1].split('\n## ')[0];

test('separates requirements, revised choices, progress and pending work with sources', () => {
  const s = draft(
    user('请开发会话接力。前端用 React，后端用 Go。必须支持离线。'),
    assistant('建议改用外部服务。已完成导出，尚未实现断点。'),
    user('后端改用 Rust。必须支持离线。'),
    assistant('正在运行 CI。下一步：测试扩展。'),
  );
  const needs = section(s, '需求与约束'),
    decisions = section(s, '关键决策');
  assert.match(needs, /M1 · 用户.*会话接力/);
  assert.equal(needs.match(/必须支持离线/g).length, 1);
  assert.match(needs, /M3 · 用户.*离线/);
  assert.match(decisions, /前端用 React/);
  assert.match(decisions, /M3 · 用户.*Rust/);
  assert.doesNotMatch(s, /外部服务|后端用 Go/);
  assert.match(section(s, '当前进度'), /M2 · 助手.*已完成导出/);
  assert.match(section(s, '未完成的任务'), /测试扩展[\s\S]*尚未实现断点/);
});

test('only explicit, matching closures retire tasks, with reopening and cancellation', () => {
  const rows = [
    user('需求：保留现有功能。'),
    assistant('## 下一步\n- [ ] 打包\n- [ ] 兼容测试\n- [ ] 签名\n- [ ] 打包文档'),
    assistant('已完成：打包\n- [x] 兼容测试\n正在检查打包文档。'),
    user('取消签名。'),
  ];
  const s = draft(...rows);
  const tasks = section(s, '未完成的任务');
  assert.match(tasks, /打包文档/);
  assert.doesNotMatch(tasks, /签名|兼容测试|打包\x60/);
  assert.match(section(s, '当前进度'), /已完成 · 打包/);
  assert.match(section(s, '关键决策'), /取消签名/);
  assert.match(
    section(draft(...rows, user('待办：兼容测试')), '未完成的任务'),
    /M5 · 用户.*兼容测试/,
  );
});

test('suggestions, proposals, questions and future plans do not become facts', () => {
  const s = draft(
    user('是否采用方案 B？'),
    assistant('我将检查备份。建议使用云端。是否已完成测试？\n## 建议\n- 改用方案 C'),
    user('请提取未完成的任务。'),
    assistant('构建未通过。尚未完成部署。'),
  );
  assert.match(section(s, '关键决策'), /未识别/);
  assert.match(section(s, '当前进度'), /未识别/);
  assert.match(section(s, '需求与约束'), /请提取未完成的任务/);
  assert.match(section(s, '未完成的任务'), /构建未通过/);
});

test('headings, English checklists, negations and explicit user choices', () => {
  const s = draft(
    user('## Requirements\n- Offline mode\n- Preserve checkpoints\nDecision: Use Rust.'),
    assistant('Progress: Compiled v1.2.3.\n- [x] Export\n- [ ] Package\nTests not completed.'),
    assistant('Done: Package\nTODO: Sign the extension.'),
  );
  assert.match(section(s, '需求与约束'), /Offline mode/);
  assert.match(section(s, '关键决策'), /Use Rust/);
  assert.match(section(s, '当前进度'), /v1.2.3/);
  assert.doesNotMatch(section(s, '当前进度'), /Tests not completed/);
  assert.doesNotMatch(section(s, '未完成的任务'), /Package/);
  assert.match(section(s, '未完成的任务'), /Tests not completed/);
  assert.match(section(s, '未完成的任务'), /Sign the extension/);
});

test('partial, unknown, sensitive and quoted input does not masquerade as verified history', () => {
  const r = makeHandoff(
    {
      id: 'demo',
      partial: true,
      issues: 2,
      rows: [
        user('目标：保留原文\n~~~md\n已完成虚构的任务\n~~~\n> 决定删除原文\nAPI_KEY=private-value'),
        { role: '', text: '决定公开聊天内容' },
        { role: 'tool', text: '已完成错误操作' },
        assistant(
          '已完成索引。\n下一步：\n- 检查 \x60文档\x60 ![img](https://example.org/x)\nAuthorization: Bearer secret-value',
        ),
      ],
    },
    'password: sensitive-title',
  );
  assert.match(r.markdown, /未完成的部分稿/);
  assert.match(r.markdown, /2 项警告/);
  assert.match(r.markdown, /跳过 2 条/);
  assert.match(r.markdown, /M4 · 助手/);
  assert.match(r.markdown, /过滤疑似凭据/);
  assert.doesNotMatch(
    r.markdown,
    /虚构|删除原文|公开聊天|错误操作|private-value|secret-value|sensitive-title|\x60文档\x60/,
  );
  assert.throws(() => draft(assistant('~~~js\n代码\n~~~')), /没有可提取/);
});

test('legacy indexed files, CRLF, invalid inputs and no fabricated successes', () => {
  const md = readFileSync('tests/fixtures/web-v02.md', 'utf8');
  const result = makeHandoff(readExport(md.replaceAll('\n', '\r\n')), '示例');
  assert.match(result.markdown, /demo-thread-01/);
  assert.match(result.markdown, /怎样记录一盆薄荷/);
  assert.match(section(result.markdown, '当前进度'), /未识别/);
  assert.throws(() => readExport(result.markdown), /索引/);
  assert.throws(() => makeHandoff({ id: 'bad/id', rows: [user('请继续')] }));
  assert.throws(() => makeHandoff({ id: 'demo', rows: [] }));
  assert.throws(() => makeHandoff({ id: 'demo', rows: Array(100001).fill(user('请继续')) }));
});

test('20,000 messages remain bounded, retaining the original goal and newest tasks', () => {
  const rows = Array.from({ length: 20000 }, (_, i) =>
    i % 2 === 0 ? user('请支持选项 ' + i) : assistant('TODO: check ' + i),
  );
  rows[0] = user('目标：完成离线导出');
  rows[19998] = user('请继续测试。' + '🌱'.repeat(500));
  const r = makeHandoff({ id: 'long', rows });
  assert.match(r.markdown, /完成离线导出/);
  assert.match(r.markdown, /M20000 · 助手.*check 19999/);
  assert.match(r.markdown, /节选/);
  assert(r.markdown.length < 7400 && r.markdown.isWellFormed());
  assert(r.counts.every((v) => v.count <= 8));
});

test('request about unfinished work and future delivery are not completion claims', () => {
  const s = draft(
    user('请开发工具，前端用 React，后端用 Rust，支持容器部署，保留校验功能。'),
    assistant('正在生成示例。'),
    user('按照你的建议，增加自动提取未完成任务的功能，完成后提交。'),
  );
  assert.match(section(s, '需求与约束'), /自动提取未完成任务/);
  assert.match(section(s, '需求与约束'), /保留校验/);
  assert.match(section(s, '关键决策'), /后端用 Rust/);
  assert.doesNotMatch(section(s, '当前进度'), /提交/);
  assert.match(s, /最后一条为用户消息/);
});

test('worker validates identity and size, reports bad indexes, preserves inspector counts', async () => {
  const old = globalThis.self;
  let reply;
  try {
    globalThis.self = {
      postMessage(data) {
        reply = data;
      },
    };
    await import('../extension/handoff-worker.js');
    async function send(data) {
      reply = null;
      await self.onmessage({ data });
      return reply;
    }
    const fixture = readFileSync('tests/fixtures/web-v02.md', 'utf8');
    const web = await send({ file: new File([fixture], 'export.md') });
    assert.equal(web.summary.total, 2);
    assert.match(web.result.markdown, /窗台上的薄荷/);
    assert.match((await send({ file: new File([fixture.slice(0, -15)], 'bad.md') })).error, /索引/);
    assert.match((await send({ file: { size: 64 * 1024 * 1024 + 1 } })).error, /64 MiB/);
    const reference = { id: 'demo', issues: 1, rows: [user('目标：只使用当前分支')] };
    assert.match((await send({ reference, id: 'different' })).error, /不一致/);
    const archive = await send({ reference, id: 'demo', title: '演示' });
    assert.match(archive.result.markdown, /备份 · 会话 ID/);
    assert.match(archive.result.markdown, /1 项警告/);
    reference.rows = [assistant('~~~\nignored\n~~~')];
    const empty = await send({ reference, id: 'demo' });
    assert(!empty.result && empty.error && empty.summary.assistants === 1);
  } finally {
    if (old === undefined) delete globalThis.self;
    else globalThis.self = old;
  }
});
