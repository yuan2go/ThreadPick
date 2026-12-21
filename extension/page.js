// Render a self-contained, readable document. Treat the transcript as untrusted text.
// Only these fixed elements and event handlers are emitted. No remote scripts or media.
(() => {
  'use strict';
  const esc = (value) =>
    String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  const text = (s) => esc(s).replace(/&amp;(lt|gt);/g, '&$1;');
  const copyIcon =
    '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="8" y="8" width="12" height="13" rx="3"/><path d="M15 5V4a2 2 0 0 0-2-2H5a3 3 0 0 0-3 3v9a2 2 0 0 0 2 2h1"/></svg>';
  function inline(s, depth = 0) {
    if (depth > 3 || s.length > 30000) return text(s);
    const tokens =
      /(\x60+)([^\n]*?)\1|\[([^\]\n]{1,1000})\]\((https?:\/\/[^\s)]+)\)|\*\*([^\n]+?)\*\*|~~([^\n]+?)~~|\*([^*\n]+)\*|<(sub|sup)>([^<\n]+)<\/\8>|<br\s*\/?>|\$([^\n$]+)\$|\\\((.+?)\\\)/gi;
    let out = '',
      p = 0;
    for (const m of s.matchAll(tokens)) {
      out += text(s.slice(p, m.index));
      const nested = (v) => inline(v, depth + 1);
      if (m[1]) out += '<code>' + esc(m[2]) + '</code>';
      else if (m[4])
        out +=
          '<a rel="noopener noreferrer" target="_blank" href="' +
          esc(m[4]) +
          '">' +
          nested(m[3]) +
          '</a>';
      else if (m[5]) out += '<strong>' + nested(m[5]) + '</strong>';
      else if (m[6]) out += '<del>' + nested(m[6]) + '</del>';
      else if (m[7]) out += '<em>' + nested(m[7]) + '</em>';
      else if (m[8]) out += '<' + m[8] + '>' + text(m[9]) + '</' + m[8] + '>';
      else if (m[10] || m[11]) out += '<i class="math">' + text(m[10] || m[11]) + '</i>';
      else out += '<br>';
      p = m.index + m[0].length;
    }
    return out + text(s.slice(p));
  }
  const cells = (row) =>
    row
      .trim()
      .slice(1)
      .replace(/\|\s*$/, '')
      .split(/(?<!\\)\|/)
      .map((t) => inline(t.trim().replace(/\\\|/g, '|')));
  function body(markdown) {
    const lines = markdown.replace(/\r\n?/g, '\n').split('\n'),
      out = [];
    let i = 0;
    const table = (j) =>
      /^\s*\|/.test(lines[j]) && /^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/.test(lines[j + 1] || '');
    const special = (j) =>
      /^(?:\x60{3,}|~{3,}|#{1,6}\s|>\s?|---$|\s*[-*+]\s|\s*\d+\.\s|\$\$|\\\[)/.test(lines[j]) || table(j);
    while (i < lines.length) {
      const line = lines[i++];
      if (!line.trim()) continue;
      let m;
      if ((m = line.match(/^(\x60{3,}|~{3,})(.*)$/))) {
        const code = [];
        while (i < lines.length && lines[i].trim() !== m[1]) code.push(lines[i++]);
        i++;
        out.push(
          '<div class="code"><div class="bar">' +
            esc(m[2].trim() || '代码') +
            '<button data-code>' +
            copyIcon +
            '复制代码</button></div><pre><code>' +
            esc(code.join('\n')) +
            '</code></pre></div>',
        );
      } else if (table(i - 1)) {
        const row = (line, tag) =>
          '<tr>' +
          cells(line)
            .map((v) => '<' + tag + '>' + v + '</' + tag + '>')
            .join('') +
          '</tr>';
        i++;
        out.push('<div class="scroll"><table><thead>' + row(line, 'th') + '</thead><tbody>');
        while (i < lines.length && /^\s*\|/.test(lines[i])) out.push(row(lines[i++], 'td'));
        out.push('</tbody></table></div>');
      } else if ((m = line.match(/^(#{1,6})\s+(.+)/))) {
        const h = Math.min(4, Math.max(2, m[1].length - 1));
        out.push('<h' + h + '>' + inline(m[2]) + '</h' + h + '>');
      } else if (/^(---|\*\*\*)$/.test(line)) out.push('<hr>');
      else if (/^>\s?/.test(line)) {
        const quote = [line.slice(1).trim()];
        while (i < lines.length && lines[i].startsWith('>')) quote.push(lines[i++].slice(1).trim());
        out.push('<blockquote>' + quote.map((v) => inline(v)).join('<br>') + '</blockquote>');
      } else if ((m = line.match(/^\s*(\d+\.|[-*+])\s+(.*)$/))) {
        const ordered = /^\d/.test(m[1]),
          tag = ordered ? 'ol' : 'ul',
          re = ordered ? /^\s*\d+\.\s+(.*)$/ : /^\s*[-*+]\s+(.*)$/;
        out.push(
          '<' +
            tag +
            (ordered ? ' start="' + parseInt(m[1], 10) + '"' : '') +
            '><li>' +
            inline(m[2]) +
            '</li>',
        );
        while (i < lines.length && (m = lines[i].match(re))) {
          i++;
          out.push('<li>' + inline(m[1]) + '</li>');
        }
        out.push('</' + tag + '>');
      } else if (line.startsWith('$$') || line.startsWith('\\[')) {
        const end=line.startsWith('$$')?'$$':'\\]';
        const formula = [line];
        while (!formula.at(-1).trim().endsWith(end) || (formula.length === 1 && line.trim().length === 2)) {
          if (i >= lines.length || !lines[i].trim()) break;
          formula.push(lines[i++]);
        }
        out.push('<pre class="math">' + text(formula.join('\n').replace(/^\$\$|\$\$$|^\\\[|\\\]$/g, '')) + '</pre>');
      } else {
        const block = [line];
        while (i < lines.length && lines[i].trim() && !special(i)) block.push(lines[i++]);
        out.push('<p>' + block.map((v) => inline(v)).join('<br>') + '</p>');
      }
    }
    return out.join('');
  }
  const css = `
:root{--paper:white;--ink:#171717;--muted:#666;--soft:#f4f4f4;--line:#e6e6e6;--accent:#137660;color-scheme:light}
:root.dark{--paper:#212121;--ink:#ececec;--muted:#bbb;--soft:#303030;--line:#444;--accent:#78dbc0;color-scheme:dark}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.74 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
header,nav,button,.bar,.tools{display:flex;align-items:center}header{position:sticky;top:0;background:var(--paper);border-bottom:1px solid var(--line);height:64px;padding:0 22px;gap:12px;z-index:2}
button,input{font:inherit;color:inherit;background:none;border:0;border-radius:9px}button{font-size:14px;cursor:pointer;gap:6px;padding:7px 10px;white-space:nowrap}button:hover,nav a:hover{background:var(--soft)}header strong{white-space:nowrap;text-overflow:ellipsis;overflow:hidden;font-size:17px;font-weight:550}header .right{margin-left:auto}
nav{position:fixed;top:64px;bottom:0;left:0;z-index:1;width:272px;flex-direction:column;align-items:stretch;padding:22px 14px;background:var(--paper);border-right:1px solid var(--line);overflow:auto}nav label{font-weight:600;font-size:14px;padding:0 9px;color:var(--muted)}nav a{color:inherit;text-decoration:none;display:block;font-size:14px;border-radius:10px;padding:9px;margin-bottom:4px;overflow-wrap:anywhere}nav a[hidden]{display:none}nav a.active{background:var(--soft);font-weight:600}nav small{color:var(--muted);font:12px/1.5 monospace;padding-right:8px}input{border:1px solid var(--line);width:100%;padding:7px 10px;font-size:14px;margin:10px 0 17px}body.closed nav{display:none}
main{max-width:816px;margin:auto;padding:30px 24px 120px;overflow-wrap:anywhere}section{margin-left:272px}body.closed section{margin-left:0}aside{color:var(--muted);font-size:13px;line-height:1.7;margin-bottom:28px}details{border:1px solid var(--line);border-radius:13px;padding:11px 15px}summary{cursor:pointer;font-weight:550}summary span{color:var(--accent)}article{margin:0 0 30px;scroll-margin-top:89px;min-width:0}.user{display:flex;flex-direction:column;align-items:flex-end}.bubble{white-space:pre-wrap;padding:10px 19px;border-radius:23px;background:var(--soft);max-width:81%}
p,blockquote,ul,ol,.scroll,.code,pre{margin:0 0 17px}h2,h3,h4{line-height:1.45;margin:26px 0 10px;font-weight:650}h2{font-size:22px}h3{font-size:19px}h4{font-size:17px}.answer>:first-child{margin-top:0}.answer>:last-child{margin-bottom:0}blockquote{border-left:3px solid var(--line);padding-left:16px}ul,ol{padding-left:24px}li{margin:4px 0}hr{border:0;border-top:1px solid var(--line);margin:24px 0}.answer a,aside a{color:var(--accent);text-underline-offset:3px}.scroll,pre{overflow:auto;max-width:100%}table{border-collapse:collapse;width:100%;font-size:14.5px;font-variant-numeric:tabular-nums;line-height:1.6}th,td{text-align:left;vertical-align:top;border-bottom:1px solid var(--line);padding:11px 14px 11px 0;min-width:5em;word-break:normal;overflow-wrap:normal}th{font-weight:600;white-space:nowrap}code{font: .9em/1.65 ui-monospace,Consolas,monospace;background:var(--soft);padding:2px 5px;border-radius:5px}.code{background:var(--soft);border-radius:15px;overflow:hidden}.bar{justify-content:space-between;font-size:13px;font-weight:600;padding:4px 10px 4px 16px}.bar button{font-size:12px}.bar svg{width:14px}.code pre{padding:10px 17px 18px;margin:0}pre code{padding:0}.math{font-family:Cambria,Georgia,serif;font-size:1.06em;white-space:pre-wrap}.tools{margin:7px -5px 0;color:var(--muted);gap:4px}.tools button{font-size:12px;padding:5px}.tools span,small{font-size:12px;color:var(--muted)}.tools span{visibility:hidden}article:hover .tools span{visibility:visible}.hint{font-size:13px;color:var(--muted);margin:8px 0}#toast{position:fixed;bottom:24px;left:50%;transform:translateX(-50%);background:var(--ink);color:var(--paper);border-radius:16px;padding:7px 20px;font-size:14px;z-index:4}
@media(max-width:1050px){section{margin:0}nav{box-shadow:8px 8px 40px #0001}}@media(max-width:620px){header{gap:3px;height:55px;padding:0 7px}header strong{font-size:14px}nav{top:55px}header button{font-size:13px;padding:6px}main{padding:18px 16px 60px}.bubble{max-width:91%}table{font-size:14px}.desktop{display:none}}
.typeset{font:inherit;font-size:1.1em}pre.typeset{padding:12px 0;text-align:center;background:none}
.continuous article.assistant:has(+article.assistant){margin-bottom:13px}
.continuous article.assistant:has(+article.assistant)>.tools{display:none}
.continuous article.assistant:has(+article.assistant):hover>.tools{display:flex}
@media print{nav,header,.tools,button,#toast{display:none!important}section{margin:0}main{padding:0;max-width:none}.scroll,pre{overflow:visible;white-space:pre-wrap}table{font-size:10pt}tr{break-inside:avoid}}
`;
  function client() {
    const q = (s) => document.querySelector(s);
    const small = () => innerWidth <= 1050;
    if (small()) document.body.classList.add('closed');
    q('#toc').onclick = () => document.body.classList.toggle('closed');
    q('#theme').onclick = () => {
      q('#theme').textContent = document.documentElement.classList.toggle('dark') ? '浅色' : '深色';
    };
    const entries = Array.from(document.querySelectorAll('nav a'));
    const messages = document.querySelectorAll('article');
    const payload = JSON.parse(q('#payload').textContent);
    // Recreate notation with native MathML. No attributes, scripts or URLs
    // from the source page are copied. Copy and Markdown keep the original TeX.
    if(payload.math?.length){
      const trees=new Map(payload.math);
      function build(tree,depth=0){
        if(typeof tree==='string')return document.createTextNode(tree);
        const [tag,...children]=tree;
        if(depth>48 || typeof tag!=='string'||!/^(?:math|semantics|mrow|mi|mo|mn|ms|mtext|mfrac|mroot|msqrt|msub|msup|msubsup|mover|munder|munderover|mtable|mtr|mtd|mspace|mpadded|mstyle|mphantom|mmultiscripts|mprescripts|none)$/.test(tag))throw Error();
        const el=document.createElementNS('http://www.w3.org/1998/Math/MathML',tag);
        for(const child of children)el.append(build(child,depth+1));
        return el;
      }
      for(const el of document.querySelectorAll('.math')){
        const tex=el.textContent.trim(),tree=trees.get(tex);
        if(!tree||tree[0]!=='math')continue;
        try{
          const rendered=build(tree);
          if(el.tagName==='PRE')rendered.setAttribute('display','block');
          el.title=tex;
          el.replaceChildren(rendered);
          el.classList.add('typeset');
        }catch{ /* Leave the original source in place. */ }
      }
    }
    q('#filter').oninput = (e) => {
      const term = e.target.value.trim().toLowerCase();
      for (const a of entries) {
        const start = Number(a.dataset.from),
          end = Number(a.dataset.to);
        a.hidden =
          !!term &&
          !a.textContent.toLowerCase().includes(term) &&
          !payload.texts.slice(start, end).some((t) => t.toLowerCase().includes(term));
      }
    };
    for (const a of entries)
      a.onclick = () => {
        if (small()) document.body.classList.add('closed');
      };
    let last = -1;
    function highlight() {
      let lo = 0,
        hi = entries.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (messages[entries[mid].dataset.from].getBoundingClientRect().top < innerHeight * 0.36)
          lo = mid + 1;
        else hi = mid;
      }
      const i = Math.max(0, lo - 1);
      if (i === last) return;
      entries[last]?.classList.remove('active');
      entries[i]?.classList.add('active');
      last = i;
    }
    addEventListener('scroll', highlight, { passive: true });
    highlight();
    if (payload.report) q('#report').onclick = () => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([JSON.stringify(payload.report, null, 2)], {type:'application/json'}));
      a.download='ThreadPick-lineage.json';
      a.click();
      setTimeout(()=>URL.revokeObjectURL(a.href),30000);
    };
    q('#md').onclick = () => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(
        new Blob([payload.markdown], { type: 'text/markdown;charset=utf-8' }),
      );
      a.download = 'ThreadPick.md';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    };
    let timer;
    document.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-copy],[data-code]');
      if (!b) return;
      const value = b.hasAttribute('data-code')
        ? b.closest('.code').querySelector('pre').textContent
        : payload.texts[b.dataset.copy];
      let done = false;
      try {
        await navigator.clipboard.writeText(value);
        done = true;
      } catch {
        const t = document.createElement('textarea');
        t.value = value;
        document.body.appendChild(t);
        t.select();
        try {
          done = document.execCommand('copy');
        } catch {}
        t.remove();
      }
      q('#toast').textContent = done ? '已复制' : '请手动选择文本复制';
      q('#toast').hidden = false;
      clearTimeout(timer);
      timer = setTimeout(() => (q('#toast').hidden = true), 1700);
    });
  }
  function contentFor(r) {
    return r.role === 'user'
      ? '<div class="bubble">' + esc(r.text) + '</div>'
      : '<div class="answer">' + body(r.text || '〔未读取到正文〕') + '</div>';
  }
  function render({
    title,
    rows,
    markdown,
    warnings = [],
    scope = '当前会话 · 离线副本',
    source = '',
    extra = [],
    report,
    math,
    continuous=false,
    downloads,
  }) {
    const safeSource = /^https:\/\/(?:chatgpt\.com|chat\.openai\.com|gemini\.google\.com)\/[\w/-]+$/.test(source)
      ? source
      : '';
    const starts = [];
    const messages = rows
      .map((r, i) => {
        const user = r.role === 'user';
        if (user || r.label || i === 0) starts.push(i);
        const content = contentFor(r);
        const fileLinks = (downloads?.get(i) || []).map(({path, name, kind}) => {
          // Only paths allocated by the live ZIP writer, never a link from message text.
          if (!/^(?:\.\.\/\.\.\/)?files\/[1-9]\d*\/[^/\\]+$/.test(path)) return '';
          const href = path.split('/').map(encodeURIComponent).join('/');
          return '<div class="hint"><a download="' + esc(name) + '" href="' + esc(href) + '">' +
            (kind === 'local_snapshot' ? '本地固定副本 · ' : '离线文件 · ') + esc(name) + '</a></div>';
        }).join('');
        const flags = [
          ...(r.flags || []),
          r.only ? '仅在' + r.only + '读取到' : '',
          r.role ? '' : '作者待确认',
        ].filter(Boolean);
        return (
          '<article id="m' +
          i +
          '" class="' +
          (user ? 'user' : 'assistant') +
          '" aria-label="' +
          (user ? '用户' : r.role ? '助手' : '待核对') +
          '">' +
          content +
          (r.conflict
            ? '<details><summary>另一个版本</summary>' + body(r.conflict) + '</details>'
            : '') +
          fileLinks +
          (flags.length ? '<div class="hint">' + esc(flags.join(' · ')) + '</div>' : '') +
          '<div class="tools"><button data-copy="' +
          i +
          '" title="复制原文" aria-label="复制原文">' +
          copyIcon +
          '</button><span>#' +
          (i + 1) +
          '</span></div></article>'
        );
      })
      .join('');
    const links = starts
      .map(
        (n, i) =>
          '<a href="#m' +
          n +
          '" data-from="' +
          n +
          '" data-to="' +
          (starts[i + 1] ?? rows.length) +
          '"><small>' +
          String(i + 1).padStart(2, '0') +
          '</small>' +
          esc(rows[n].label || rows[n].text.trim().slice(0, 34) || '开头') +
          '</a>',
      )
      .join('');
    const data = JSON.stringify({ texts: rows.map((r) => r.text || ''), markdown, report, math })
      .replace(/</g, '\\u003c')
      .replace(/>/g, '\\u003e')
      .replace(/&/g, '\\u0026');
    return (
      '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none';style-src 'unsafe-inline';script-src 'unsafe-inline';base-uri 'none';form-action 'none'\"><title>" +
      esc(title) +
      '</title><style>' +
      css +
      '</style></head><body' + (continuous?' class="continuous"':'') + '>' +
      '<header><button id="toc" aria-label="切换目录"><svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="1.5" y="2" width="17" height="16" rx="3"/><path d="M8 2V18"/></svg></button><strong>' +
      esc(title) +
      '</strong><button id="theme" class="right">深色</button>' +
      (report?'<button id="report">核对报告</button>':'') +
      '<button id="md">↓ Markdown</button></header>' +
      '<nav><label for="filter">对话目录</label><input id="filter" placeholder="搜索提问和回复" type="search">' +
      links +
      '</nav><section><main><aside><details><summary><span>' +
      esc(scope) +
      '</span>　' +
      (warnings.length ? '有待核对项 · 展开查看' : '查看说明') +
      '</summary>' +
      warnings.map((v) => '<p>' + esc(v) + '</p>').join('') +
      (safeSource
        ? '<a href="' + esc(safeSource) + '" rel="noreferrer noopener" target="_blank">打开原会话 ↗</a>'
        : '') +
      '</details></aside>' +
      messages +
      (extra.length
        ? '<details><summary>未定位片段 · ' +
          extra.length +
          '</summary>' +
          extra.map((r) => '<p>' + esc(r.text) + '</p>').join('') +
          '</details>'
        : '') +
      '</main></section><div id="toast" hidden></div><script id="payload" type="application/json">' +
      data +
      '</script><script>(' +
      client.toString() +
      ')()</script></body></html>'
    );
  }
  globalThis.threadPickPage = { render, contentFor };
})();
