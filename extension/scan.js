/* ThreadPick 0.7.1 · ChatGPT 对话导出 | 按当前打开的一个会话导出 Markdown。
   仅处理网页渲染的内容。无网络接口调用、无第三方脚本、无凭据读取。
   普通扫描 → 反向慢扫 → 顺序比对 → 定点补扫 → 下载一份文件。 */
void (function localChatMarkdown() {
  'use strict';
  const origin=location.origin, path=location.pathname.replace(/\/+$/,'');
  const match=path.match(/\/(?:c|share|chat|conversation|thread)\/([a-zA-Z0-9_-]+)$/);
  if(!/^https:\/\/(?:(?:www\.)?chatgpt\.com|chat\.openai\.com)$/.test(origin) || !match){
    alert('请打开有独立网址的 ChatGPT 会话后再运行。');return;
  }
  const id=match[1], canonical=origin+path, panelId='local-chat-export-v2';
  const onTarget=()=>location.origin===origin && location.pathname.replace(/\/+$/,'')===path;
  const audit=typeof chrome!=='undefined' && chrome.runtime?.id && globalThis.threadPickAudit;
  const capture=audit && globalThis.threadPickCapture;
  if(capture)delete globalThis.threadPickCapture;
  const media=capture&&globalThis.threadPickTraceData?.media;
  const direct=audit?.start;
  if(audit)audit.start=false;
  if(document.getElementById(panelId)){
    if(capture){capture.finish({error:'已有扫描任务，请先关闭原面板。'});return}
    if(direct && globalThis.threadPickStart)globalThis.threadPickStart();
    else alert('导出面板已打开，请查看右下角。');
    return;
  }
  const q = (node, sel) => node.querySelector(sel);
  const qa = (node, sel) => Array.from(node.querySelectorAll(sel));
  const attr = (node, key) => node && node.getAttribute(key) || '';
  const tick = String.fromCharCode(96);
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const roles = '[data-message-author-role="user"],[data-message-author-role="assistant"]';
  const shells = '[data-testid^="conversation-turn-"],[data-turn="user"],[data-turn="assistant"],article[data-turn-id],section[data-turn-id]';
  const formula = '.katex-display,.katex,math,[data-math],[data-tex],[data-latex],mjx-container';
  const prose = '.markdown,.markdown-body,.prose,[data-message-content],[data-testid="message-content"],[class*="markdown-body"],[class*="MarkdownBody"]';
  const skipped = 'time,nav,form,textarea,[data-testid="composer"],[data-testid="message-actions"],[data-testid="copy-message-button"],[role="toolbar"],[role="menu"],[aria-label="Message actions"],[aria-label="消息操作"],style,script,template,noscript,svg,textarea,input,select,nav,[hidden],[aria-hidden="true"],.sr-only,[contenteditable="true"],[data-testid="copy-turn-action-button"],[data-testid="good-response-turn-action-button"],[data-testid="bad-response-turn-action-button"]';
  const mathSkip = skipped.replace(',svg,',',');
  const nameOf = role => role === 'user' ? '用户' : role === 'assistant' ? '助手' : '待核对';
  function outer(list) {
    const set = new Set(list);
    return list.filter(el => {
      for (let p = el.parentElement; p; p = p.parentElement) if (set.has(p)) return false;
      return true;
    });
  }
  const plain = text => String(text || '').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ');
  const compact = text => plain(text).replace(/\s+/g, ' ').trim();
  const txt = el => plain(el.innerText || el.textContent);
  const cut = (s, n) => s.length > n ? s.slice(0,n) + '…' : s;
  const escapeTag = s => s.replace(/</g, '&lt;').replace(/>/g, '&gt;');
  function linkTarget(a) {
    const raw = attr(a,'href').trim();
    if (!raw || /^#/.test(raw)) return '';
    try {
      const u = new URL(raw, canonical);
      if ((u.origin===origin&&/^\/(?:backend-api\/(?:estuary|files)|files)\//.test(u.pathname)) ||
          /(^|\.)oaiusercontent\.com$/i.test(u.hostname) || (a.hasAttribute('download')&&u.search))return '';
      if (!['http:', 'https:', 'mailto:', 'sandbox:'].includes(u.protocol) || u.username || u.password) return '';
      if (/^(?:files\.oaiusercontent\.com|.*\.blob\.core\.windows\.net)$/.test(u.hostname) ||
          /(?:[?&])(?:sig|signature|token|access_token|x-amz-signature|x-goog-signature)=/i.test(u.search)) {
        return '';
      }
      return u.href.replace(/[()<>\s]/g, c => '%' + c.charCodeAt(0).toString(16));
    } catch { return ''; }
  }
  function fenceFor(text, min) {
    let width = min;
    for (const m of text.matchAll(/\x60+/g)) width = Math.max(width, m[0].length + 1);
    return tick.repeat(width);
  }
  function formatCode(pre, flags) {
    let code = q(pre,'code'), cm = pre.matches('.cm-content') ? pre : q(pre,'.cm-content');
    const lang = ((attr(code,'class') + ' ' + attr(pre,'class')).match(/(?:lang|language)-([\w.+#-]+)/i) || [])[1] ||
      (attr(pre,'data-language') || attr(code,'data-language')).replace(/[^\w.+#-]/g,'');
    let raw;
    if (cm && q(cm,'.cm-line')) {
      raw = qa(cm,'.cm-line').map(line => line.textContent).join('\n');
      if (q(cm,'.cm-gap')) flags.add('代码块只加载了部分行');
    } else if (code) {
      raw = code.textContent;
      if (q(code,'br')) raw = code.innerText || raw;
    } else {
      raw = Array.from(pre.childNodes).filter(n => !n.matches?.('button,[role="button"]') &&
          !n.querySelector?.('button')).map(n => n.textContent).join('');
      if (!raw.trim()) raw = txt(pre);
      flags.add('请对照原页面检查代码块');
    }
    raw = String(raw || '').replace(/\r\n?/g,'\n');
    const fence = fenceFor(raw, 3);
    return '\n\n' + fence + lang + '\n' + raw + (raw.endsWith('\n')?'':'\n') + fence + '\n\n';
  }
  function asMarkdown(root, flags, visited) {
    const children = node => Array.from(node.childNodes, walk).join('');
    const block = s => s.trim() ? '\n\n' + s.trim() + '\n\n' : '';
    function walk(n) {
      if (n.nodeType === 3) return escapeTag(plain(n.nodeValue).replace(/[ \t\r\n]+/g,' '));
      if (n.nodeType !== 1 || n.matches(skipped) && !(n.matches(formula)&&!n.matches(mathSkip))) return '';
      const tag = n.tagName.toLowerCase();
      if (n.matches(formula)) {
        visited?.add(n);
        const source = q(n,'annotation[encoding="application/x-tex" i],annotation[encoding="application/tex" i]');
        let tex = source?.textContent.trim();
        for(const key of ['data-tex','data-latex','data-math','alttext']){
          if(tex)break;
          tex=(attr(n,key).trim() || attr(q(n,'['+key+']'),key).trim());
          if(/^(?:true|false|inline|display|block)$/.test(tex))tex='';
        }
        const display='.katex-display,[display="block"],mjx-container[display="true"],[data-math="display"]';
        const big=n.matches(display)||q(n,display)||tex.startsWith('$$')||tex.startsWith('\\[');
        for(const [a,b] of [['$$','$$'],['\\[','\\]'],['\\(','\\)'],['$','$']]){
          if(tex.startsWith(a)&&tex.endsWith(b)){tex=tex.slice(a.length,-b.length).trim();break}
        }
        if(tex&&media)media.collectMath(n,tex);
        if(tex)return big ? block('$$\n'+tex+'\n$$') : '$'+tex+'$';
        flags.add('公式缺少 TeX 原文');
        const alt=attr(n,'aria-label')||compact(txt(q(n,'.katex-html')||n));
        return '〔公式缺少 TeX 原文〕'+escapeTag(alt);
      }
      if (n.matches('.whitespace-pre-wrap,.whitespace-pre-line') && !q(n,'pre,table,button,a,code,br,'+formula) && n.textContent) return plain(n.textContent);
      if (tag === 'br') return '  \n';
      if (tag === 'hr') return block('---');
      if (tag === 'pre' || n.matches('.cm-content')) return formatCode(n,flags);
      if (tag === 'code') {
        const s = n.textContent, f = fenceFor(s,1);
        const pad = /^[ \x60]|[ \x60]$/.test(s)?' ':'';
        return f + pad + s + pad + f;
      }
      if (tag === 'img' || tag === 'video' || tag === 'audio' || tag === 'canvas') {
        flags.add('媒体仅保留说明');
        return '〔媒体 · '+escapeTag(attr(n,'alt')||attr(n,'aria-label')||tag)+'〕';
      }
      if (tag === 'button' || attr(n,'role') === 'button' && tag !== 'a') {
        const label = compact(txt(n)) || attr(n,'aria-label');
        if (/^(?:下载|Download)\s*.{1,200}\.[a-z0-9]{2,8}$/i.test(label)) { flags.add('附件仅保留名称'); return '〔'+escapeTag(label)+'〕'; }
        if (/^(复制|拷贝|重试|分享|编辑|朗读|更多操作|copy|edit|read aloud|retry|share)(?:$|代码| code)/i.test(label)) return '';
        if (label && (/\.[a-z0-9]{2,7}(?:$|\s)/i.test(label) || n.matches('[data-testid*="citation"],[data-testid*="file"]'))) {
          flags.add('附件或来源按钮仅保留名称');
          return '〔'+escapeTag(label)+'〕';
        }
        return '';
      }
      if (tag === 'table') {
        const rows = Array.from(n.rows || qa(n,'tr'), row =>
          Array.from(row.cells || qa(row,'th,td'), cell => {
            if (cell.colSpan > 1 || cell.rowSpan > 1) flags.add('表格含合并单元格');
            return children(cell).trim().replace(/\n+/g,'<br>').replace(/\|/g,'\\|');
          }));
        if (!rows.length) return block(txt(n));
        const width = Math.max(...rows.map(row => row.length));
        const line = row => '| ' + Array.from({length:width}, (_,i) => row[i] || '').join(' | ') + ' |';
        const lines = rows.map(line);
        if (!q(n,'th')) lines.unshift(line([]));
        lines.splice(1,0,line(Array(width).fill('---')));
        return block(lines.join('\n'));
      }
      if (tag === 'ul' || tag === 'ol') {
        let idx = Number(attr(n,'start') || 1);
        const rows = Array.from(n.children).filter(e => e.tagName === 'LI').map(li => {
          if (attr(li,'value')) idx = Number(attr(li,'value'));
          const marker = tag === 'ol' ? String(idx++) + '. ' : '- ';
          const value = children(li).trim().replace(/\n{3,}/g,'\n\n');
          return marker + value.replace(/\n/g,'\n'+' '.repeat(marker.length));
        });
        return block(rows.join('\n'));
      }
      if (tag === 'details' && !n.open) {
        flags.add('有折叠内容');
        return block('〔折叠〕'+compact(q(n,'summary')?.textContent));
      }
      const v = children(n), s = v.trim();
      if (tag === 'a') {
        const url = linkTarget(n);
        const label = (s || attr(n,'aria-label') || attr(n,'download') || url).replace(/[\[\]]/g,'\\$&');
        if (attr(n,'href') && !url && !attr(n,'href').startsWith('#')) flags.add('临时或不支持的链接仅保留标签');
        return url ? '['+label+']('+url+')' : label;
      }
      if (/^h[1-6]$/.test(tag)) return block('#'.repeat(Math.min(6,2+Number(tag[1])))+' '+s);
      if (tag === 'blockquote') return block(s.split('\n').map(x => '> '+x).join('\n'));
      if (tag === 'strong' || tag === 'b') return s ? '**'+s+'**' : '';
      if (tag === 'em' || tag === 'i') return s ? '*'+s+'*' : '';
      if (tag === 'del' || tag === 's') return s ? '~~'+s+'~~' : '';
      if (tag === 'sup' || tag === 'sub') return '<'+tag+'>'+s+'</'+tag+'>';
      if (/^(p|section|article|figure|figcaption|div|dl|dt|dd)$/.test(tag)) return block(v);
      return v;
    }
    // 只合并代码围栏外由嵌套块生成的空行。
    let inFence = '', blanks = 0;
    return walk(root).trim().split('\n').filter(line => {
      if (inFence) { if (line.trim() === inFence) inFence = ''; return true; }
      const open = line.match(/^\s*(\x60{3,})/);
      if (open) inFence = open[1];
      if (line.trim()) { blanks = 0; return true; }
      return ++blanks < 2;
    }).join('\n');
  }
  function extract(row, role, whole=false) {
    const flags = new Set();
    const authorRoots = outer([...(row.matches(roles)?[row]:[]), ...qa(row,roles)])
      .filter(el => attr(el,'data-message-author-role') === role && !el.closest('[hidden],[aria-hidden="true"]'));
    // Keep formula siblings without walking unrelated UI, tool or hidden subtrees.
    const mathRoots = outer([...(row.matches(formula)?[row]:[]),...qa(row,formula)].filter(e=>
      !e.closest(mathSkip+',button,pre,code,details:not([open])') &&
      (!e.closest('[data-message-author-role]')||authorRoots.some(a=>a.contains(e)))));
    const sources = authorRoots.length ? outer([...authorRoots,...mathRoots])
      .sort((a,b)=>a===b?0:a.compareDocumentPosition(b)&4?-1:1) : [row];
    const chunks = [], visited=new Set();
    for (const el of sources) {
      const isUser = role === 'user';
      const spots = isUser ? qa(el,'.whitespace-pre-wrap,[data-testid="user-message"]') : [];
      const blocks = whole || el.matches(formula) ? [] : outer(spots.length ? spots : qa(el,prose));
      if(blocks.length){
        for(const m of mathRoots)if(el.contains(m)&&!blocks.some(b=>b.contains(m)||m.contains(b)))blocks.push(m);
        blocks.sort((a,b)=>a===b?0:a.compareDocumentPosition(b)&4?-1:1);
      }
      const outside=blocks.length && qa(el,'p,pre,table,ul,ol,.whitespace-pre-wrap').some(p=>
        !p.closest('[hidden],[aria-hidden="true"],button,[role="toolbar"],.sr-only') && compact(p.textContent) &&
        !blocks.some(b=>b.contains(p)||(!b.matches(formula)&&p.contains(b))));
      if (blocks.length && !outside) {
        for (const b of blocks) {
          if (b.closest('[hidden],[aria-hidden="true"]')) continue;
          const raw = isUser && spots.length && !b.matches(formula) && !q(b,'pre,table,'+formula) ? (q(b,'br') ? txt(b) : plain(b.textContent)) : asMarkdown(b,flags,visited);
          if (raw.trim()) chunks.push(raw);
        }
      } else {
        let content = isUser && el.matches('.whitespace-pre-wrap,.whitespace-pre-line') && !q(el,'pre,table,'+formula) ? plain(el.textContent) : asMarkdown(el,flags,visited);

        // Some layouts wrap the selectable user text in a button-like bubble.
        if (!content.trim() && isUser) {
          const text=el.cloneNode(true);
          for(const control of qa(text,'button,svg,script,style,nav,form,textarea,[hidden],[aria-hidden="true"],.sr-only,[role="toolbar"]'))control.remove();
          content=plain(text.textContent).trim();
          if(content)flags.add('用户气泡按纯文本读取');
        }
        if (content) { chunks.push(content); }
      }
    }
    if(mathRoots.some(m=>!visited.has(m)))flags.add('公式节点未能定位到正文');
    const body = chunks.join('\n\n').replace(/^\n+|\n+$/g,'');
    const extras = new Set();
    for (const el of qa(row,'a[download],img[alt],button,[data-testid*="file"],[data-testid*="attachment"],a[href^="sandbox:"]')) {
      if (whole || el.closest('[hidden],[aria-hidden="true"],.sr-only,pre') || el.closest(prose)) continue;
      const label = compact(attr(el,'download') || attr(el,'alt') || txt(el) || attr(el,'aria-label'));
      const file = el.matches('a[download],[data-testid*="file"],[data-testid*="attachment"],a[href^="sandbox:"]') ||
         /\.[a-zA-Z0-9]{2,7}(?:\s|$)/.test(label);
      if (!file && el.tagName !== 'IMG') continue;
      if (!label || /^(?:avatar|用户头像|个人资料照片|profile picture|favicon)$/i.test(label) || body.includes(label)) continue;
      extras.add('〔'+(file?'附件':'图片')+' · '+escapeTag(label)+'〕');
      flags.add('附件或图片仅保留说明');
    }
    if (qa(row,'button,[role="button"]').some(el => /^(?:显示更多|展开全文|展开全部|show more|read more|continue generating|继续生成|重新加载)$/i.test(compact(txt(el))))) flags.add('可能有折叠或未生成完的内容');
    if (q(row,'[class*="line-clamp-"]:not([class*="line-clamp-none"])')) {
      for (const el of qa(row,'[class*="line-clamp-"]')) if (el.scrollHeight > el.clientHeight+3 && !el.closest('button,a')) flags.add('检测到折叠文本');
    }
    if (q(row,'[aria-busy="true"],.result-streaming,.cm-gap')) flags.add('可能仍在加载');
    const text = [...extras,body].filter(Boolean).join('\n\n');
    return {text, flags:[...flags]};
  }
  function getTitle() {
    let t=compact(document.title).replace(/^ChatGPT\s*[-–—|·:：]\s*/i,'').replace(/\s*[-–—|·:：]\s*ChatGPT(?:\s+Work)?$/i,'');
    if(!t || /^(ChatGPT|New chat|新聊天|ChatGPT Work)$/i.test(t)) {
      const active=qa(document,'a[aria-current="page"],a[aria-current="true"]').find(a=>attr(a,'href').split('?')[0].endsWith(path));
      t=compact(active?.textContent || q(document,'[data-testid="conversation-title"]')?.textContent);
    }
    return t || 'ChatGPT-'+id.slice(0,10);
  }
  const ignore='nav,aside,dialog,form,textarea,[contenteditable="true"],[role="dialog"],[role="navigation"],[role="menu"],[role="textbox"],[role="complementary"],[hidden],[aria-hidden="true"],[inert],[data-testid="sidebar"],[data-testid="history-sidebar"],[id="sidebar"],[id="stage-slideover-sidebar"],.sidebar,[data-sidebar="sidebar"],[data-testid="composer"],[data-testid="composer-container"],#prompt-textarea,#'+panelId;
  const markerSel=roles+','+shells+',[data-author-role],[data-author="user"],[data-author="assistant"],[data-role="user"],[data-role="assistant"],[data-testid="user-message"],[data-testid="assistant-message"],[data-testid="user-turn"],[data-testid="assistant-turn"],[data-testid="conversation-turn"],[data-message-id],[data-turn-id],[data-message-role],[data-message-type="user"],[data-message-type="assistant"]';
  const uiSel='[data-testid*="copy-turn"],[data-testid*="copy-message"],[aria-label*="复制"],[aria-label*="Copy" i],button[title*="复制"],button[title*="Copy" i]';
  // Alignment alone also matches toolbars and code headers.
  const aligned='[class*="justify-end"],[class*="self-end"]';
  const bubbleSel='.whitespace-pre-wrap,.whitespace-pre-line,[class*="user-message" i],[class*="userMessage" i],[class*="user-bubble" i],[class*="userBubble" i],[class*="user-query" i],[class*="message-user" i],[data-testid*="user-message"],[class*="bg-token-message-surface"]';
  const rendered=prose+',[class*="markdown" i],[class*="message-content" i],[class*="messageContent" i],[class*="assistant-message" i],[class*="assistantMessage" i],[class*="message-assistant" i]';
  const semantic='article,[role="article"],[role="listitem"],[data-item-index],[data-index],[data-testid="message"],[data-testid="chat-message"],[aria-roledescription="message"],[class*="conversation-turn" i]';
  const classUI='script,style,template,button,select,svg,[role="button"],header,footer,[role="toolbar"],[role="banner"],[role="status"],[aria-live="assertive"],.sr-only';
  const chromeText=/^(?:(?:你已达到|你已到达|此对话已达到).{0,12}(?:长度|上限)|you(?:'ve| have) reached the maximum length|ChatGPT (?:也可能|可能|can make mistakes)|今天\s*\d{1,2}:\d\d$|昨天\s*\d{1,2}:\d\d$|(?:用时|思考了?)\s*\d+(?:\s*(?:秒|分钟|小时|分)\s*\d*\s*秒?)?$|(?:you said|chatgpt said|你说|你说过|chatgpt 说|你问)[：:]?$)/i;
  const noChrome=el=>!el.closest(ignore) && !el.closest('pre,code,table,blockquote,li ul,li ol,button,[role="toolbar"]');
  const diag={scopes:0,markers:0,articles:0,prose:0,buttons:0,blocks:0,height:0,strategy:new Set()};
  function isShown(el) {
    if(!el || el.closest(ignore)) return false;
    const style=getComputedStyle(el);
    return style.display!=='none' && style.visibility!=='hidden' && (!el.getClientRects || el.getClientRects().length>0 || style.display==='contents');
  }
  function roleOf(el,guess=true) {
    if(!el)return '';
    for(const name of ['data-message-author-role','data-turn','data-author-role','data-role','data-author','data-message-role','data-message-type','data-testid']){
      const s=attr(el,name);
      if(/^(?:chat-)?user(?:-message|-turn)?$/i.test(s)||s==='human')return 'user';
      if(/^(?:chat-)?assistant(?:-message|-turn)?$/i.test(s)||s==='bot')return 'assistant';
    }
    const label=compact(attr(el,'aria-label')+' '+(q(el,'.sr-only,[data-testid="author-name"]')?.textContent||'')).slice(0,70);
    if(/^(?:你说|您说|你问|用户|you said|your message|user message)/i.test(label))return 'user';
    if(/^(?:chatgpt (?:said|说)|助手|assistant|chatgpt 回复)/i.test(label))return 'assistant';
    if(!guess)return '';
    const cls=attr(el,'class');
    if(/user[-_ ]?(?:message|bubble|query)|message[-_]?user|bg-token-message-surface/i.test(cls))return 'user';
    if(/self-end|justify-end|items-end/i.test(cls)&&!el.matches('pre,code,'+rendered)&&!q(el,'pre,code,'+rendered))return 'user';
    if(/assistant[-_]?message|message[-_]?assistant/i.test(cls))return 'assistant';
    if(q(el,'[aria-label*="好评"],[aria-label*="差评"],[aria-label*="朗读"],[aria-label*="good response" i],[data-testid*="good-response"]'))return 'assistant';
    if(q(el,'[aria-label*="编辑消息"],[aria-label*="Edit message" i]'))return 'user';
    if(el.matches(rendered)||q(el,rendered))return 'assistant';
    if(el.matches(bubbleSel)||q(el,bubbleSel))return 'user';
    return '';
  }
  function scrollHost(node) {
    let backup;
    for(let p=node;p && p!==document.body;p=p.parentElement || p.getRootNode?.()?.host){
      if(p.clientHeight<90 || p.scrollHeight<=p.clientHeight+3 || p.matches('pre,code,table,textarea'))continue;
      const overflow=getComputedStyle(p).overflowY;
      if(/^(auto|scroll|overlay)$/.test(overflow))return p;
      if(overflow==='hidden' && p.scrollTop>0 && !backup)backup=p;
    }
    return backup||document.scrollingElement||document.documentElement;
  }
  // 在公开的页面元素中寻找对话栏。没有 main 时，按对话特征、可视宽度和可滚动距离选择。
  function locate(manual) {
    const roots=[document.body];
    for(let n=0;n<roots.length && n<24;n++){
      for(const e of qa(roots[n],'*'))if(e.shadowRoot && !e.closest(ignore) && !roots.includes(e.shadowRoot))roots.push(e.shadowRoot);
    }
    diag.scopes=roots.length;
    let best=null;
    for(const scope of roots) {
      const scores=new Map();
      function score(e,amount) {
        const sc=scrollHost(e), base=scope===document.body?document.body:scope;
        const zone=(sc===document.scrollingElement || !scope.contains(sc))?(e.closest('main,[role="main"]')||base):sc;
        if(!scores.has(zone))scores.set(zone,{sc,zone,rank:0});
        scores.get(zone).rank+=amount;
      }
      if(manual && scope.contains(manual)){score(manual,1e8)}
      for(const [sel,points] of [[markerSel,100],[semantic,12],[rendered,15],[bubbleSel,8],[uiSel,10],['main,[role="main"]',3],['p,pre,blockquote',1]]){
        const candidates=qa(scope,sel);
        let accepted=0;
        for(const e of candidates){
          if(e.closest(ignore+',pre code,header,footer') || !isShown(e))continue;
          score(e,points);
          if(++accepted>45)break;
        }
      }
      if(!scores.size || Math.max(...[...scores.values()].map(x=>x.rank))<20) {
        for(const e of qa(scope,'div,section,main,[role="log"]')){
          if(e.clientHeight<150 || e.scrollHeight<=e.clientHeight+8 || e.closest(ignore) || !isShown(e))continue;
          if(/^(auto|scroll|overlay)$/.test(getComputedStyle(e).overflowY))score(e,24);
        }
      }
      for(const item of scores.values()){
        const r=item.sc.getBoundingClientRect(),w=window.innerWidth||1000;
        if(r.width && r.width<w*0.27)item.rank*=0.14;
        if(item.sc.scrollHeight>item.sc.clientHeight+5)item.rank+=7;
        if(!best || item.rank>best.rank)best=item;
      }
    }
    if(!best){
      const zone=q(document,'main,[role="main"]')||document.body;
      best={zone,sc:scrollHost(zone)};
    }
    diag.height=Math.round(best.sc.scrollHeight);
    if(manual && best.rank>=1e8)best.manual=true;
    return best;
  }
  const asList=(zone,sel)=>qa(zone,sel).filter(el=>!el.closest(ignore));
  const parents=(el,limit,depth=9)=>{
    const a=[]; for(let p=el;p && p!==limit && p!==document.body && a.length<depth;p=p.parentElement)a.push(p);return a;
  };
  // 从回复操作栏回溯至同一条消息，避开代码块自己的“复制”按钮。
  function copyBox(b,zone){
    for(const p of parents(b.parentElement,zone,10)){
      if(p.matches('nav,header,footer,pre,code,table'))return null;
      if(qa(p,uiSel).filter(x=>!x.closest('pre,code,table')).length>1)return null;
      if(p.matches('button,[role="button"],[role="toolbar"]'))continue;
      if(q(p,rendered+','+bubbleSel+',p,pre,table,blockquote') || Array.from(p.children).some(e=>!e.matches('button,[role="button"],[role="toolbar"],.sr-only') && !e.contains(b) && compact(e.textContent)))return p;
    }
    return null;
  }
  function readId(el) {
    // A turn ID may wrap multiple messages. Never compare it to a backup message ID.
    const nested=qa(el,'[data-message-id]').filter(e=>!e.closest('pre,code,[hidden],[aria-hidden="true"]'));
    const mid=attr(el,'data-message-id') || (nested.length===1?attr(nested[0],'data-message-id'):'');
    const value=mid || attr(el,'data-turn-id') || attr(el,'data-item-id');
    const test=attr(el,'data-testid').match(/^(?:conversation-turn|message|chat-message)-(\d+)$/);
    const n=test?.[1] ?? (attr(el,'data-item-index')||attr(el,'data-index')||attr(el,'aria-posinset'));
    const num=/^\d{1,8}$/.test(n)?Number(n):null;
    return {uid:value||'',mid,num};
  }
  function getRows(zone,manual=false) {
    const typed=asList(zone,markerSel).filter(e=>!e.closest('pre,code,table,header,footer') && isShown(e));
    const boxes=asList(zone,semantic).filter(el=>noChrome(el) && isShown(el) && !el.closest('ul,ol'));
    const copies=asList(zone,uiSel).filter(e=>!e.closest('pre,code,table,header,footer') && isShown(e));
    const styles=asList(zone,rendered+','+bubbleSel+','+aligned).filter(e=>{
      if(!noChrome(e)||e.closest('header,footer')||!isShown(e))return false;
      if(!e.matches(aligned)||e.matches(rendered+','+bubbleSel))return true;
      if(q(e,'pre,code,'+rendered+','+bubbleSel))return false;
      const copy=e.cloneNode(true);
      for(const control of qa(copy,'button,[role="toolbar"],.sr-only,svg,[hidden],[aria-hidden="true"]'))control.remove();
      return !!compact(copy.textContent)||!!q(copy,'img,video,canvas,'+formula);
    });
    diag.markers=Math.max(diag.markers,typed.length);
    diag.articles=Math.max(diag.articles,boxes.length);
    diag.prose=Math.max(diag.prose,styles.length);
    diag.buttons=Math.max(diag.buttons,copies.length);
    const chosen=new Map();
    const distinct=outer(typed.filter(el=>{
      const inside=qa(el,roles+',[data-author-role],[data-message-role]');
      const kinds=new Set(inside.map(e=>roleOf(e,false)).filter(Boolean));
      return kinds.size<2;
    }));
    const covered=el=>{
      for(let p=el;p;p=p.parentElement)if(chosen.has(p))return true;
      return false;
    };
    const ancestors=new Set();
    function add(el,mode) {
      if(!el || covered(el)||ancestors.has(el))return;
      chosen.set(el,mode);
      for(let p=el.parentElement;p && p!==zone;p=p.parentElement)ancestors.add(p);
    }
    for(const e of distinct){
      const parts=outer(qa(e,'[data-message-id]').filter(t=>!t.closest(ignore+',pre,code') && roleOf(t,false) && isShown(t)));
      if(parts.length>1)for(const part of parts)add(part,'消息标记');
      else add(e,'消息标记');
    }
    for(const e of outer(boxes.filter(el=>!covered(el)&&!ancestors.has(el)))){
      const count=qa(e,uiSel).filter(b=>!b.closest('pre,code,table')).length;
      if(count>1 || (q(e,'[class*="user-message" i],[class*="userBubble" i]') && q(e,rendered)))continue;
      if(compact(e.textContent)||q(e,'img,canvas,video,'+formula))add(e,'语义容器');
    }
    for(const b of copies)if(!covered(b))add(copyBox(b,zone),'回复操作区');
    for(const e of outer(styles.filter(e=>!covered(e) && !ancestors.has(e)))){
      if(e.closest('header,footer,button,nav,form') || !compact(e.textContent) && !q(e,'img,canvas,video,'+formula))continue;
      if(chromeText.test(compact(e.textContent).slice(0,90)))continue;
      add(e,'正文样式');
    }
    // A markerless reply may render each heading, paragraph, table and formula
    // as a sibling. Group only inside a local prose container, never across turns.
    const paragraph='p,pre,table,blockquote,ul,ol,h1,h2,h3,h4,h5,h6,figure,'+formula;
    const decorative=/^(?:今天|昨天|前天|星期[一二三四五六日天]|Today|Yesterday)(?:\s*[0-2]?\d:\d\d)?$/i;
    const contentChildren=el=>Array.from(el.children).filter(n=>n.matches(paragraph));
    const groups=new Set();
    for(const node of outer(asList(zone,paragraph))){
      if(covered(node)||node.closest('button,nav,form,header,footer,pre code,[role="toolbar"]'))continue;
      const root=node.parentElement;
      if(!root||root===zone||!root.matches('div,section')||ancestors.has(root)||groups.has(root))continue;
      groups.add(root);
      if(contentChildren(root).length<2||q(root,markerSel+','+bubbleSel+',article,textarea,form,[role="article"]'))continue;
      if(qa(root,uiSel).filter(b=>!b.closest('pre,code,table')).length>1)continue;
      if(Array.from(root.children).some(c=>!c.matches(paragraph)&&q(c,'p,h1,h2,h3,h4,ul,ol')))continue;
      if(isShown(root))add(root,'连续正文');
    }
    // 混合页面也检查没有消息标记的正文，避免只识别回复而漏掉提问。
    const generic='p,pre,table,blockquote,ul,ol,h1,h2,h3,h4,h5,h6,div,section,span,figure';
    const noUI=ignore+','+classUI+',pre code,table td,table th,blockquote p,li,[aria-label="Message actions"]';
    function addUncovered(start) {
      const stack=[...start.children].reverse();
      while(stack.length){
        const e=stack.pop();
        if(chosen.has(e) || e.matches(noUI) || e.matches('a[href^="/c/"],a[href^="/g/"],[role="listbox"],[aria-modal="true"]'))continue;
        if(ancestors.has(e)) { for(let j=e.children.length-1;j>=0;j--)stack.push(e.children[j]);continue; }
        const block=e.matches(paragraph);
        const hasDirect=Array.from(e.childNodes).some(n=>n.nodeType===3 && n.textContent.trim());
        if(block || (hasDirect && e.matches(generic) && !Array.from(e.children).some(c=>c.matches('p,div,section,article')))){
          if(!isShown(e)||e.closest('button,header,footer,form,nav'))continue;
          const s=compact(e.textContent);
          if(!e.matches(formula)&&!q(e,formula)&&(!s || chromeText.test(s) || (!block&&decorative.test(s)) || /^(?:[0-2]?\d:\d\d|[0-9.]+|ChatGPT|新聊天|复制|编辑|更多|发送|分享|Copy|Share|Retry|Regenerate)$/i.test(s)))continue;
          if(e.matches('ul,ol')&&q(e,'a[href^="/c/"]'))continue;
          const r=e.getBoundingClientRect();
          if(r.width && window.innerWidth>800 && (r.right<window.innerWidth*.25 || r.left>window.innerWidth*.93))continue;
          add(e,'未分类正文');
        } else for(let j=e.children.length-1;j>=0;j--)stack.push(e.children[j]);
      }
    }
    addUncovered(zone);
    if(media)for(const el of asList(zone,'a[download],a[href^="sandbox:"],[data-testid*="file"],[data-testid*="attachment"],button[aria-label^="下载"]')){
      if(covered(el)||ancestors.has(el)||el.closest('pre,code,nav,header,footer,[role="toolbar"]')||!isShown(el))continue;
      if(compact(el.textContent)||attr(el,'download')||attr(el,'aria-label'))add(el,'文件卡片');
    }
    // 用户明确选中消息定位后，可在该栏内按可见文字的父级补充非标准标签。
    if(manual && document.createTreeWalker){
      const tw=document.createTreeWalker(zone,4);
      let n;
      while((n=tw.nextNode())){
        const e=n.parentElement,s=compact(n.nodeValue);
        if(!e || !s || covered(e) || ancestors.has(e) || e.closest(noUI+',a,svg,script,style') || chromeText.test(s) || !isShown(e))continue;
        if(e===zone || e===document.body || e.matches('html,body,main'))continue;
        add(e,'未分类正文');
      }
    }
    const result=[];
    for(const [el,mode] of chosen){
      let role=roleOf(el,false) || roleOf(q(el,roles+',[data-author-role],[data-message-role]'),false);
      const explicit=!!role;
      if(!role) {
        for(const p of parents(el,zone,4)){
          if(p!==el && ancestors.has(p) && (q(p,'article,section') || qa(p,rendered+','+bubbleSel).length>1))break;
          role=roleOf(p);if(role)break;
        }
      }
      if(!explicit && !el.closest(markerSel+','+prose) && q(el,'a[href]') &&
        /^(?:接续自|分支自|Branched from|Continued from)\s*/i.test(compact(el.textContent)))role='';
      else if(!role && (mode==='连续正文'||mode==='未分类正文' && el.matches(paragraph)))role='assistant';
      const identity=readId(el);
      if(!explicit&&!identity.uid&&!int(identity.num)){
        const shown=compact(el.textContent);
        if((!shown&&!q(el,'img,video,canvas,'+formula)&&!el.matches(formula))||
           (mode==='未分类正文'&&!el.matches(paragraph)&&decorative.test(shown)))continue;
      }
      const box=el.getBoundingClientRect();
      result.push({el,role,explicit,mode,...identity,top:box.top,bottom:box.bottom});
      diag.strategy.add(mode);
    }
    diag.blocks=Math.max(diag.blocks,result.length);
    return result.sort((a,b)=>a.el===b.el?0:(a.el.compareDocumentPosition(b.el)&4)?-1:1);
  }
  const soft=source=>source.flags.filter(f=>!/仅保留/.test(f)).length;
  const clean=s=>s.trim().replace(/\r\n/g,'\n');
  function mergeBody(a,b) {
    if(!a || !a.text)return {...(b||a)};
    if(!b || !b.text)return {...a};
    const x=clean(a.text),y=clean(b.text);
    if(x===y)return {...(soft(b)<=soft(a)?b:a)};
    const extendsText=(s,t)=>s.startsWith(t) && (t.length>=12 || /[\u3400-\u9fff]/.test(t) && t.length>=4 || s[t.length]==='\n');
    if(extendsText(y,x) && !b.flags.includes('可能仍在加载'))return {...b};
    if(extendsText(x,y) && !a.flags.includes('可能仍在加载'))return {...a};
    const useB=soft(b)<soft(a) || soft(b)===soft(a) && b.text.length>=a.text.length;
    const good=useB?b:a, other=useB?a:b;
    if((x.includes(y)||y.includes(x)) && soft(good)<soft(other))return {...good};
    return {...good,conflict:other.text};
  }
  const bodyCopy=r=>({text:r.text,flags:r.flags,conflict:r.conflict});
  const int=n=>Number.isInteger(n);
  const unique=values=>Array.from(new Set(values));
  function createLog(seed){
    const records=[], ids=new Map(), indexed=new Map(), elements=new WeakMap(),variants=new Map();
    const links=new Map(),warnings=new Set();
    let top=null,end=null,active=0,heads=0,windowRows=[];
    // Virtual lists move existing text as heights settle. Use ordered neighbouring
    // content as identity evidence, without collapsing equal prompts elsewhere.
    function overlap(current) {
      const paired=new Map();
      if(!windowRows.length||!current.length)return paired;
      const index=new Map();
      const key=r=>r.role+'|'+r.text;
      for(const [j,r] of windowRows.entries()){
        const k=key(r);
        index.set(k,index.has(k)?-1:j);
      }
      const counts=new Map();
      for(const r of current)counts.set(key(r),(counts.get(key(r))||0)+1);
      const same=(i,j)=>current[i]&&windowRows[j]&&current[i].text&&key(current[i])===key(windowRows[j]);
      let last=-1;
      for(let i=0;i<current.length;i++){
        const row=current[i],k=key(row),j=index.get(k);
        if(j===undefined||j<=last||counts.get(k)!==1||!row.text)continue;
        if(!(same(i-1,j-1)||same(i+1,j+1)))continue;
        paired.set(i,windowRows[j]);last=j;
      }
      return paired;
    }
    // Only a validated, ordered forward prefix may be restored. Reverse scans always start fresh.
    if(seed){
      for(const item of seed.rows){
        const rec={...item,serial:records.length};
        if(records.length)links.get(records.at(-1)).add(rec);
        records.push(rec);links.set(rec,new Set());
        if(rec.uid)ids.set(rec.uid+'|'+rec.role,rec);
        if(!rec.uid&&!int(rec.num)){
          const key=rec.role+'|'+rec.text;
          if(!variants.has(key))variants.set(key,[]);
          variants.get(key).push(rec);
        }
        if(int(rec.num))indexed.set(rec.num,rec);
      }
      top=records[0];
      if(seed.complete)end=records.at(-1);
    }
    function add(rows,frame,full=false) {
      const out=[], seen=new Set();
      const candidates=rows.filter(row=>full||row.bottom>=frame.origin-frame.height*.26&&row.top<=frame.origin+1.26*frame.height);
      const weak=candidates.length&&candidates.every(r=>!r.uid&&!int(r.num));
      const bodies=new Map();
      const readRow=row=>{
        if(!bodies.has(row)){
          try{
            const value=extract(row.el,row.role,['未分类正文','正文样式','连续正文'].includes(row.mode));
            const text=clean(value.text);
            bodies.set(row,{...value,text});
            if(media)try{media.inspect(row.el,row.role,text,{mid:row.mid})}catch{value.flags.push('文件标记读取失败')}
          }catch{bodies.set(row,{text:'',flags:['正文转换失败']})}
        }
        return bodies.get(row);
      };
      const paired=weak?overlap(candidates.map(r=>({role:r.role,text:readRow(r).text}))):new Map();
      for(const [i,row] of candidates.entries()) {
        const {el,role,uid,num,mode}=row;
        const y=row.top-frame.origin+frame.y;
        const near=row.bottom>=frame.origin-frame.height*.26 && row.top<=frame.origin+1.26*frame.height;
        if(!full&&!near)continue;
        const key=uid?uid+'|'+role:'';
        let rec=(key&&ids.get(key))||null;
        if(rec && seen.has(rec)){warnings.add('同屏存在重复标识，已按可见位置分开');rec=null}
        if(!rec && int(num) && indexed.has(num)){
          const other=indexed.get(num);
          if(!seen.has(other)&&(!uid || !other.uid || uid===other.uid)&&(!role||!other.role||role===other.role))rec=other;
          else if(other.uid&&uid&&uid!==other.uid)warnings.add('页面编号曾对应多条消息');
        }
        const read=()=>readRow(row);
        if(paired.has(i)&&!seen.has(paired.get(i)))rec=paired.get(i);
        if(!rec && !uid && !int(num)){
          const current=read();
          const previous=elements.get(el);
          if(previous && !seen.has(previous) && previous.role===role && previous.text===current.text &&
             Math.abs(previous.y-y)<6)rec=previous;
          if(!rec && current.text){
            const candidates=variants.get(role+'|'+current.text)||[];
            let dist=Infinity;
            for(const c of candidates){
              const d=Math.abs(c.y-y);
              if(!seen.has(c)&&d<dist&&d<=Math.max(9,Math.min(45,(row.bottom-row.top)*.24))){rec=c;dist=d}
            }
          }
        }
        if(!rec) {
          rec={uid,num,role,mode,explicit:row.explicit,y,ratio:frame.max?frame.y/frame.max:0,
            text:'',flags:[],serial:records.length};
          records.push(rec);links.set(rec,new Set());
        }
        if(!rec.uid && uid)rec.uid=uid;
        if(row.mid)rec.mid=row.mid;
        if(!rec.role && role)rec.role=role;
        if(int(num) && int(rec.num) && num!==rec.num)warnings.add('同一条消息的页面编号发生变化');
        if(int(num))rec.num=num;
        if(key&&!ids.has(key))ids.set(key,rec);
        if(int(num)&&!indexed.has(num))indexed.set(num,rec);
        if(!uid&&!int(num))elements.set(el,rec);
        if(near||!rec.text||full){
          const current=read();
          const oldText=rec.text, merged=mergeBody(bodyCopy(rec),current);
          if(merged.conflict || rec.conflict)rec.conflict=merged.conflict||rec.conflict;
          rec.text=merged.text;rec.flags=merged.flags;
          if(!uid && !int(num) && rec.text && oldText!==rec.text) {
            const k=role+'|'+rec.text;
            if(!variants.has(k))variants.set(k,[]);
            variants.get(k).push(rec);
          }
          if(near){rec.y=y;rec.ratio=frame.max?frame.y/frame.max:0}
        }
        if(out.length && out.at(-1)!==rec)links.get(out.at(-1)).add(rec);
        seen.add(rec);out.push(rec);
      }
      windowRows=weak?out:[];active++;return out;
    }
    function boundary(first,list){
      if(!list.length)return;
      if(first){top=list[0];heads++}else end=list.at(-1);
    }
    function ordered(){
      const cmp=(a,b)=>int(a.num)&&int(b.num)&&a.num!==b.num?a.num-b.num:a.y-b.y||a.serial-b.serial;
      const indeg=new Map(records.map(r=>[r,0]));
      for(const next of links.values())for(const r of next)indeg.set(r,indeg.get(r)+1);
      const queue=records.filter(r=>!indeg.get(r)),rows=[];
      let disconnected=false;
      while(queue.length) {
        if(queue.length>1){queue.sort(cmp);disconnected=true}
        const first=queue.shift();rows.push(first);
        for(const r of links.get(first)){
          indeg.set(r,indeg.get(r)-1);if(indeg.get(r)===0)queue.push(r);
        }
      }
      const notes=[...warnings];
      if(rows.length!==records.length){notes.push('滚动片段前后次序冲突，已按页面位置重排');rows.splice(0,rows.length,...records.slice().sort(cmp))}
      const orderedNum=rows.length>0&&rows.every((r,i)=>int(r.num)&&(!i||r.num===rows[i-1].num+1));
      if(disconnected && !orderedNum)notes.push('片段之间缺少重叠消息');
      if(!top || rows[0]!==top)notes.push('未确认页面顶端');
      if(!end || rows.at(-1)!==end)notes.push('未确认页面底端');
      return {rows:rows.map(r=>({...r,flags:r.flags.slice()})),notes,active};
    }
    return {add,boundary,ordered,records,warnings};
  }
  // 两次扫描分开记账。以消息标识优先，按顺序对齐无标识的重复文本。
  function sameRecord(r,v){
    return !!v && r.role===v.role && r.uid===v.uid && r.num===v.num && r.text===v.text;
  }
  function pairScore(a,b) {
    if(a.role && b.role && a.role!==b.role)return -1;
    if(a.uid&&b.uid)return a.uid===b.uid?80:-1;
    if(int(a.num)&&int(b.num))return a.num===b.num?42:-1;
    if(a.text && a.text===b.text)return 17;
    if(a.text && b.text && Math.min(a.text.length,b.text.length)>=14 &&
      (a.text.startsWith(b.text)||b.text.startsWith(a.text)))return 9;
    return -1;
  }
  function align(A,B) {
    const n=A.length,m=B.length;
    if(n===m && A.every((r,i)=>pairScore(r,B[i])>0))return A.map((r,i)=>[r,B[i]]);
    if(!n||!m)return [...A.map(a=>[a,null]),...B.map(b=>[null,b])];
    // Missing chunks in an otherwise monotonic ID stream do not need quadratic alignment.
    const key=A.every(r=>r.uid)&&B.every(r=>r.uid)?r=>r.uid:r=>int(r.num)?r.num:null;
    const keyed=rows=>rows.every(r=>key(r)!==null) && new Set(rows.map(key)).size===rows.length;
    if(keyed(A)&&keyed(B)){
      const byId=new Map(B.map((r,i)=>[key(r),i])),pairs=[];
      let j=0,ordered=true;
      for(const a of A){
        const k=byId.get(key(a));
        if(k===undefined){pairs.push([a,null]);continue}
        if(k<j||pairScore(a,B[k])<0){ordered=false;break}
        while(j<k)pairs.push([null,B[j++]]);
        pairs.push([a,B[j++]]);
      }
      if(ordered){
        while(j<m)pairs.push([null,B[j++]]);
        return pairs;
      }
    }
    // Trim matching ends before quadratic work, particularly when no stable ID is available.
    if(n*m>2000000){
      let head=0,tail=0;
      const identical=(r,v)=>r.role===v.role&&r.text===v.text&&pairScore(r,v)>0;
      while(head<Math.min(m,n)&&identical(A[head],B[head]))head++;
      while(tail<Math.min(m,n)-head&&identical(A[n-1-tail],B[m-1-tail]))tail++;
      if(head||tail){
        const middle=align(A.slice(head,n-tail),B.slice(head,m-tail));
        return A.slice(0,head).map((r,i)=>[r,B[i]]).concat(middle,
          A.slice(n-tail).map((r,i)=>[r,B[m-tail+i]]));
      }
    }
    // Hirschberg 分治对齐，动态规划行仅占线性内存。
    function scores(a,b,reverse){
      let x=new Float64Array(b.length+1),y=new Float64Array(b.length+1);
      for(let i=0;i<a.length;i++){
        const r=a[reverse?a.length-1-i:i];
        for(let j=0;j<b.length;j++){
          const s=pairScore(r,b[reverse?b.length-1-j:j]);
          y[j+1]=Math.max(x[j+1],y[j],x[j]+s);
        }
        [x,y]=[y,x];
      }
      return x;
    }
    function split(a,b) {
      if(!a.length)return b.map(r=>[null,r]);
      if(!b.length)return a.map(r=>[r,null]);
      if(a.length===1){
        let best=0,pos=-1;
        for(let j=0;j<b.length;j++){const s=pairScore(a[0],b[j]);if(s>best){best=s;pos=j}}
        if(pos<0)return [[a[0],null],...b.map(r=>[null,r])];
        return b.map((r,j)=>[j===pos?a[0]:null,r]);
      }
      const mid=a.length>>1, left=a.slice(0,mid),right=a.slice(mid);
      const f=scores(left,b,false),g=scores(right,b,true);
      let score=-1,k=0;
      for(let j=0;j<=b.length;j++){
        const v=f[j]+g[b.length-j];
        if(v>score || (v===score && Math.abs(j-mid*b.length/a.length)<Math.abs(k-mid*b.length/a.length))){score=v;k=j}
      }
      return split(left,b.slice(0,k)).concat(split(right,b.slice(k)));
    }
    return split(A,B);
  }
  function reconcile(a,b,repairs=[]) {
    // Never interleave unanchored passes by their absolute scroll coordinates.
    // Preserve the other pass's unmatched evidence separately from the transcript.
    if(a.rows.length&&b.rows.length&&a.rows.concat(b.rows).every(r=>!r.uid&&!int(r.num)) &&
       (a.rows.length!==b.rows.length||a.rows.some((r,i)=>r.text!==b.rows[i].text||r.role!==b.rows[i].role))){
      const score=pass=>pass.notes.length;
      const primary=(score(a)<score(b)||score(a)===score(b)&&a.rows.length>b.rows.length)?a:b;
      const other=primary===a?b:a;
      const rows=primary.rows.slice(),notes=['页面没有消息标识或编号，两次扫描不一致。主文保留'+(primary===a?'普通扫描':'反向慢扫')+'顺序。'];
      const extra=[],counts=new Map(),key=r=>r.role+'|'+r.text;
      for(const row of rows)counts.set(key(row),(counts.get(key(row))||0)+1);
      for(const [index,row] of other.rows.entries()){
        const n=counts.get(key(row))||0;
        if(n)counts.set(key(row),n-1);
        else extra.push({index:index+1,text:row.text});
      }
      const both=other.rows.length-extra.length;
      const stat={both,first:a.rows.length-both,second:b.rows.length-both,different:0,extended:0,confirmed:0};
      const findings=unique([...a.notes,...b.notes,'无编号的两次结果不一致，已隔离无法定位的片段，请用备份核对。']);
      const persistent=findings.slice();
      const layout=checkRows(rows,[],stat,findings,notes);
      return {rows,targets:[],stat,persistent,findings:unique(findings),notes,extra,...layout};
    }
    const confirmed=new Map(repairs.filter(r=>r.uid&&r.text&&!r.conflict&&!soft(r)).map(r=>[r.uid,r]));
    const pairs=align(a.rows,b.rows), rows=[], notes=[], targets=[], findings=[];
    const stat={both:0,first:0,second:0,different:0,extended:0,confirmed:0};
    const chosen=new Map();
    function place(r) {
      const key=r.uid && r.uid+'|'+r.role;
      if(key && chosen.has(key)){
        const old=chosen.get(key);
        Object.assign(old,mergeBody(bodyCopy(old),bodyCopy(r)));
        findings.push('两次扫描中相同 ID 的次序不同');
        return;
      }
      if(key)chosen.set(key,r);
      rows.push(r);
    }
    for(let k=0;k<pairs.length;){
      const [x,y]=pairs[k];
      if(x&&y) {
        stat.both++;
        const rec={...y,mid:y.mid||x.mid,uid:y.uid||x.uid,num:y.num??x.num,role:y.role||x.role,explicit:y.explicit||x.explicit,...mergeBody(bodyCopy(x),bodyCopy(y))};
        if(int(x.num)&&int(y.num)&&x.num!==y.num)findings.push('双轮同一消息的页面编号不同，请核对顺序');
        if(x.text!==y.text){
          stat.different++;targets.push(y);
          if(!rec.conflict)stat.extended++;
        }
        rec.conflict=rec.conflict||x.conflict||y.conflict||null;
        if(clean(rec.conflict||'')===clean(rec.text))rec.conflict=null;
        place(rec);k++;continue;
      }
      const gap=[],left=[],right=[];
      while(k<pairs.length && (!pairs[k][0]||!pairs[k][1])){
        const [one,two]=pairs[k++],r=one||two;
        if(one){stat.first++;left.push(r)}else{stat.second++;right.push(r)}
        gap.push({...r,only:one?'普通扫描':'慢速扫描'});targets.push(r);
      }
      if(left.length && right.length){
        if(gap.every(r=>int(r.num)) && unique(gap.map(r=>r.num)).length===gap.length)gap.sort((a,b)=>a.num-b.num);
        else if(left.length===right.length && left.every((r,i)=>!r.uid&&!right[i].uid&&r.role===right[i].role&&!int(r.num)&&!int(right[i].num))){
          for(let i=0;i<left.length;i++){
            const l=left[i], r=right[i];
            place({...r,...mergeBody(bodyCopy(l),bodyCopy(r)),uncertain:true});
          }
          findings.push('无编号片段存在不同文本，按相邻消息定位，保留差异');
          continue;
        }else{gap.sort((a,b)=>a.y-b.y);findings.push('部分消息只在单次扫描出现，先后关系不确定')}
      }
      for(const r of gap){
        if(r.uid && sameRecord(r,confirmed.get(r.uid))){
          delete r.only;stat.confirmed++;
        }
        place(r);
      }
    }
    if(rows.some(r=>r.conflict))findings.push('部分正文不能自动判定，另一个版本保留于文末');
    if(!a.rows.length||!b.rows.length)findings.push('有一轮未取得有效消息');
    for(const s of unique([...a.notes,...b.notes])){
      findings.push(a.notes.includes(s)&&b.notes.includes(s)?s:'单轮提示 · '+s);
    }
    if(a.notes.length||b.notes.length)targets.push({ratio:0},{ratio:1});
    const persistent=findings.slice();
    const layout=checkRows(rows,targets,stat,findings,notes);
    return {rows,targets,stat,persistent,findings:unique(findings),notes:unique(notes),...layout};
  }
  // Anonymous rows must not be added after a random scroll. Require two
  // matching observations of the entire reply between two unique prompt pairs.
  function gapWitnesses(rows, windows) {
    if(!windows.length)return [];
    const key = r=>JSON.stringify([r.role,r.text]);
    const pair=(a,b)=>key(a)+key(b);
    const indexes=new Map();
    for(let i=1;i<rows.length;i++){
      const k=pair(rows[i-1],rows[i]);
      indexes.set(k,indexes.has(k)?-1:i);
    }
    const evidence=new Map();
    for(const live of windows){
      let previous=-1;
      for(let j=0;j<live.length;j++){
        if(live[j].role!=='user')continue;
        const start=previous;previous=j;
        if(start<1||j<=start+1||j+1>=live.length)continue;
        const i=indexes.get(pair(live[start-1],live[start]));
        if(!(i>=1)||indexes.get(pair(live[j],live[j+1]))!==i+2)continue;
        const chunk=live.slice(start+1,j);
        if(chunk.some(r=>r.uid||int(r.num)||!r.text||r.conflict||soft(r))||!chunk.some(r=>r.role==='assistant'))continue;
        if(!evidence.has(i))evidence.set(i,new Map());
        const opts=evidence.get(i),k=JSON.stringify(chunk.map(key));
        if(!opts.has(k))opts.set(k,{chunk,seen:new Set()});
        opts.get(k).seen.add(live);
      }
    }
    const fixes=[];
    for(const [i,opts] of evidence)if(opts.size===1){
      const [{chunk,seen}]=opts.values();
      if(seen.size>=2)fixes.push({i,chunk});
    }
    return fixes.sort((a,b)=>b.i-a.i);
  }
  function checkRows(rows,targets,stat,findings,notes){
    const numbered=rows.length>0 && rows.every(r=>int(r.num));
    const contiguous=numbered&&rows.every((r,i)=>!i||r.num===rows[i-1].num+1);
    const indices={empty:[],unknown:[],conflicts:[],same:[],incomplete:[],single:[],gaps:[]};
    const mark=(arr,i)=>{arr.push(i+1);targets.push(rows[i])};
    rows.forEach((r,i)=>{
      const prev=rows[i-1];
      if(!r.text)mark(indices.empty,i);
      if(!r.role)indices.unknown.push(i+1);
      if(r.conflict)mark(indices.conflicts,i);
      if(r.only)indices.single.push(i+1);
      if(soft(r)>0)mark(indices.incomplete,i);
      if(i && prev.role && r.role===prev.role && r.mode!=='未分类正文' && prev.mode!=='未分类正文'){
        mark(indices.same,i);targets.push(prev);
      }
      if(i && int(prev.num) && int(r.num) && r.num!==prev.num+1) {
        indices.gaps.push(prev.num+' → '+r.num);
        targets.push(prev,r,{ratio:(prev.ratio+r.ratio)/2});
      }
    });
    const brief=arr=>arr.slice(0,25).join('、')+(arr.length>25?' 等 '+arr.length+' 处':'');
    if(indices.empty.length)findings.push('未读取到正文，序号 '+brief(indices.empty));
    if(indices.gaps.length)findings.push('页面编号不连续，'+brief(indices.gaps));
    if(indices.conflicts.length)findings.push('正文版本不一致，见文末差异附录，序号 '+brief(indices.conflicts));
    if(indices.same.length)findings.push('相邻内容作者相同，请检查是否分段或缺少中间消息，后项序号 '+brief(indices.same));
    if(indices.incomplete.length)findings.push('存在折叠、未加载完或格式疑点，序号 '+brief(indices.incomplete));
    if(indices.unknown.length)findings.push('作者无法确认，序号 '+brief(indices.unknown));
    if(stat.confirmed)notes.push('定点补扫独立确认了 '+stat.confirmed+' 条只在一轮出现的消息。');
    if(indices.single.length){
      const detail='仅在一次扫描取到，已按顺序补入，序号 '+brief(indices.single);
      findings.push(detail);
    }
    if(numbered && rows[0].num>1){findings.push('首条页面编号为 '+rows[0].num+'，可能缺少更早消息');targets.push({ratio:0})}
    if(rows[0]?.role==='assistant'){findings.push('开头为助手消息，请核对首问');targets.push({ratio:0})}
    if(rows.at(-1)?.role==='user'){findings.push('末尾为用户消息，请核对是否应有回复');targets.push({ratio:1})}
    if(rows.some(r=>!r.explicit&&r.role) && !rows.some(r=>r.role==='user'))findings.push('没有可靠定位到用户提问，请对照首尾和问题数');
    if(!numbered)findings.push('页面编号不全，无法排除两轮同时漏掉整组问答。文内序号由导出生成。');
    if(rows.some(r=>!r.explicit&&r.role))findings.push('部分作者仅由样式推定，请核对提问和回复数量。');
    const stable=rows.filter(r=>r.uid).map(r=>r.uid);
    if(new Set(stable).size!==stable.length)findings.push('消息标识重复或对应不同作者，请检查页面分支。');
    if(rows.some(r=>!r.explicit&&r.role))notes.push('带“推定”的作者来自页面样式，未发现明确作者标记。');
    if(rows.some(r=>r.mode==='未分类正文'))findings.push('部分内容按可见正文块收录，分段及作者需要核对');
    if(rows.some(r=>!r.uid&&!int(r.num)))notes.push('部分消息缺少稳定标识，已依据正文、相邻位置和顺序比对。');
    return {numbered,contiguous};
  }
  const safeFilename=s=>Array.from(s.replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g,'_').trim()).slice(0,75).join('').replace(/[ .]+$/,'')||'ChatGPT';
  const serial=i=>String(i+1).padStart(3,'0');
  function describe(result) {
    const rows=result.rows;
    return '共 '+rows.length+' 个区块，用户 '+rows.filter(r=>r.role==='user').length+'，助手 '+rows.filter(r=>r.role==='assistant').length+'，未分类 '+rows.filter(r=>!r.role).length;
  }
  function exportText(title,r) {
    const {rows,counts,findings,notes,initial,stat,tries}=r;
    const when=new Date(Date.now()+8*3600*1000).toISOString().slice(0,19).replace('T',' ');
    const out=['# '+escapeTag(title),'','[原会话]('+canonical+')　·　'+when+'（北京时间）','',
      '> '+describe(r)+'。仅包含此次打开的页面分支。附件及媒体保留可提取的说明或链接。','',
      '## 导出核对记录','',
      '- 普通扫描 '+counts[0]+' 个区块，反向慢扫 '+counts[1]+' 个区块。两轮初次对齐 '+initial.both+' 个，普通扫描独有 '+initial.first+' 个，慢扫独有 '+initial.second+' 个，正文差异 '+initial.different+' 个。',
      '- 定点补扫 '+tries+' 个位置。最终保留 '+rows.length+' 个区块，其中 '+stat.extended+' 个采用可确认的较完整正文。',
      '- '+(findings.length?'仍有需要核对的项目。':'在两轮可读取的内容中未发现未解决的明显缺口。')+'此检查无法证明服务器记录已全部呈现。'];
    if(r.contiguous)out.push('- 页面区块编号 '+rows[0].num+' 至 '+rows.at(-1).num+' 连续。');
    for(const s of findings)out.push('- **请核对**　'+s);
    for(const s of notes)out.push('- '+s);
    // UTF-16 offsets into the LF-normalized Markdown. A heading inside code is ordinary text.
    const appendix=[],index=[];
    let cursor=0,offset=0;
    rows.forEach((item,i)=>{
      out.push('','---','','## '+serial(i)+' · '+nameOf(item.role)+(!item.explicit&&item.role?'（推定）':''),'');
      const flags=item.flags.slice();
      if(item.only)flags.push('仅在'+item.only+'读取到');
      if(item.conflict){
        flags.push('另一个版本见文末');
        appendix.push('','### 序号 '+serial(i)+' 的另一个版本','',item.conflict);
      }
      if(flags.length)out.push('> '+unique(flags).join('、'),'');
      while(cursor<out.length)offset+=out[cursor++].length+1;
      const body=item.text||'〔未读取到该区块的正文〕';
      const mid=/^[a-zA-Z0-9_-]{1,150}$/.test(item.mid||'')?item.mid:'';
      index.push([offset,body.length,item.role||'',mid]);
      out.push(body);
    });
    if(r.extra?.length){
      out.push('','---','','## 另一遍扫描的未定位片段','','以下片段未计入主文，可能与主文重复。序号来自另一遍扫描。');
      for(const v of r.extra)out.push('','### 片段 '+v.index,'',v.text||'〔空正文〕');
    }
    if(appendix.length)out.push('','---','','## 差异附录','', '以下文本来自同一位置的不同扫描版本，无法自动判断的部分已保留。',...appendix);
    const md=out.join('\n')+'\n';
    const manifest={v:2,id,size:md.length,partial:!!r.partial,issues:findings.length,rows:index};
    return md+'<!-- ThreadPick '+JSON.stringify(manifest).replace(/-/g,'\\u002d')+' -->\n';
  }
  function save(title,report) {
    if(!onTarget())return;
    const blob=new Blob([exportText(title,report)],{type:'text/markdown;charset=utf-8'});
    const suffix=report.partial?'_未完成':report.findings.length?'_待核对':'';
    downloadBlob(blob,safeFilename(title)+'_'+id.slice(0,8)+suffix+'.md');
  }
  function downloadBlob(blob,name){
    if(!onTarget())return;
    const a=document.createElement('a'),u=URL.createObjectURL(blob);
    a.href=u;a.download=name;
    document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(u),60000);
  }
  const maxCheckpoint=64*1024*1024;
  function checkpoint(log,complete){
    const {rows,notes}=log.ordered();
    if(!rows.length || notes.some(n=>n!=='未确认页面底端') || (complete && notes.length))
      throw Error('普通扫描尚未确认连续前缀。请稍后保存断点，停止后也能保存部分稿。');
    return {format:'ThreadPick/2',url:canonical,complete,rows};
  }
  function readCheckpoint(data){
    if(data?.format!=='ThreadPick/2'||data.url!==canonical)
      throw Error('断点版本或会话地址不符，已拒绝合并。');
    const {rows,complete}=data;
    const invalid=()=>{throw Error('断点内容不完整，已拒绝合并。')};
    if(typeof complete!=='boolean'||!Array.isArray(rows)||!rows.length||rows.length>100000)invalid();
    const ids=new Set(),numbers=new Set();
    const safe=rows.map((r,i)=>{
      if(!r || typeof r.text!=='string'||typeof r.uid!=='string'||r.uid.length>300||
         !['','user','assistant'].includes(r.role)||typeof r.explicit!=='boolean'||
         (r.mid!=null && r.mid!=='' && r.mid!==r.uid)||typeof r.mode!=='string'||
         (r.num!==null&&(!int(r.num)||r.num<0||r.num>99999999))||
         !Number.isFinite(r.ratio)||r.ratio<0||r.ratio>1||!Number.isFinite(r.y)||
         !Array.isArray(r.flags)||r.flags.some(f=>typeof f!=='string'||f.length>128||/[\r\n]/.test(f))||
         (r.conflict!=null && typeof r.conflict!=='string')||
         ids.has(r.uid)||numbers.has(r.num))invalid();
      if(r.uid)ids.add(r.uid);
      if(int(r.num))numbers.add(r.num);
      const {uid,mid,num,role,mode,explicit,text,flags,y,ratio,conflict}=r;
      return {uid,mid,num,role,mode,explicit,text,flags,y,ratio,conflict,serial:i};
    });
    return {rows:safe,complete};
  }
  function prefixMatches(seed,reverse){
    return (!seed.complete||seed.rows.length===reverse.length) &&
      seed.rows.every((r,i)=>{
        const v=reverse[i];
        return sameRecord(r,v) && (r.mid||'')===(v.mid||'') && r.explicit===v.explicit &&
          (r.conflict||'')===(v.conflict||'') && JSON.stringify(r.flags)===JSON.stringify(v.flags);
      });
  }
  function createPanel() {
    const host=document.createElement('div');host.id=panelId;
    host.style.cssText='all:initial;position:fixed;right:14px;bottom:14px;z-index:2147483647;display:block;width:min(355px,calc(100vw - 28px))';
    const shadow=host.attachShadow({mode:'closed'});
    function make(parent,tag,text,css) {
      const e=document.createElement(tag);e.textContent=text;e.style.cssText=css||'';parent.appendChild(e);return e;
    }
    const box=make(shadow,'section','','color:#1d353a;background:#fff;font:14px/1.6 system-ui,"Microsoft YaHei",sans-serif;padding:16px 17px;border-radius:16px;box-shadow:0 8px 44px #0003;border:1px solid #b8d0cb;max-height:72vh;overflow:auto;overflow-wrap:anywhere;box-sizing:border-box;text-align:left');
    const flex='display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap';
    const top=make(box,'div','',flex);
    const caption=make(top,'strong',cut(getTitle(),20),'font-size:15px');
    const close=make(top,'button','关闭','border:0;background:none;color:#435e5e;cursor:pointer;font-size:13px;padding:4px');
    make(box,'div','v0.7.1 · 当前会话 '+id,'font:12px/1.6 monospace;color:#506565;margin:6px 0;user-select:all');
    const line=make(box,'div','','background:#e7eeed;height:5px;border-radius:6px;margin:10px 0');
    const progress=make(line,'div','','height:5px;background:#007762;border-radius:6px;width:1%;transition:width .15s');
    const state=make(box,'div','','margin:6px 0;color:#066c5b;font-weight:650');
    state.setAttribute('role','status');
    const details=make(box,'div','','font-size:13px;white-space:pre-wrap;max-height:30vh;overflow:auto;line-height:1.65');
    const tip=make(box,'div','','margin:10px 0;color:#506565;font-size:12px');
    const bar=make(box,'div','',flex);
    const button=(s,primary)=>make(bar,'button',s,'border:1px solid #a3beb9;border-radius:9px;padding:7px 10px;cursor:pointer;font-weight:600;background:'+(primary?'#046b5b;color:white':'white;color:#184842'));
    const oneClick=button('一键验收',true), discard=button('清除验收断点'),bundle=button('再次保存 ZIP'),auditFile=button('保存验收报告');
    oneClick.hidden=discard.hidden=bundle.hidden=auditFile.hidden=true;
    const backup=button('从备份恢复');
    const traceButton=button('一键追溯',true);
    traceButton.hidden=!audit||!!capture||origin!=='https://chatgpt.com'||!path.includes('/c/');
    traceButton.onclick=async()=>{
      if(!onTarget()||inAudit)return;
      try{
        ui.close.onclick();
        if(!await chrome.runtime.sendMessage({type:'threadpick-trace'}))throw Error();
      }catch{alert('请按 Alt + Shift + L 启动追溯。')}
    };
    const batch=button('多分支核对');
    batch.hidden=backup.hidden=!audit;
    batch.onclick=()=>{
      if(onTarget())chrome.runtime.sendMessage({type:'threadpick-branches'}).catch(()=>{tip.textContent='请在扩展选项页选择「多分支核对」。'});
    };
    backup.onclick=()=>{
      if(!onTarget())return;
      chrome.runtime.sendMessage({type:'threadpick-recover'}).catch(()=>{tip.textContent='请在扩展选项页输入本会话链接。'});
    };
    const stop=button('停止'),again=button('重试'),manual=button('按选区定位'),download=button('再次保存',true);
    const pause=button('暂停'),resume=button('从断点继续',true);
    const checkpoint=button('保存断点'),restore=button('导入断点'),summary=button('保存诊断');
    summary.hidden=true;
    const file=make(box,'input','');file.type='file';file.accept='.json';file.hidden=true;
    const message=make(box,'div','','color:#904719;font-size:12px;margin-top:6px');
    message.setAttribute('role','status');
    again.hidden=manual.hidden=download.hidden=resume.hidden=restore.hidden=true;
    manual.onmousedown=e=>e.preventDefault();
    const info=make(box,'details','','margin-top:10px;font-size:12px;color:#53706e');
    make(info,'summary','结构诊断 · 不含正文','cursor:pointer');
    const diagText=make(info,'div','','white-space:pre-wrap;user-select:text;margin:5px 0');
    if(capture){
      for(const control of bar.querySelectorAll('button'))if(control!==pause&&control!==stop)control.style.display='none';
      make(box,'div','正在追溯上游 · 请保持此标签页在前台','color:#087359');
    }
    document.body.appendChild(host);
    return {host,close,state,details,tip,stop,again,manual,download,progress,diagText,caption,pause,resume,checkpoint,restore,file,message,summary,oneClick,discard,bundle,auditFile};
  }
  function diagnostics(){
    return 'ThreadPick 0.7.1  范围 '+diag.scopes+'  滚动高度 '+diag.height+'\n标记 '+diag.markers+'  语义容器 '+diag.articles+'  正文样式 '+diag.prose+'  操作区 '+diag.buttons+'\n单次最多识别 '+diag.blocks+' 个区块\n'+[...diag.strategy].join(' / ');
  }
  const ui=createPanel();
  let running=false,cancel=false,closed=false,paused=false,pending=null;
  let pendingJob=null,storedJob=null,inAudit=false;
  const idleTip='扫描时请勿滚动或切换分支。'+(audit?'一键验收会临时保存明文断点，完成后自动清理。':'断点含明文，请妥善保管。');
  const auditTip='验收中请保持前台。断点仅存扩展本地，完成后删除。中断可在同一会话重新点击扩展。';
  function auditButtons(){
    if(!audit)return;
    ui.oneClick.hidden=inAudit;
    ui.oneClick.textContent=storedJob?'继续上次验收':'一键验收';
    ui.discard.hidden=inAudit||!storedJob;
  }
  function startAudit(){
    if(inAudit||closed||!onTarget()||pending||pendingJob||ui.oneClick.disabled)return;
    const job=storedJob?{step:'resume',id:storedJob}:{step:'first',id:crypto.randomUUID()};
    if(running){pendingJob=job;cancel=true}
    else run(null,null,job);
  }
  ui.oneClick.onclick=startAudit;
  ui.discard.onclick=async()=>{
    if(!storedJob||inAudit)return;
    ui.oneClick.disabled=ui.discard.disabled=true;
    try{
      await audit.request('remove',canonical,storedJob);
      storedJob=null;ui.message.textContent='已删除本会话的验收断点。';auditButtons();
    }catch(e){ui.message.textContent=e.message}
    finally{ui.oneClick.disabled=ui.discard.disabled=false}
  };
  ui.close.onclick=()=>{
    if(capture)capture.finish({cancelled:true});
    closed=cancel=true;ui.host.remove();ui.download.onclick=null;
    if(audit&&globalThis.threadPickStart===startAudit)delete globalThis.threadPickStart;
  };
  if(capture)globalThis.threadPickTraceStop=()=>ui.close.onclick();
  const watch=setInterval(()=>{
    if(!ui.host.isConnected||!onTarget()){clearInterval(watch);ui.close.onclick()}
  },700);
  ui.pause.onclick=()=>{
    paused=!paused;ui.pause.textContent=paused?'继续':'暂停';
    ui.tip.textContent=paused?'已暂停。可保存断点，或点「继续」原地恢复。':inAudit?auditTip:idleTip;
  };
  ui.restore.onclick=()=>ui.file.click();
  ui.file.onchange=async()=>{
    const file=ui.file.files[0];ui.file.value='';
    if(!file||closed||inAudit||!onTarget())return;
    try{
      if(file.size>maxCheckpoint)throw Error('断点文件超过 64 MiB。');
      const seed=readCheckpoint(JSON.parse(await file.text()));
      if(closed||inAudit||!onTarget())return;
      // Let the current scan unwind and drop its observer before moving to a checkpoint.
      if(running){
        pending=seed;cancel=true;ui.state.textContent='正在切换到断点…';
      }else run(null,seed);
    }catch(e){ui.message.textContent=e instanceof SyntaxError?'断点文件无法解析。':e.message}
  };
  ui.stop.onclick=()=>{cancel=true;ui.state.textContent='正在停止…'};
  ui.again.onclick=()=>{if(!running && onTarget())run()};
  ui.manual.onclick=()=>{
    const selection=window.getSelection();
    let el=selection?.anchorNode;
    if(el?.nodeType!==1)el=el?.parentElement;
    if(!el || selection.isCollapsed || el.closest(ignore) || !el.isConnected){
      ui.tip.textContent='用鼠标选中原会话中一小段正文，保持选中后点「按选区定位」。';return;
    }
    if(!running && onTarget())run(el);
  };
  async function run(manual,seed=null,job=null) {
    cancel=false;paused=false;running=true;inAudit=!!job;auditButtons();
    ui.bundle.hidden=ui.auditFile.hidden=true;ui.bundle.textContent='再次保存 ZIP';
    ui.bundle.onclick=ui.auditFile.onclick=null;
    const label=!job?'':job.step==='first'?'验收 A · ':job.step==='second'?'验收 B · 保存断点 · ':'验收 B · 恢复验证 · ';
    ui.pause.textContent='暂停';ui.pause.hidden=ui.checkpoint.hidden=false;
    ui.resume.hidden=true;ui.restore.hidden=inAudit;ui.message.textContent='';
    ui.summary.hidden=true;ui.summary.onclick=null;
    ui.resume.onclick=null;ui.download.textContent='再次保存';
    ui.state.style.color='#066c5b';ui.stop.hidden=false;ui.again.hidden=ui.manual.hidden=ui.download.hidden=true;
    ui.download.onclick=null;ui.tip.textContent=inAudit?auditTip:idleTip;ui.details.textContent='';
    ui.state.textContent='正在定位当前会话…';ui.progress.style.width='1%';
    let normal=createLog(seed),recovery='';
    const slow=createLog();
    ui.checkpoint.onclick=()=>{
      try{
        const data=checkpoint(normal,phase>=2||!!seed?.complete);
        const blob=new Blob([JSON.stringify(data)],{type:'application/json'});
        if(blob.size>maxCheckpoint)throw Error('断点超过 64 MiB，请使用部分稿。');
        downloadBlob(blob,safeFilename(title)+'_'+id.slice(0,8)+'.threadpick.json');
        ui.message.textContent='已请求保存普通扫描的 '+data.rows.length+' 条记录。断点含正文，请勿分享。';
      }catch(e){ui.message.textContent=e.message}
    };
    let region,sc,startY,nearEnd,observer,stale=true,cached=[],phase=0,title=getTitle();
    function guard() {
      if(!onTarget()||closed||!ui.host.isConnected)throw Error('会话已切换');
      if(cancel)throw Error('已停止扫描，未触发下载');
      if(sc && !sc.isConnected)throw Error('会话区域重新加载，请重新运行');
    }
    let pausedMs=0;
    const scanTime=()=>performance.now()-pausedMs;
    async function delay(ms) {
      guard();await wait(ms);guard();
      const hold=performance.now();
      while(paused||document.hidden){
        if(document.hidden)ui.tip.textContent='页面位于后台。返回本标签页后继续。';
        await wait(350);guard();
      }
      pausedMs+=performance.now()-hold;
      ui.tip.textContent=inAudit?auditTip:idleTip;
    }
    const maximum=()=>Math.max(0,sc.scrollHeight-sc.clientHeight);
    const move=y=>{guard();sc.scrollTo({top:Math.max(0,Math.min(y,maximum())),behavior:'instant'})};
    const originY=()=>sc===document.scrollingElement?0:sc.getBoundingClientRect().top;
    const frame=()=>({origin:originY(),y:sc.scrollTop,height:sc.clientHeight,max:maximum()});
    function status(message,progress,extra) {
      ui.state.textContent=label+message;
      if(job)progress=(job.step==='first'?0:.5)+progress*.5;
      ui.progress.style.width=Math.round(100*Math.min(1,Math.max(.01,progress)))+'%';
      ui.details.textContent='普通扫描 '+normal.records.length+'　·　慢速扫描 '+slow.records.length+(extra?'\n'+extra:'');
      ui.diagText.textContent=diagnostics();
    }
    // Observe banners while virtualized rows exist. A conversation URL in a
    // prompt, answer, tool output, sidebar or navigation is never a parent.
    const links=new Map();
    function bannerText(el){
      const copy=el.cloneNode(true);
      for(const noise of qa(copy,'svg,[aria-hidden="true"],[hidden],.sr-only'))noise.remove();
      return compact(copy.textContent.replace(/[\u200b-\u200f\ufeff]/g,''));
    }
    function observeBanners(){
      for(const a of qa(region.zone,'a[href*="/c/"]')){
        if(!isShown(a)||a.closest(ignore+','+markerSel+','+rendered+','+bubbleSel+',pre,code,p,li,table,article,blockquote,[data-turn],[role="toolbar"]'))continue;
        let u;
        try{u=new URL(a.href,location.href)}catch{continue}
        const source=u.pathname.match(/^\/(?:[\w-]+\/)*c\/([\w-]{1,150})\/?$/)?.[1];
        if(!source||u.origin!==origin||u.username||u.password)continue;
        for(const el of parents(a.parentElement,region.zone,7)){
          if(qa(el,'a').length!==1||q(el,roles+','+prose+',pre,code,button'))break;
          const label=bannerText(el);
          const prefix=label.match(/^(?:接续自|分支自|从以下对话分支|Branched from|Continued from)\s*/i);
          if(!prefix||label.slice(prefix[0].length)!==bannerText(a))continue;
          const found=links.get(source)||{id:source};
          const pos=el.getBoundingClientRect().top-originY()+sc.scrollTop;
          if(Number.isFinite(pos))found.position=Math.round(pos);
          links.set(source,found);
          break;
        }
      }
    }
    function view(force) {
      if(!observer || stale || force || !cached.length || !cached[0].el.isConnected){
        cached=getRows(region.zone,region.manual);stale=false;
        if(capture)observeBanners();
      }else for(const r of cached){
        const box=r.el.getBoundingClientRect();r.top=box.top;r.bottom=box.bottom;
      }
      return cached;
    }
    const collect=(log,full=false,force=false)=>log.add(view(force),frame(),full);
    async function edge(log,top,isSlow) {
      let same=scanTime(),prev='',list=[],start=same;
      const point=top?0:1;
      for(let attempt=0;attempt<260;attempt++) {
        const before=maximum();
        move(top?0:before);await delay(isSlow?450:310);
        list=collect(log);
        const delta=top?sc.scrollTop:maximum()-sc.scrollTop;
        const sample=list[top?0:list.length-1];
        const sig=[Math.round(maximum()),list.length,sample?.uid,sample?.text.length,sample?.num,sample?.text.slice(0,70),sample?.text.slice(-70)].join('|');
        status((isSlow?'2 / 4  反向慢扫':'1 / 4  普通扫描')+' · '+(top?'核对顶部':'核对末尾'),
          isSlow ? .35+.50*(1-point) : .04+.30*point);
        if(sig!==prev || Math.abs(delta)>4 || !list.length){same=scanTime();prev=sig}
        else if(scanTime()-same>(isSlow?2600:1500)){
          list=collect(log,false,true);
          log.boundary(top,list);return;
        }
        if(!list.length && scanTime()-start>5200 || scanTime()-start>105000)break;
      }
      log.warnings.add((top?'顶部':'底部')+'稳定性检查超时');
    }
    async function sweep(log,back,continuing=false) {
      if(!continuing)await edge(log,!back,back);
      const weak=log.records.length&&log.records.every(r=>!r.uid&&!int(r.num));
      let frozen=0,empty=0;
      const start=scanTime();
      for(let i=0;i<28000;i++) {
        guard();
        const max=maximum(), y=sc.scrollTop, fraction=max?Math.max(0,Math.min(1,y/max)):1;
        const progress=back?1-fraction:fraction;
        status((back?'2 / 4  反向慢扫':'1 / 4  普通扫描')+' · '+Math.round(progress*100)+'%',
          back ? .35+.50*progress : .04+.30*progress);
        if((back?y:max-y)<=3)break;
        const step=Math.max(35,Math.floor(sc.clientHeight*(weak?(back ? .32 : .48):(back ? .57 : .88))));
        move(y+(back?-step:step));await delay(weak?(back?390:230):(back?235:100));
        if(Math.abs(sc.scrollTop-y)<2 && Math.abs(max-maximum())<3){
          if(++frozen>7){log.warnings.add('页面滚动停滞');break}await delay(380);
        }else frozen=0;
        let list=collect(log);
        if(!list.length){
          await delay(back?560:250);list=collect(log,false,true);
          if(!list.length && ++empty>10){log.warnings.add('多屏没有识别到正文');empty=0}
        }else empty=0;
        if(job?.step==='second'&&!back&&!job.skip&&list.length&&maximum()>0){
          const ratio=sc.scrollTop/maximum();
          if(ratio>=.42&&ratio<.95&&log.records.length<job.first.rows.length){
            let cp;
            try{
              const candidate=checkpoint(log,false);
              readCheckpoint(candidate);
              cp=candidate;
            }catch{ /* Wait for a connected prefix. */ }
            if(cp&&cp.rows.length&&cp.rows.at(-1).text){
              status('提交本地断点',.18);
              try{
                const value=JSON.stringify({format:'ThreadPickAudit/1',first:job.first,cp});
                await audit.request('put',canonical,job.id,value);
                storedJob=job.id;
              }catch{
                job.skip='storage_error';ui.message.textContent='断点写入失败，继续独立扫描并标记未验收。';
              }
              guard();
              if(storedJob===job.id){
                // End this run. No in-memory rows or seed are passed to the next scanner.
                pendingJob={step:'resume',id:job.id};
                return;
              }
            }
          }
        }
        if(scanTime()-start>2700000 || i===27999){log.warnings.add('本轮扫描超时');break}
      }
      await edge(log,back,back);
    }
    function positions(targets){
      const max=maximum(), step=Math.max(50,sc.clientHeight*.60);
      const sorted=unique(targets.map(r=>Math.max(0,Math.min(1,r.ratio ?? 0)))).sort((a,b)=>a-b);
      const chosen=[];
      for(const p of sorted)if(!chosen.length || (p-chosen.at(-1))*max>=step)chosen.push(p);
      if(chosen.length>55){
        slow.warnings.add('疑点跨越超过 55 个位置，补扫覆盖受限');
        return Array.from({length:55},(_,i)=>chosen[Math.round(i*(chosen.length-1)/54)]);
      }
      return chosen;
    }
    // Positive allowlist only. Never include titles, URLs, messages, errors or DOM attributes.
    function offerSummary(report){
      const rows=report?.rows||[];
      const counts=report?.counts||[normal.records.length,slow.records.length];
      const summary={version:'0.7.1',state:!report?'interrupted':report.findings.length?'review':'scanned',
        phase,forward:counts[0],reverse:counts[1],checkedPositions:report?.tries||0,
        firstComparison:report?.initial||null,blocks:rows.length,
        users:rows.filter(r=>r.role==='user').length,assistants:rows.filter(r=>r.role==='assistant').length,
        messageIds:rows.filter(r=>r.mid).length,empty:rows.filter(r=>!r.text).length,
        conflicts:rows.filter(r=>r.conflict).length,single:rows.filter(r=>r.only).length,
        numbered:rows.filter(r=>int(r.num)).length,inferred:rows.filter(r=>r.role&&!r.explicit).length,unplaced:report?.extra?.length||0,
        contiguous:!!report?.contiguous,warnings:report?.findings.length??null,
        markers:diag.markers,prose:diag.prose,articles:diag.articles,buttons:diag.buttons};
      ui.summary.hidden=false;
      ui.summary.onclick=()=>downloadBlob(new Blob([JSON.stringify(summary,null,2)],{type:'application/json'}),'ThreadPick-scan.json');
    }
    function makePage(report,markdown,scope){
      return globalThis.threadPickPage.render({title,rows:report.rows,markdown,scope,
        warnings:report.findings,source:canonical,extra:report.extra});
    }
    async function completeAudit(report) {
      const first=job.first.rows, second=audit.stats(report);
      const before=audit.diff(first,report.rows), delta=before.out;
      const targets=before.targets.slice();
      for(const n of delta.firstOnly){
        if(first[n-2])targets.push(first[n-2]);
        if(first[n])targets.push(first[n]);
      }
      const spots=positions(targets.filter(r=>r.mid&&int(r.num)&&Number.isFinite(r.ratio)));
      const fresh=createLog();
      for(const [i,p] of spots.entries()){
        status('跨轮差异补扫 '+(i+1)+' / '+spots.length,.99);
        const base=maximum()*p;
        for(const pos of unique([-.6,0,.6].map(n=>Math.round(Math.max(0,Math.min(maximum(),base+sc.clientHeight*n)))))){
          move(pos);await delay(pos===Math.round(base)?540:320);
          collect(fresh,false,true);
        }
      }
      guard();
      const fallback=job.step==='resume'&&!seed;
      const unsafe=fallback||delta.reordered.length||delta.renumbered.length||delta.duplicatesA.length||delta.duplicatesB.length||fresh.warnings.size;
      const fixed=unsafe?{rows:report.rows,added:[],extended:[]}:audit.repair(first,report.rows,fresh.records);
      const changed=fixed.added.length+fixed.extended.length;
      if(changed){
        report.rows=fixed.rows;
        // Recompute row numbers and gap warnings while retaining scan and boundary warnings.
        report.findings=report.persistent.slice();
        Object.assign(report,checkRows(report.rows,[],report.stat,report.findings,report.notes));
        report.findings=unique(report.findings);report.notes=unique(report.notes);
      }
      const after=audit.diff(first,report.rows).out;
      const matchesA=!!seed&&audit.prefix(seed.rows,first);
      const matchesB=!!seed&&audit.prefix(seed.rows,report.rows);
      const verified=matchesA&&matchesB&&second.forward>seed.rows.length&&
        seed.rows.every(r=>r.mid&&r.explicit&&r.text&&!r.conflict&&!r.flags.length);
      const cpStatus=fallback?'fallback':!seed?'skipped':verified?'verified':'review';
      const reason=job.skip||(!seed&&!fallback?'no_safe_prefix':null);
      const cpLabel={verified:'断点已写入并读回，续扫前缀与两份结果一致',
        fallback:'断点锚点或前缀已变化，已弃用旧记录并重扫',
        review:'断点已读回，但前缀或续扫证据不足',
        skipped:reason==='storage_error'?'本地写入失败，未验证恢复':'未取得安全的中途断点，未验证恢复'}[cpStatus];
      if(!verified)report.findings.push(cpLabel);
      if(job.first.stats.warnings)report.findings.push('首次扫描有 '+job.first.stats.warnings+' 项疑点，请结合当前结果检查。');
      if(report.rows.some(r=>r.mid&&!/^[a-zA-Z0-9_-]{1,150}$/.test(r.mid)))report.findings.push('部分标识无法写入索引，需核对。');
      if(!after.strong)report.findings.push('两次结果仍有差异或缺少唯一标识，详见验收报告。未确认的旧记录未并入正文。');
      if(fresh.warnings.size)report.findings.push('补扫时页面标识异常，已停用跨轮自动合并。');
      if(slow.warnings.has('疑点跨越超过 55 个位置，补扫覆盖受限'))
        report.findings.push('疑点跨越超过 55 个位置，补扫覆盖受限');
      report.findings=unique(report.findings);
      const coverage=audit.coverage(report.rows);
      report.findings=unique([...report.findings,...coverage.warnings]);
      const statusCode=report.findings.length?'review':changed?'repaired':'matched';
      const conclusion={review:'验收待核对',matched:'可见消息一致，恢复验证通过',repaired:'补扫后一致，恢复验证通过'}[statusCode];
      const overview='A '+first.length+' 条，B '+second.total+' 条，跨轮补回 '+fixed.added.length+' 条，补全 '+fixed.extended.length+' 条。';
      const scope='仅核对当前可见分支。没有独立备份基准，无法排除两次扫描共同漏读。';
      report.notes.push('一键验收 · '+conclusion+'。'+overview,scope);
      if(verified)report.notes.push(cpLabel+'。');
      const record={
        format:'ThreadPickAuditReport/1',version:'0.7.1',state:statusCode,conclusion,scope,independentReference:false,
        checkpoint:{status:cpStatus,reason,detail:cpLabel,reloaded:job.step==='resume',
          count:job.count||0,scrollPercent:job.count?Math.round(job.ratio*100):null,
          matchesA,matchesB,continued:!!seed&&second.forward>job.count},
        positions:'序号从 1 开始。firstOnly、changed、reordered、renumbered、weak、duplicatesA 按 A，secondOnly 和 duplicatesB 按 B，added 和 extended 按最终稿。',
        first:job.first.stats,second,before:delta,
        repair:{positions:spots.length,blocked:!!unsafe,added:fixed.added,extended:fixed.extended},
        coverage,after,final:audit.stats(report),unplaced:report.extra?.length||0,warnings:report.findings
      };
      const md=exportText(title,report);
      record.checkedMarkdownRows=audit.checkOutput(md,id,report.rows);
      const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(md));
      record.markdownSha256=Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join('');
      const html=makePage(report,md,conclusion);
      const blob=audit.archive(md,record,html);
      const name=safeFilename(title)+'_'+id.slice(0,8)+'_验收'+(statusCode==='review'?'_待核对':'');
      guard();
      finish(report);
      ui.state.textContent=conclusion+' · 已请求下载 ZIP';
      ui.details.textContent=overview+'\n'+cpLabel+'。\n\n'+ui.details.textContent;
      ui.tip.textContent='解压 ZIP，打开 ThreadPick.html 阅读。另含 Markdown 和 JSON 报告。若未自动下载，可再次保存。'+scope;
      ui.bundle.hidden=ui.auditFile.hidden=false;
      ui.download.textContent='单独保存 Markdown';
      ui.download.onclick=()=>downloadBlob(new Blob([md],{type:'text/markdown;charset=utf-8'}),name+'.md');
      ui.auditFile.onclick=()=>downloadBlob(new Blob([JSON.stringify(record,null,2)],{type:'application/json'}),'ThreadPick-audit.json');
      ui.bundle.onclick=()=>downloadBlob(blob,name+'.zip');
      ui.stop.hidden=ui.pause.hidden=ui.checkpoint.hidden=true;ui.message.textContent='';
      ui.bundle.onclick();
      if(job.step==='resume'&&storedJob===job.id){
        try{
          await audit.request('remove',canonical,job.id);storedJob=null;
        }catch{ui.message.textContent='本地断点清理未确认，请检查并手动清除。'}
      }
    }
    function finish(report) {
      offerSummary(report);
      const {rows,findings}=report;
      const weak=rows.every(r=>!r.mid&&!int(r.num));
      const preview=(v,tail=false)=>{
        const s=compact(v?.text);
        return tail&&s.length>68?'…'+s.slice(-68):cut(s,68)||'空正文';
      };
      ui.caption.textContent=cut(title,20);
      ui.state.textContent=findings.length?'已请求下载 · 有待核对项':'已请求下载 · 双轮扫描结束';
      ui.state.style.color=findings.length?'#904719':'#066c5b';
      ui.details.textContent=[describe(report),'普通 '+report.counts[0]+'　慢扫 '+report.counts[1]+'　补扫 '+report.tries+' 处',
        '首条　'+preview(rows[0]),'末条　'+preview(rows.at(-1),true),...findings.slice(0,4).map(x=>'⚠ '+x)].join('\n\n');
      ui.progress.style.width='100%';ui.details.scrollTop=0;
      ui.tip.textContent='请查看下载列表。若浏览器未自动保存，可点「再次保存」。将原稿放入扩展选项页或拾谈「会话接力」，即可生成交接文档。';
      if(weak&&audit){
        ui.state.textContent='缺少消息标识 · 仅生成待核对稿';
        ui.tip.textContent='页面没有提供可靠的消息边界。请核对首尾，或用「从备份恢复」按本会话 ID 提取主线。';
      }
      ui.manual.hidden=!findings.length;ui.download.hidden=false;ui.download.onclick=()=>{if(!running)save(title,report)};
      ui.again.textContent='重新扫描';
    }
    try {
      guard();
      if(job?.step==='resume'){
        status('从扩展本地读回断点',.18);
        const saved=JSON.parse(await audit.request('get',canonical,job.id));
        guard();
        if(saved?.format!=='ThreadPickAudit/1'||!Array.isArray(saved.first?.rows)||!saved.first.rows.length||
            !saved.first.stats||saved.first.stats.total!==saved.first.rows.length)throw Error('验收断点缺少首轮记录。');
        seed=readCheckpoint(saved.cp);
        if(seed.complete||seed.rows.length>=saved.first.rows.length)throw Error('验收断点不是中途前缀。');
        normal=createLog(seed);
        job.first=audit.validateSnapshot(saved.first);job.count=seed.rows.length;
        job.ratio=seed.rows.at(-1).ratio;
      }
      let rows=[];
      for(let i=0;i<(capture?24:5);i++){
        region=locate(manual);sc=region.sc;
        rows=view(true);ui.diagText.textContent=diagnostics();
        if(rows.length)break;
        await delay(600);
      }
      if(!rows.length)throw Error('没有定位到可读正文。请选中一小段消息后点「按选区定位」，或展开下方结构诊断。');
      startY=sc.scrollTop;nearEnd=maximum()-startY<80;
      if(typeof MutationObserver!=='undefined'){
        observer=new MutationObserver(changes=>{
          if(changes.some(m=>m.target!==ui.host))stale=true;
        });
        observer.observe(region.zone,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['data-tex','data-latex','data-math','alttext','display','data-message-id','data-turn-id','data-index','hidden','aria-hidden']});
      }
      phase=1;
      if(seed){
        const anchor=seed.rows.at(-1);
        status('重新定位断点 · 核对消息',.03);
        move((seed.complete?1:anchor.ratio)*maximum());await delay(650);
        const live=collect(createLog(),false,true);
        if(!live.some(v=>sameRecord(anchor,v)) || !anchor.text){
          seed=null;normal=createLog();
          recovery='断点位置或消息已变化，已放弃旧记录并重新双扫。';
        }else{
          recovery='从普通扫描的 '+seed.rows.length+' 条断点记录恢复，并重新反向验证。';
        }
        ui.message.textContent=recovery;
      }
      if(seed&&!seed.complete)collect(normal,false,true);
      if(!seed?.complete)await sweep(normal,false,!!seed);
      if(pendingJob)return;
      phase=2;await sweep(slow,true);
      // A URL can survive edits and branch switches. Never silently union stale records.
      if(seed && !prefixMatches(seed,slow.ordered().rows)){
        phase=1;seed=null;normal=createLog();
        recovery='断点与当前分支不一致，已抛弃旧记录并重新普通扫描。';
        ui.message.textContent=recovery;await sweep(normal,false);
      }
      phase=3;status('3 / 4  对齐消息并检查差异',.86);
      await delay(35);
      const a=normal.ordered(),b=slow.ordered(),initial=reconcile(a,b);
      const counts=[a.rows.length,b.rows.length];
      const witnesses=[];let revisit=false;
      if(audit){
        const check=audit.coverage(initial.rows);
        revisit=capture&&check.unanswered.length>0;
        for(const n of [...check.formulas.prompts,...check.formulas.degraded,...check.unanswered,...check.interrupted]){
          const row=initial.rows[n-1];
          if(row.uid||int(row.num))initial.targets.push(row);
          else if(Number.isFinite(row.ratio))initial.targets.push({ratio:row.ratio});
        }
      }
      const spots=positions(initial.targets.filter(r=>r.uid||int(r.num)||r.text===undefined)),repairs=createLog();
      const originalIds=new Set(b.rows.map(r=>r.uid));
      phase=4;
      for(let i=0;i<spots.length;i++){
        status('4 / 4  定点补扫 '+(i+1)+' / '+spots.length,.87+.12*(i+1)/spots.length,'两轮正文差异 '+initial.stat.different+' 个');
        const base=spots[i]*maximum();
        for(const shift of unique([-.32,0,.32].map(n=>Math.round(Math.max(0,Math.min(maximum(),base+sc.clientHeight*n)))))){
          move(shift);await delay(shift===Math.round(base)?550:280);
          // A random jump is not evidence of a new unnumbered message.
          const live=view(true);
          if(revisit && !live.some(r=>r.uid||int(r.num))) {
            const nearby=live.filter(r=>r.bottom>=originY()-2*sc.clientHeight&&r.top<=originY()+3*sc.clientHeight);
            if(nearby.some(r=>r.role==='user'))witnesses.push(createLog().add(nearby,frame(),true));
          }
          const anchored=live.filter(r=>r.uid||int(r.num));
          const seen=slow.add(anchored,frame());
          // Re-read as an independent witness. The slow log may already contain these rows.
          if(seen.length)collect(repairs);
        }
      }
      status('4 / 4  合并正文并生成 Markdown',.99);
      const report=spots.length?reconcile(a,slow.ordered(),repairs.records.filter(r=>originalIds.has(r.uid))):initial;
      Object.assign(report,{counts,initial:{...initial.stat},tries:spots.length});
      guard();
      if(!report.rows.some(r=>r.text))throw Error('只找到空白占位区块，没有生成空文件。请选中一小段正文后再试。');
      if(recovery)report.notes.push(recovery);
      if(sc.clientHeight<80)report.findings.push('滚动区域高度异常');
      if(spots.length>0) {
        const repaired=report.rows.length-initial.rows.length;
        if(repaired>0)report.notes.push('定点补扫额外找回 '+repaired+' 个区块。');
      }
      if(capture){
        const fills=gapWitnesses(report.rows,witnesses);
        for(const {i,chunk} of fills)report.rows.splice(i+1,0,...chunk);
        if(fills.length)report.findings.push('依据两次相同补扫和唯一相邻区块补回回复，请复核。');
        const extra=(report.extra||[]).map(r=>({text:r.text}));
        const rows=report.rows.map(r=>{
          if(r.conflict)extra.push({text:r.conflict});
          const m=!r.role&&r.text.match(/^(?:接续自|分支自|从以下对话分支|Branched from|Continued from)\s*\[.*?\]\(https?:\/\/[^/]+\/(?:[\w-]+\/)*c\/([\w-]+)\/?(?:[?#][^)]*)?\)$/i);
          return {role:r.role||'',mid:r.mid||'',text:r.text,flags:r.flags,marker:!!m&&links.has(m[1]),markerId:m&&links.has(m[1])?m[1]:null};
        });
        status('正在保存文件和公式',.99);
        const assets=media?await media.finish(rows):null;
        guard();
        capture.finish({id,title,rows,extra,assets,issues:report.findings.length,markers:[...links.values()],gapRepairs:fills.map(f=>({after:f.i+1,count:f.chunk.length})),
          forward:counts[0],reverse:counts[1],repairPositions:spots.length});
        return;
      }
      if(audit&&!job)report.findings.push(...audit.coverage(report.rows).warnings);
      if(job?.step==='first'){
        pendingJob={step:'second',id:job.id,first:audit.snapshot(report)};
        return;
      }
      if(job){
        await completeAudit(report);
      }else if(audit&&globalThis.threadPickPage){
        const md=exportText(title,report);
        const html=makePage(report,md,'当前页面分支 · 离线副本');
        const base=safeFilename(title)+'_'+id.slice(0,8)+(report.findings.length?'_待核对':'');
        const file=new Blob([html],{type:'text/html;charset=utf-8'});
        guard();finish(report);
        ui.download.textContent='再次保存网页';
        ui.download.onclick=()=>downloadBlob(file,base+'.html');
        ui.bundle.hidden=false;ui.bundle.textContent='保存 Markdown';
        ui.bundle.onclick=()=>downloadBlob(new Blob([md],{type:'text/markdown;charset=utf-8'}),base+'.md');
        ui.tip.textContent='直接打开 HTML 阅读。网页内可以复制消息或下载 Markdown。'+(report.findings.length?'请核对首尾，缺失时可从备份恢复。':'');
        ui.download.onclick();
      }else{finish(report);save(title,report)}
    }catch(e){
      if(closed || pending || pendingJob || !onTarget())return;
      if(capture){capture.finish(cancel?{cancelled:true}:{error:'网页扫描失败。'});return}
      offerSummary(null);
      ui.state.style.color='#974715';ui.state.textContent=cancel?'已停止':'导出未完成';
      ui.details.textContent=cut(String(e.message||'未能识别页面布局'),240);
      ui.tip.textContent='可在原会话选中正文后点「按选区定位」。结构诊断只显示数量，不显示聊天内容。';
      ui.manual.hidden=false;
      if(normal.records.length||slow.records.length){
        ui.download.hidden=false;ui.download.textContent='保存部分稿';
        ui.download.onclick=()=>{
          try{
            const a=normal.ordered(),b=slow.ordered(),r=reconcile(a,b);
            r.findings.unshift('扫描中断，仅保存已读取的片段。此文件不能用作完整导出。');
            save(title,{...r,partial:true,counts:[a.rows.length,b.rows.length],initial:r.stat,tries:0});
          }catch{ui.message.textContent='部分稿生成失败。请尝试保存断点。'}
        };
        ui.tip.textContent='可保存部分稿或普通扫描断点。关闭面板会清除内存中的进度。';
        try{
          const next=checkpoint(normal,phase>=2||!!seed?.complete);
          ui.resume.hidden=false;ui.resume.onclick=()=>{if(!running&&onTarget())run(null,next)};
        }catch{ui.checkpoint.hidden=true}
      }else ui.checkpoint.hidden=true;
    }finally{
      observer?.disconnect();running=false;inAudit=false;
      if(!closed && onTarget() && sc?.isConnected && startY!==undefined){
        try{sc.scrollTo({top:nearEnd?maximum():Math.min(startY,maximum()),behavior:'instant'})}catch{}
      }
      if(capture){ui.close.onclick();return}
      ui.stop.hidden=ui.pause.hidden=true;ui.again.hidden=ui.restore.hidden=false;ui.diagText.textContent=diagnostics();
      if(!onTarget())ui.close.onclick();
      if(pendingJob&&!closed&&onTarget()){
        const next=pendingJob;pendingJob=null;run(manual,null,next);
      }else if(pending&&!closed&&onTarget()){
        const next=pending;pending=null;run(null,next);
      }else{
        auditButtons();
        if(storedJob&&job){
          ui.resume.hidden=true;
          ui.tip.textContent='已保留验收断点。可继续上次验收，或清除断点后重新开始。';
        }
      }
    }
  }
  async function start(){
    if(capture){run().catch(()=>capture.finish({error:'页面读取失败。'}));return}
    if(audit){
      try{storedJob=await audit.request('peek',canonical)}catch{
        ui.message.textContent='验收存储不可用，可尝试重新加载扩展。';
      }
      if(!onTarget()||closed)return;
      globalThis.threadPickStart=startAudit;
      if(direct){startAudit();return}
      if(storedJob){
        ui.stop.hidden=ui.pause.hidden=ui.checkpoint.hidden=true;
        ui.again.hidden=ui.restore.hidden=false;ui.again.textContent='普通导出';
        ui.state.textContent='上次验收尚未完成';
        ui.tip.textContent='可从本地断点继续，或清除后重新验收。';auditButtons();return;
      }
    }
    run();
  }
  start();
})();
