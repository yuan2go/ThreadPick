import { validate } from './adapters/schema.js';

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

export function toHTML(conv, { includeThinking = false } = {}) {
  validate(conv);
  const title = escape(conv.title), source = safeSource(conv.url);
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
nav{max-height:14rem;overflow:auto}nav a{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
@media print{
 @page{margin:18mm}
 :root{color-scheme:light;font-size:11pt}body{padding:0;max-width:none}header{margin-bottom:1rem}
 nav{display:none}pre,.table{overflow:visible}pre,code{white-space:pre-wrap;overflow-wrap:anywhere}
 table{table-layout:fixed;width:100%}h1,h2,h3,summary{break-after:avoid}tr{break-inside:avoid}
 article{padding:10pt 0}.message{orphans:3;widows:3}
}
</style></head><body><header><h1>${title}</h1>
${source ? '<a rel="noreferrer" href="' + escape(source) + '">原会话</a>' : ''} · ${conv.platform} · ${conv.source} · 共 ${conv.messages.length} 条<br>${escape(conv.exportedAt)}
${conv.warnings.map(s => '<p>' + escape(s) + '</p>').join('')}</header>
<nav><strong>会话目录 · 按 Ctrl / ⌘ + F 搜索全文</strong>
${conv.messages.map((m, i) => `<a href="#m${i}">${i+1} · ${m.role === 'user' ? '用户' : '助手'} · ${escape(m.content.slice(0, 80))}</a>`).join('')}
</nav>
${conv.messages.map((m, i) => `<article id="m${i}"><h2>${i+1} · ${m.role === 'user' ? '用户' : '助手'}</h2>
${includeThinking && m.thinking ? '<details><summary>思考过程</summary>' + body(m.thinking) + '</details>' : ''}
<div class="message">${body(m.content)}</div>
${(m.attachments || []).map(s => '<p>附件 · ' + escape(s) + '</p>').join('')}</article>`).join('\n')}
</body></html>`;
}
