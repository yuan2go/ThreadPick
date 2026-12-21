import { validate, branchHeading } from './adapters/schema.js';

const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;');

export function safeSource(url) {
  return /^https:\/\/(?:chatgpt\.com|chat\.openai\.com|gemini\.google\.com)\/[\w/-]+$/.test(url) ? url : '';
}

// Render only static, escaped text. No remote images, Markdown HTML, fonts or scripts.
function body(text) {
  const lines = text.split(/\r?\n/), blocks = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i], fence = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fence) {
      const code = [];
      while (++i < lines.length && lines[i].trim() !== fence[1]) code.push(lines[i]);
      blocks.push('<pre><small>' + escape(fence[2]) + '</small><code>' + escape(code.join('\n')) + '</code></pre>');
    } else if (/^\s*\|/.test(line) && /^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/.test(lines[i + 1])) {
      const row = (s, tag) => '<tr>' + s.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/)
        .map(cell => '<' + tag + '>' + escape(cell.trim().replaceAll('\\|', '|')) + '</' + tag + '>').join('') + '</tr>';
      let table = row(line, 'th');
      i++;
      while (/^\s*\|/.test(lines[i + 1])) table += row(lines[++i], 'td');
      blocks.push('<div class="table"><table>' + table + '</table></div>');
    } else if (/^#{1,6} /.test(line)) {
      blocks.push('<h3>' + escape(line.replace(/^#+ /, '')) + '</h3>');
    } else {
      blocks.push(escape(line));
    }
  }
  return blocks.join('\n');
}

function articles(messages, includeThinking) {
  return messages.map((m, i) => `${m.layerStart ? '<h2>会话分段 · ' + escape(m.layerStart) + '</h2>' : ''}<article><h2>${i+1} · ${m.role === 'user' ? '用户' : '助手'}</h2>
${includeThinking && m.thinking ? '<details><summary>思考过程</summary>' + body(m.thinking) + '</details>' : ''}
<div class="message">${body(m.content)}</div>
${(m.attachments || []).map(s => '<p>附件 · ' + escape(s) + '</p>').join('')}</article>`).join('\n');
}

export function toHTML(conv, { includeThinking = false } = {}) {
  validate(conv);
  const title = escape(conv.title), source = safeSource(conv.url);
  const nav = conv.branches ? '<nav><strong>分支目录</strong>' + conv.branches.map(b =>
    `<a href="#branch-${b.index}">${branchHeading(b)} · ${b.messages.length} 条</a>`).join('') + '</nav>' : '';
  const lineage = conv.lineage?.length > 1 ? '<h2>上游追溯路径</h2>' + conv.lineage.map(layer =>
    escape(layer.title) + '（' + layer.messageCount + ' 条）').join(' → ') : '';
  const content = conv.branches ? conv.branches.map(b =>
    `<section id="branch-${b.index}"><h2>${branchHeading(b)}</h2>${articles(b.messages, includeThinking)}</section>`
  ).join('\n') : articles(conv.messages, includeThinking);
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>
:root{color-scheme:light dark;font:16px/1.65 system-ui,sans-serif}
body{max-width:48rem;margin:auto;padding:2rem 5%;overflow-wrap:anywhere}
h1,h2,h3{line-height:1.4}h2,small{font-size:.88rem;color:light-dark(#17634b,#99e7bb)}
article{padding:1rem 0;border-top:1px solid #8885}header{margin-bottom:2rem}small,code{display:block}
.message,details{white-space:pre-wrap}details{margin-bottom:1rem}summary{cursor:pointer}
pre,.table{overflow:auto}pre{padding:1rem;background:#8881;border-radius:.6rem}
table{border-collapse:collapse}th,td{padding:.3rem .7rem;border:1px solid #8885}
nav{margin-bottom:1rem}nav a{display:block;padding:.35rem 0;color:inherit}section>h2{font-size:1.3rem}
@media(min-width:56rem){body:has(nav){max-width:68rem;display:grid;grid-template-columns:17rem minmax(0,1fr);gap:2rem}
nav{position:sticky;top:2rem;max-height:calc(100vh - 4rem);overflow:auto;align-self:start}}
</style></head><body>${nav}<main><header><h1>${title}</h1>
${source ? '<a rel="noreferrer" href="' + escape(source) + '">原会话</a>' : ''} · ${conv.platform} · ${conv.source} · ${conv.branches ? '当前分支' : ''}共 ${conv.messages.length} 条<br>${escape(conv.exportedAt)}
${conv.branchLabel ? '<p>所选分支 · ' + escape(conv.branchLabel) + '</p>' : ''}
${lineage}
${conv.warnings.map(s => '<p>' + escape(s) + '</p>').join('')}</header>
${content}</main></body></html>`;
}
