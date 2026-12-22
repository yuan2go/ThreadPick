import { validate, branchHeading, scopeLabel } from './adapters/schema.js';

const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;');

export function safeSource(url) {
  return /^https:\/\/(?:chatgpt\.com|chat\.openai\.com|gemini\.google\.com)\/[\w/-]+$/.test(url) ? url : '';
}

// Only emit the small subset of HTML shared by the offline, print and clipboard views.
// Escaping input first keeps raw HTML, embedded remote images and scripts inert.
function inline(text) {
  return escape(text).replace(/`([^`]+)`|\*\*([^*]+)\*\*|(?<!!)\[([^[\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    (_, code, strong, label, url) => {
      if (code) return '<code>' + code + '</code>';
      if (strong) return '<strong>' + strong + '</strong>';
      return '<a rel="noreferrer" href="' + url + '">' + label + '</a>';
    });
}

const listItem = /^(\s*)([-*+]|\d+[.)])\s+(.+)/;
function listBlock(lines, index, match) {
  const ordered = /^\d/.test(match[2]), tag = ordered ? 'ol' : 'ul';
  const start = ordered && parseInt(match[2], 10);
  const indent = match[1].length;
  let html = '<' + tag + (start && start !== 1 ? ' start="' + start + '"' : '') + '>';
  while (index < lines.length) {
    const item = lines[index].match(listItem);
    if (!item || item[1].length !== indent || /^\d/.test(item[2]) !== ordered) break;
    html += '<li>' + inline(item[3]);
    index++;
    while (index < lines.length) {
      const sub = lines[index].match(listItem);
      if (!sub || sub[1].length <= indent) break;
      const nested = listBlock(lines, index, sub);
      html += nested.html;
      index = nested.index;
    }
    html += '</li>';
  }
  return { html: html + '</' + tag + '>', index };
}

function body(text) {
  const lines = text.split(/\r?\n/), blocks = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i], fence = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    const item = line.match(listItem);
    if (fence) {
      const code = [], language = fence[2].trim().match(/^[\w.+#-]+/)?.[0] || '';
      while (++i < lines.length && lines[i].trim() !== fence[1]) code.push(lines[i]);
      blocks.push('<div class="code-block"><small>' + (language || 'Code') + '</small><pre><code' +
        (language ? ' class="language-' + language + '" data-language="' + language + '"' : '') +
        '>' + escape(code.join('\n')) + '</code></pre></div>');
    } else if (line.includes('|') && /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[i + 1]) &&
        lines[i + 1].includes('|')) {
      const row = (s, tag) => '<tr>' + s.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/)
        .map(cell => '<' + tag + '>' + inline(cell.trim().replaceAll('\\|', '|')).replaceAll('&lt;br&gt;', '<br>') +
          '</' + tag + '>').join('') + '</tr>';
      let table = '<thead>' + row(line, 'th') + '</thead><tbody>';
      i++;
      while (lines[i + 1]?.includes('|') && !/^\s*(?:```|~~~)/.test(lines[i + 1])) table += row(lines[++i], 'td');
      blocks.push('<div class="table"><table>' + table + '</tbody></table></div>');
    } else if (item) {
      const list = listBlock(lines, i, item);
      blocks.push(list.html);
      i = list.index - 1;
    } else if (/^\s*#{1,6}\s+/.test(line)) {
      blocks.push('<h3>' + inline(line.replace(/^\s*#{1,6}\s+/, '')) + '</h3>');
    } else if (/^>/.test(line)) {
      const quote = [line];
      while (lines[i + 1]?.startsWith('>')) quote.push(lines[++i]);
      blocks.push('<blockquote>' + quote.map(s => inline(s.replace(/^> ?/, ''))).join('<br>') + '</blockquote>');
    } else if (/^---+$/.test(line)) blocks.push('<hr>');
    else if (line) blocks.push('<p>' + inline(line) + '</p>');
  }
  return blocks.join('\n');
}

function articles(messages, includeThinking, prefix = '', notion = false) {
  function thought(m) {
    if (!includeThinking || !m.thinking) return '';
    const content = body(m.thinking);
    return notion ? '<blockquote><strong>思考过程</strong>' + content + '</blockquote>' :
      '<details><summary>思考过程</summary>' + content + '</details>';
  }
  return messages.map((m, i) => `${m.layerStart ? '<h2>会话分段 · ' + escape(m.layerStart) + '</h2>' : ''}<article id="${prefix}m${i}" class="${m.role}"><h2>${i+1} · ${m.role === 'user' ? '用户' : '助手'}</h2>
${thought(m)}
<div class="message">${body(m.content)}</div>
${(m.assets || []).map(a => a.image ? '<p><img style="max-width:100%" src="' + a.path + '" alt="' + escape(a.name) + '"></p>' :
  '<p><a href="' + a.path + '">' + escape(a.name) + '</a></p>').join('')}
${(m.attachments || []).map(s => '<p>附件 · ' + escape(s) + '</p>').join('')}</article>`).join(notion ? '<hr>' : '\n');
}

export function toNotionHTML(conv, options) {
  return toHTML(conv, { ...options, notion: true });
}

export function toHTML(conv, { includeThinking = false, notion = false } = {}) {
  validate(conv);
  function preview(m) {
    const name = m.attachments?.[0] || m.assets?.[0]?.name;
    return escape((m.content.trim() || (name ? '附件：' + name : '')).slice(0, 80));
  }
  const title = escape(conv.title), source = safeSource(conv.url);
  const nav = conv.branches ? '<nav class="branches"><strong>分支目录</strong>' + conv.branches.map(b =>
    `<a href="#branch-${b.index}">${branchHeading(b)} · ${b.messages.length} 条</a>`).join('') + '</nav>' :
    '<nav><strong>会话目录 · 按 Ctrl / ⌘ + F 搜索全文</strong>' + conv.messages.map((m, i) =>
      `<a href="#m${i}">${i+1} · ${m.role === 'user' ? '用户' : '助手'} · ${preview(m)}</a>`
    ).join('') + '</nav>';
  const lineage = conv.lineage?.length > 1 ? '<h2>上游追溯路径</h2>' + conv.lineage.map(layer =>
    escape(layer.title) + '（' + layer.messageCount + ' 条）').join(' → ') : '';
  const content = conv.branches ? conv.branches.map(b =>
    `<section id="branch-${b.index}"><h2>${branchHeading(b)}</h2>${articles(b.messages, includeThinking, 'b' + b.index + '-', notion)}</section>`
  ).join('\n') : articles(conv.messages, includeThinking, '', notion);
  const status = conv.partial || conv.warnings.length ? '需核对' : conv.filtered ? '已筛选' : '完整性校验通过';
  const header = `<header><h1>${title}</h1>
<p>${conv.platform === 'chatgpt' ? 'ChatGPT' : 'Gemini'} · ${conv.source.toUpperCase()} · ${conv.branches ? '当前分支' : ''}共 ${conv.messages.length} 条 · ${escape(scopeLabel(conv))} · ${status}</p>
<p>原会话 ${source ? '<a rel="noreferrer" href="' + escape(source) + '">' + escape(source) + '</a>' : ''}<br>导出时间 ${escape(conv.exportedAt)}</p>
${conv.branchLabel ? '<p>所选分支 · ' + escape(conv.branchLabel) + '</p>' : ''}
${lineage}
${conv.warnings.map(s => '<p>' + escape(s) + '</p>').join('')}</header>`;
  if (notion) return header + content;
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src file:; style-src 'unsafe-inline'; base-uri 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>
:root{color-scheme:light dark;font:16px/1.65 system-ui,sans-serif}
body{max-width:48rem;margin:auto;padding:2rem 5%;overflow-wrap:anywhere}
h1,h2,h3{line-height:1.4}h2,small{font-size:.88rem;color:light-dark(#17634b,#99e7bb)}
article{padding:1rem 0;border-top:1px solid #8885}header{margin-bottom:2rem}small,pre code{display:block}
article.user{border-left:3px solid light-dark(#31856d,#74c9a6);padding-left:1rem}
p{margin:.35rem 0;white-space:pre-wrap}blockquote{margin:1rem 0;padding-left:1rem;border-left:3px solid #94a3b8}
.code-block{margin:1rem 0}.code-block small{font:600 11px/2 system-ui;letter-spacing:.06em}
.print-bar{position:sticky;top:0;display:flex;justify-content:space-between;align-items:center;gap:1rem;padding:.75rem 1rem;background:#0f172a;color:#fff;border-radius:12px;z-index:2;grid-column:1/-1}
.print-bar button{cursor:pointer;padding:.65rem 1rem;border:0;border-radius:8px;background:#0f766e;color:#fff;font-weight:600}
details{margin-bottom:1rem}summary{cursor:pointer}
pre,.table{overflow:auto}pre{padding:1rem;background:#8881;border-radius:.6rem}
table{border-collapse:collapse}th,td{padding:.3rem .7rem;border:1px solid #8885}
nav{max-height:14rem;overflow:auto;margin-bottom:1rem}nav a{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}nav.branches a{padding:.35rem 0;color:inherit}section>h2{font-size:1.3rem}
@media screen and (min-width:56rem){body:has(nav.branches){max-width:68rem;display:grid;grid-template-columns:17rem minmax(0,1fr);gap:2rem}
nav.branches{position:sticky;top:2rem;max-height:calc(100vh - 4rem);overflow:auto;align-self:start}}
@media print {
  @page {
    size: A4;
    margin: 16mm 14mm;
    @top-left { content: "ThreadPick    /    ${conv.platform === 'chatgpt' ? 'ChatGPT' : 'Gemini'}"; font: 9pt system-ui; color:#475569 }
    @bottom-right { content: counter(page) " / " counter(pages); font: 9pt system-ui; color:#475569 }
  }
  :root { color-scheme: light; font-size: 10.5pt }
  body { margin: 0; padding: 0; max-width: none; background: white; color: black }
  nav, .print-bar { display: none !important }
  header { margin-bottom: 6mm; border-bottom: 1pt solid black; padding-bottom: 4mm; break-inside: avoid }
  h1 { font-size: 20pt }
  h1, h2, h3, article > h2, summary, .code-block small { break-after: avoid }
  h2, small, a, summary { color: #111 }
  article { padding: 3mm 0; break-inside: auto }
  article.user { border-left: 1pt solid #94a3b8; padding-left: 3mm }
  .message { orphans: 3; widows: 3 }
  pre, .table { overflow: visible; max-width: 100% }
  pre, code { white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; font-size: 9pt }
  pre { padding: 3mm; border: 1px solid #cbd5e1; background: white; margin: 0 }
  table { width: 100%; table-layout: fixed; border-collapse: collapse }
  thead { display: table-header-group }
  tr, blockquote { break-inside: avoid }
  .code-block { break-inside: auto }
  th, td { padding: 1.5mm; overflow-wrap: anywhere; border: 1px solid #94a3b8 }
  img { max-height: 230mm; object-fit: contain }
}
</style></head><body>
${(conv.panelAssets || []).map(a => '<p><a href="' + a.path + '">Canvas · ' + escape(a.name) + '</a></p>').join('')}${conv.branches ? nav : ''}<main>${header}
${conv.branches ? '' : nav}
${content}</main></body></html>`;
}
