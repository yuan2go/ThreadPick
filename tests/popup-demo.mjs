// Manual Chrome fixture. Serve synthetic conversations and a short-lived, loopback-only build.
import { createServer } from 'http';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';

const host = '127.0.0.1';
const demo = JSON.parse(readFileSync('frontend/sample.json', 'utf8'));
const chat = '/c/' + demo.id;
const links = '<nav><a href="/">首页</a><a href="' + chat + '">ChatGPT</a><a href="/app/demo">Gemini</a></nav>';
const question = '怎样记录一盆薄荷的生长？';
const turns = [
  [question, '每天在相同时间记录高度和叶片数量。'],
  ['如何记录浇水？', '日期、用量、土壤湿度各用一列。'],
  ['给我一个示例。', '星期一，30 毫升，表土微干。'],
];

const server = createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.url === '/api/auth/session') return res.end(JSON.stringify({ accessToken: 'local-fixture' }));
  if (req.url === '/backend-api/conversation/' + demo.id) return res.end(JSON.stringify(demo));
  const gem = req.url === '/app/demo';
  const content = gem ? turns.map(([q,a]) =>
    '<user-query>' + q + '</user-query><model-response><details><summary>Show thinking</summary>' +
    '本地示例思考内容</details><message-content>' + a + '</message-content></model-response>').join('') :
    req.url === chat ? '<p data-message-author-role="user">' + question + '</p>' +
      '<p data-message-author-role="assistant">请查看示例会话。</p>' : '<p>选择上方平台打开模拟会话。</p>';
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end('<!doctype html><title>薄荷生长记录 · 本地模拟</title><style>body{max-width:680px;margin:10vh auto;' +
    'font:16px/1.7 system-ui;color:#0F172A}a{color:#0F766E;margin-right:24px}user-query,model-response{' +
    'display:block;margin:16px 0;padding:14px;border-radius:12px}user-query{background:#ECFDF5}</style>' +
    links + '<h1>ThreadPick · 本地模拟</h1><main>' + content + '</main>');
});

server.listen(0, host, () => {
  const origin = 'http://' + host + ':' + server.address().port;
  mkdirSync('target', { recursive: true });
  const dir = mkdtempSync(resolve('target', 'popup-demo-'));
  const manifest = JSON.parse(readFileSync('extension/manifest.json', 'utf8'));
  manifest.name = 'ThreadPick · 本地模拟';
  const matches = ['http://' + host + '/*'];
  manifest.optional_host_permissions = matches;
  manifest.content_scripts[0].matches = matches;
  manifest.web_accessible_resources[0].matches = matches;
  const list = readFileSync('frontend/vite.config.ts', 'utf8').split('const names = [')[1].split(']')[0];
  for (const [, name] of list.matchAll(/'([^']+)'/g)) {
    let bytes = readFileSync('extension/' + name);
    if (name === 'manifest.json') bytes = JSON.stringify(manifest);
    if (name === 'adapters/schema.js') bytes = bytes.toString().replace('https://chatgpt.com', origin)
      .replace('https://gemini.google.com', origin).replace('https://chat.openai.com', origin);
    if (name === 'popup.html') bytes = bytes.toString().replace('https://chatgpt.com/', origin + chat)
      .replace('https://gemini.google.com/', origin + '/app/demo');
    const file = resolve(dir, 'extension', name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
  }
  console.log('Chrome 加载目录', resolve(dir, 'extension'));
  console.log('模拟会话', origin + '/app/demo');
  console.log('按 Ctrl+C 停止。测试结束后可移除本地模拟扩展。');
});
