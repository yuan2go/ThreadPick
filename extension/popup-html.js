import { validate, branchHeading, scopeLabel, diagnostics, formatBody, fileOverview, downloadSummary } from './adapters/schema.js';

const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;');

export function safeSource(url) {
  return /^https:\/\/(?:chatgpt\.com|chat\.openai\.com|gemini\.google\.com)\/[\w/-]+$/.test(url) ? url : '';
}

// Only emit the small subset of HTML shared by the offline, print and clipboard views.
// Escaping input first keeps raw HTML, embedded remote images and scripts inert.
function sandboxLabel(path, description) {
  let name = path.split(/[?#]/)[0].split(/[\\/]/).pop();
  try { name = decodeURIComponent(name); } catch { /* Keep malformed names readable. */ }
  const label = description && !/^sandbox:/i.test(description) && description !== name ? description + ' · ' : '';
  return '附件 · ' + label + (name || '未命名文件');
}

function inline(text) {
  const pattern = /(`+)(.+?)\1|!?\[([^\]\n]*)\]\((sandbox:[^)\n]+)\)|!?\[(sandbox:[^\]\n]+)\]|\*\*([^*]+)\*\*|(?<!!)\[([^[\]]+)\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+|assets\/\d+_[\p{L}\p{N}._-]+)\)/giu;
  let html = '', start = 0;
  for (const match of text.matchAll(pattern)) {
    const [span, ticks, code, description, path, bare, strong, label, url] = match;
    html += escape(text.slice(start, match.index));
    if (ticks) html += '<code>' + escape(code) + '</code>';
    else if (path || bare) html += '<span class="sandbox">' + escape(sandboxLabel(path || bare, description)) + '</span>';
    else if (strong) html += '<strong>' + inline(strong) + '</strong>';
    else html += '<a rel="noreferrer" href="' + escape(url) + '">' + escape(label) + '</a>';
    start = match.index + span.length;
  }
  return html + escape(text.slice(start));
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

function body(text, refs) {
  const lines = formatBody(text, false, refs).split('\n'), blocks = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i], fence = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    const item = line.match(listItem);
    if (fence) {
      const code = [], language = fence[2].trim().match(/^[\w.+#-]+/)?.[0] || '';
      const closing = new RegExp('^' + fence[1][0] + '{' + fence[1].length + ',}$');
      while (++i < lines.length && !closing.test(lines[i].trim())) code.push(lines[i]);
      blocks.push('<div class="code-block"><small>' + (language || 'Code') + '</small><pre><code' +
        (language ? ' class="language-' + language + '" data-language="' + language + '"' : '') +
        '>' + escape(code.join('\n')) + '</code></pre></div>');
    } else if (line.trimStart().startsWith('$$')) {
      let end = i;
      while (end < lines.length && (end === i && line.trim() === '$$' || !lines[end].trimEnd().endsWith('$$'))) end++;
      if (end === lines.length) blocks.push('<p>' + inline(line) + '</p>');
      else {
        blocks.push('<div class="formula-block">' + escape(lines.slice(i, end + 1).join('\n')) + '</div>');
        i = end;
      }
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

const marked = m => m.gapBefore || m.gapAfter || m.hasIssue || m.hasNote || m.issues?.length || m.notes?.length;

function rowStatus(m) {
  if (m.gapBefore || m.gapAfter) return '<p class="issue">相邻位置有未加载的消息，请核对原文。</p>';
  if (m.hasIssue || m.issues?.length) return '<p class="issue">需核对 · ' + escape(m.issues?.[0] || '有附件未取回') + '</p>';
  if (m.hasNote || m.notes?.length) return '<p class="note">说明 · ' + escape(m.notes?.[0] || '附件无页面直链，已保留占位') + '</p>';
  return '';
}

function fileLink(ref) {
  const name = escape(ref.name);
  const main = ref.path || ref.url;
  return (main ? '<a rel="noreferrer" href="' + escape(main) + '">' + name + '</a>' : name) +
    (ref.path && ref.url ? '（<a rel="noreferrer" href="' + escape(ref.url) + '">在线原链</a>）' : '') +
    (ref.failed ? '〔未离线打包〕' : '');
}

function articles(messages, includeThinking, prefix = '', notion = false) {
  function thought(m) {
    if (!includeThinking || !m.thinking) return '';
    const content = body(m.thinking);
    return notion ? '<blockquote><strong>思考过程</strong>' + content + '</blockquote>' :
      '<details><summary>思考过程</summary>' + content + '</details>';
  }
  return messages.map((m, i) => `${m.layerStart ? '<h2>会话分段 · ' + escape(m.layerStart) + '</h2>' : ''}<article id="${prefix}m${i}" class="${m.role}"${marked(m) ? ' data-review="true"' : ''}><h2>${m.originalNumber ?? i+1} · ${m.role === 'user' ? '用户' : '助手'}</h2>
${rowStatus(m)}${thought(m)}
<div class="message">${body(m.content, m.fileRefs)}</div>
${(m.fileRefs || []).filter(ref => !ref.url || !m.content.includes('](' + ref.url + ')'))
    .map(ref => '<p>' + fileLink(ref) + '</p>').join('')}
${(m.assets || []).filter(a => a.image || !m.fileRefs?.some(ref => ref.path === a.path)).map(a => a.image ? '<p><img style="max-width:100%" src="' + a.path + '" alt="' + escape(a.name) + '"></p>' :
  '<p><a href="' + a.path + '">' + escape(a.name) + '</a></p>').join('')}
${(m.attachments || []).filter(name => !m.fileRefs?.some(ref => ref.name === name)).map(s => '<p>附件 · ' + escape(s) + '</p>').join('')}</article>`).join(notion ? '<hr>' : '\n');
}

export function toNotionHTML(conv, options) {
  return toHTML(conv, { ...options, notion: true });
}

export function toHTML(conv, { includeThinking = false, notion = false } = {}) {
  validate(conv);
  function preview(m) {
    const name = m.attachments?.[0] || m.assets?.[0]?.name;
    const plain = m.content.replace(/!?\[([^\]\n]*)\]\((sandbox:[^)\n]+)\)/gi,
      (_, label, path) => sandboxLabel(path, label)).replace(/\[(sandbox:[^\]\n]+)\]/gi, (_, path) => sandboxLabel(path))
      .replace(/!?\[([^\]\n]*)\]\([^)]+\)/g, '$1').replace(/&gt;|[*`#>~]+/g, '').replace(/_{2}([^_]+)_{2}/g, '$1')
      .replace(/\s+/g, ' ').trim();
    return escape((plain || (name ? '附件：' + name : '')).slice(0, 80));
  }
  const title = escape(conv.title), source = safeSource(conv.url);
  const nav = conv.branches ? '<nav class="branches"><strong>分支目录</strong>' + conv.branches.map(b =>
    `<a href="#branch-${b.index}">${branchHeading(b)} · ${b.messages.length} 条</a>`).join('') + '</nav>' :
    '<nav><strong>会话目录 · 按 Ctrl / ⌘ + F 搜索全文</strong>' + conv.messages.map((m, i) =>
      `<a href="#m${i}" data-role="${m.role}"${marked(m) ? ' data-review="true"' : ''}>${m.originalNumber ?? i+1} · ${m.role === 'user' ? '用户' : '助手'} · ${preview(m)}</a>`
    ).join('') + '</nav>';
  const lineage = conv.lineage?.length > 1 ? '<h2>上游追溯路径</h2>' + conv.lineage.map(layer =>
    escape(layer.title) + '（' + layer.messageCount + ' 条）').join(' → ') : '';
  const content = conv.branches ? conv.branches.map(b =>
    `<section id="branch-${b.index}"><h2>${branchHeading(b)}</h2>${articles(b.messages, includeThinking, 'b' + b.index + '-', notion)}</section>`
  ).join('\n') : articles(conv.messages, includeThinking, '', notion);
  const { issues, notes, partial } = diagnostics(conv);
  const status = partial ? '导出完成（需核对）' : notes.length ? '导出完成（完整）' :
    conv.filtered ? '已筛选' : '完整性校验通过';
  const filters = [['all', '全部'], ['user', '仅用户'], ['assistant', '仅助手']];
  const hasReview = conv.branches ? conv.branches.some(b => b.messages.some(marked)) : conv.messages.some(marked);
  if (hasReview) filters.push(['review', '核对与说明']);
  const toolbar = '<fieldset class="filters" aria-label="筛选消息">' +
    filters.map(([key, label]) => '<label><input type="radio" name="role" id="show-' + key + '"' +
      (key === 'all' ? ' checked' : '') + '><span>' + label + '</span></label>').join('') +
    (partial || notes.length ? '<a href="#export-status">查看导出说明</a>' : '') + '</fieldset>';
  const header = `<header id="export-status"><h1>${title}</h1>
<p>${conv.platform === 'chatgpt' ? 'ChatGPT' : 'Gemini'} · ${conv.source.toUpperCase()} · ${conv.branches ? '当前分支' : ''}共 ${conv.messages.length} 条 · ${escape(scopeLabel(conv))} · ${status}</p>
<p>原会话 ${source ? '<a rel="noreferrer" href="' + escape(source) + '">' + escape(source) + '</a>' : ''}<br>导出时间 ${escape(conv.exportedAt)}</p>
${conv.branchLabel ? '<p>所选分支 · ' + escape(conv.branchLabel) + '</p>' : ''}
${lineage}
${downloadSummary(conv) ? '<p>' + escape(downloadSummary(conv)) + '</p>' : ''}
${issues.map(s => '<p class="issue">需核对 · ' + escape(s) + '</p>').join('')}
${notes.map(s => '<p class="note">说明 · ' + escape(s) + '</p>').join('')}</header>`;
  const files = fileOverview(conv);
  const overview = files.length ? '<section class="file-overview"><h2>会话文件与附件总览</h2>' +
    '<div class="table"><table><thead><tr><th>文件名</th><th>所属消息</th><th>链接</th></tr></thead><tbody>' +
    files.map(f => '<tr><td>' + escape(f.name) + '</td><td>' + escape(f.numbers) + '</td><td>' +
      fileLink(f) + '</td></tr>').join('') + '</tbody></table></div></section>' : '';
  if (notion) return header + overview + content;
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
.formula-block{margin:1rem 0;padding:.8rem 1rem;background:#8881;border-radius:.5rem;white-space:pre-wrap;overflow-wrap:anywhere;break-inside:avoid;font:1em/1.6 ui-monospace,monospace}
.sandbox{padding:.1em .45em;background:#94a3b826;border:1px solid #94a3b84d;border-radius:.4em;color:light-dark(#475569,#cbd5e1)}
.note{font-size:.9em;color:light-dark(#475569,#cbd5e1)}.issue{font-weight:600;color:light-dark(#92400e,#fcd34d)}
.filters{display:flex;gap:.4rem;align-items:center;flex-wrap:wrap;border:0;position:sticky;top:0;z-index:1;background:Canvas;padding:.6rem 0;margin:0 0 1rem;font-size:.9rem}
.filters label{position:relative;cursor:pointer}.filters input{position:absolute;opacity:0}
.filters span{display:inline-block;border-radius:1rem;padding:.25rem .8rem;background:#94a3b826}
.filters input:checked+span{background:#116452;color:white}.filters input:focus-visible+span{outline:2px solid currentColor;outline-offset:2px}
.filters a{margin-left:auto;color:inherit}article,header{scroll-margin-top:5rem}
@media screen {
  body:has(#show-user:checked) :is(article.assistant,nav a[data-role="assistant"]),
  body:has(#show-assistant:checked) :is(article.user,nav a[data-role="user"]),
  body:has(#show-review:checked) :is(article,nav:not(.branches) a):not([data-review]){display:none}
}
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
  nav, .filters, .print-bar { display: none !important }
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
${(conv.panelAssets || []).map(a => '<p><a href="' + a.path + '">Canvas · ' + escape(a.name) + '</a></p>').join('')}${conv.branches ? nav : ''}<main>${header}${overview}${toolbar}
${conv.branches ? '' : nav}
${content}</main></body></html>`;
}
