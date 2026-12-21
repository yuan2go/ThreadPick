import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {worker,unpack} from './audit-helpers.mjs';
import {JSDOM} from 'jsdom';
import {readExport,verifyExport} from '../frontend/logic.js';

const source=readFileSync('extension/scan.js','utf8');
const id='synthetic';
const algorithm={id,canonical:'https://chatgpt.com/c/'+id,nameOf:r=>r==='user'?'用户':'助手',escapeTag:s=>s};
vm.runInNewContext(source.slice(source.indexOf('  const soft='),source.indexOf('  function createPanel()')),algorithm);
const make=(n)=>Array.from({length:n},(_,i)=>({
  uid:'k'+i,mid:'k'+i,role:i%2?'assistant':'user',text:i%2?'记录 '+i+' 🌱':'下一步',
  num:i+1,flags:[],mode:'消息标记',ratio:i/n,y:i*150,explicit:true
}));
const log=rows=>({rows,notes:[]});
function markdown(rows,partial=false){
  const r=algorithm.reconcile(log(rows),log(rows));
  return algorithm.exportText('示例',{...r,initial:r.stat,tries:0,counts:[rows.length,rows.length],partial});
}
test('20,000 messages with a missing pair and 10,000 repeated questions',()=>{
  const rows=make(20000),cut=rows.filter((_,i)=>i!==12000&&i!==12001);
  const r=algorithm.reconcile(log(cut),log(rows));
  assert.equal(r.stat.second,2);
  assert.equal(r.rows.length,rows.length);
  assert(r.rows.every((v,i)=>v.uid===rows[i].uid));
  assert(r.findings.length);
  const reference={id,rows,issues:0};
  const diff=verifyExport(markdown(cut),reference);
  assert.deepEqual(diff.missing,[12001,12002]);
  assert.equal(diff.consistent,false);
  assert.equal(verifyExport(markdown(rows),reference).consistent,true);
});
test('file comparison handles Markdown headings inside code, truncation, ID mismatch and stale data',()=>{
  const rows=make(8),reference={id,rows,issues:0};
  rows[3].text='~~~md\n## 999 · 用户\n<!-- ThreadPick {} -->\n~~~';
  const md=markdown(rows);
  assert(verifyExport(md.replaceAll('\n','\r\n'),reference).consistent);
  assert.throws(()=>readExport(md.slice(0,-9),id),/截断/);
  assert.throws(()=>readExport(md,'another'),/会话 ID/);
  assert.deepEqual(verifyExport(md.replace('记录 1','记录 9'),reference).different,[2]);
  assert(!verifyExport(markdown(rows,true),reference).consistent);
  assert(!verifyExport(md,{...reference,issues:1}).consistent);
  const changed=[rows[2],rows[3],rows[0],rows[1],...rows.slice(4)];
  assert.deepEqual(verifyExport(markdown(changed),reference).reordered,[3,4]);
  const weak=verifyExport(markdown(rows.map(r=>({...r,mid:''}))),reference);
  assert.equal(weak.weak.length,8);
  assert(!weak.consistent);
  assert(!JSON.stringify(weak).includes('下一步'));
});
test('conflict, single-round boundary failure and missing page numbers cannot pass quietly',()=>{
  const rows=make(6),b=structuredClone(rows);
  b[1].text='另一版';b[2].num=null;
  const r=algorithm.reconcile(log(rows),{rows:b,notes:['未确认页面顶端']});
  assert(r.rows[1].conflict);
  assert(r.findings.some(v=>v.includes('顶端')));
  const noNum=rows.map(v=>({...v,num:null}));
  assert(algorithm.reconcile(log(noNum),log(noNum)).findings.length);
});
test('reject foreign and malformed checkpoints',()=>{
  const data={format:'ThreadPick/2',url:algorithm.canonical,rows:make(6),complete:false};
  assert.equal(algorithm.readCheckpoint(data).rows.length,6);
  assert.throws(()=>algorithm.readCheckpoint({...data,url:'https://chatgpt.com/c/other'}),/地址/);
  for(const rows of [[],[null],[...data.rows,data.rows[0]],[{...data.rows[0],ratio:2}]]){
    assert.throws(()=>algorithm.readCheckpoint({...data,rows}),/不完整/);
  }
});

// Offline DOM with a small moving window. No real browser, credentials or service calls.
const settle=()=>new Promise(resolve=>setImmediate(resolve));
async function page({audit,decorate,capture,direct=true,event,layout='typed',rows=make(22),omitted=[]}={}){
  const {window}=new JSDOM('<!doctype html><title>示例</title><body><aside>无关内容</aside><div id="stage"></div></body>',{pretendToBeVisual:true});
  const {document}=window,stage=document.getElementById('stage');
  stage.style.overflowY='auto';
  Object.defineProperties(stage,{scrollHeight:{value:rows.length*150},clientHeight:{value:600}});
  let shadow,clock=0,ticks=0;
  const attach=window.Element.prototype.attachShadow;
  window.Element.prototype.attachShadow=function(opt){return shadow=attach.call(this,opt)};
  const blobs=[],names=[],moves=[];
  const button=label=>[...shadow.querySelectorAll('button')].find(b=>b.textContent===label&&!b.hidden);
  const session={button,blobs,names,moves,window,stage,rows,get panel(){return shadow}};
  let last=-1;
  function paint(){
    const start=Math.max(0,Math.floor(stage.scrollTop/150)-1);
    if(start===last)return;
    last=start;stage.replaceChildren();
    for(let i=start;i<Math.min(start+7,rows.length);i++){
      if(omitted.includes(i))continue;
      const row=rows[i],entry=document.createElement('div');
      entry.dataset.slot=i;
      if(layout==='typed'){
        entry.dataset.testid='conversation-turn-'+row.num;
        entry.dataset.turn=row.role;
        entry.dataset.messageId=row.mid;
      }
      const body=document.createElement('div');
      body.className=row.role==='user'?'whitespace-pre-wrap':'markdown';
      body.textContent=row.text;
      if(layout==='fragments'&&row.role==='assistant'){
        const title=document.createElement('h3'),p=document.createElement('p'),math=document.createElement('div');
        title.textContent='Section '+i;
        p.textContent=row.text; math.dataset.math='x_'+i;
        entry.append(title,p,math);
        entry.insertAdjacentHTML('beforeend','<table><tr><th>Column</th></tr><tr><td>cell</td></tr></table>');
      }else if(layout==='fragments'){
        body.className='user-bubble';
        body.setAttribute('role','button');
        entry.append(body);
        entry.insertAdjacentHTML('beforeend','<div class="justify-end"><button aria-label="Edit message"></button></div>');
      }else entry.append(body);
      decorate?.(entry,body,i);
      stage.append(entry);
    }
    const notice=document.createElement('div');
    if(layout==='fragments')stage.insertAdjacentHTML('afterbegin','<div>昨天</div>');
    notice.textContent='你已达到此对话的长度上限，你可以开始新聊天以继续对话。';
    stage.append(notice);
  }
  stage.scrollTo=({top})=>{stage.scrollTop=top;moves.push(top);paint()};
  paint();
  window.HTMLElement.prototype.getClientRects=()=>[1];
  window.HTMLElement.prototype.getBoundingClientRect=function(){
    const slot=this.closest('[data-slot]');
    const top=slot?Number(slot.dataset.slot)*150-stage.scrollTop:0;
    return {top,bottom:top+150,left:320,right:1200,width:880};
  };
  class Stub extends URL{
    static createObjectURL(blob){blobs.push(blob);return 'blob:synthetic'}
    static revokeObjectURL(){}
  }
  window.HTMLAnchorElement.prototype.click=function(){names.push(this.download)};
  const ctx={window,document,URL:Stub,Blob,MutationObserver:window.MutationObserver,
    getComputedStyle:window.getComputedStyle.bind(window),location:{origin:'https://chatgpt.com',pathname:'/c/'+id},
    performance:{now:()=>clock},setTimeout:(cb,ms)=>{
      clock+=ms;
      queueMicrotask(()=>{
        if(++ticks>500)throw Error('scanner did not terminate');
        if(ms<60000)event?.(session,ms);
        cb();
      });
    },setInterval:()=>0,clearInterval:()=>{}};
  session.location=ctx.location;
  if(audit)audit.attach(ctx,direct);
  if(capture){
    ctx.location.href='https://chatgpt.com/c/'+id;
    ctx.threadPickCapture={finish:data=>{if(!session.trace)session.trace=data}};
  }
  vm.runInNewContext(source,ctx);
  await settle();
  if(audit&&!capture){
    for(let i=0;i<150;i++){
      if(button('一键验收')||button('继续上次验收'))break;
      await new Promise(resolve=>setTimeout(resolve,2));
    }
    assert(button('一键验收')||button('继续上次验收'),shadow.textContent);
  }
  return session;
}
test('real scanner IIFE, plain layout and a length notice with no main or IDs',async t=>{
  const s=await page({layout:'plain',rows:make(10)});
  t.after(()=>s.window.close());
  assert.equal(s.blobs.length,1);
  const md=await s.blobs[0].text();
  assert(!md.includes('无关内容')&&!md.includes('长度上限'));
  assert.deepEqual(readExport(md,id).rows.map(r=>r.text),s.rows.map(r=>r.text));
  assert.match(s.names[0],/待核对/);
  s.button('保存诊断').click();
  const diagnostics=await s.blobs[1].text();
  assert.equal(JSON.parse(diagnostics).blocks,10);
  assert(!/synthetic|示例|记录|下一步|chatgpt\.com/.test(diagnostics));
});
test('stop, partial draft, export checkpoint, import in a fresh document and resume',async t=>{
  let interrupted=false;
  const first=await page({event:s=>{
    if(!interrupted&&s.stage.scrollTop>850){
      interrupted=true;s.button('停止').click();
    }
  }});
  t.after(()=>first.window.close());
  assert.equal(first.blobs.length,0);
  first.button('保存部分稿').click();
  assert(readExport(await first.blobs[0].text(),id).partial);
  first.button('保存断点').click();
  const data=JSON.parse(await first.blobs[1].text());
  assert(data.rows.length>2&&data.rows.length<22);
  let stop=true;
  const second=await page({event:s=>{if(stop){stop=false;s.button('停止').click()}}});
  t.after(()=>second.window.close());
  const file=second.panel.querySelector('input');
  Object.defineProperty(file,'files',{value:[first.blobs[1]]});
  await file.onchange();await settle();
  assert.equal(second.blobs.length,1);
  const md=await second.blobs[0].text();
  assert.match(md,/断点记录恢复/);
  assert(verifyExport(md,{id,rows:second.rows,issues:0}).consistent,md.slice(0,400));
});
test('failure after forward scan, retry against changed branch discards stale text',async t=>{
  let broken=false;
  const s=await page({event:(s,ms)=>{
    if(!broken && ms===450){
      broken=true;
      const scroll=s.stage.scrollTo;
      s.stage.scrollTo=opts=>{s.stage.scrollTo=scroll;throw Error('interrupted')};
    }
  }});
  t.after(()=>s.window.close());
  assert.equal(s.blobs.length,0);
  s.rows[1].text='替换后的内容';
  s.button('从断点继续').click();
  await settle();
  const md=await s.blobs[0].text();
  assert.match(md,/抛弃旧记录/);
  assert(!md.includes('记录 1 🌱'));
  assert(verifyExport(md,{id,rows:s.rows,issues:0}).consistent);
});
test('pause resumes in place and shared omissions are marked',async t=>{
  let state=0;
  const s=await page({omitted:[8,9],event:(s,ms)=>{
    if(!state && ms===100){s.button('暂停').click();state=1}
    if(state===1 && ms===350){s.button('继续').click();state=2}
  }});
  t.after(()=>s.window.close());
  assert.equal(state,2);assert.equal(s.blobs.length,1);
  const md=await s.blobs[0].text();
  assert.match(md,/页面编号不连续/);
  assert.deepEqual(verifyExport(md,{id,rows:s.rows,issues:0}).missing,[9,10]);
});
test('only a fresh matching observation clears a single-pass warning',()=>{
  const rows=make(12),a=log(rows.filter((_,i)=>i!==4)),b=log(rows);
  const missing=algorithm.reconcile(a,b);
  assert.equal(missing.stat.second,1);
  assert(missing.findings.length);
  assert.equal(algorithm.reconcile(a,b,[rows[4]]).stat.confirmed,1);
  assert.equal(algorithm.reconcile(a,b,[{...rows[4],text:'changed'}]).stat.confirmed,0);
});
test('a page switch cancels without downloading into the next conversation',async t=>{
  let switched=false;
  const s=await page({event:(s,ms)=>{
    if(ms===100&&!switched){switched=true;s.location.pathname='/c/other'}
  }});
  t.after(()=>s.window.close());
  assert(switched);
  assert.equal(s.blobs.length,0);
  assert(!s.panel.host.isConnected);
});
test('importing a checkpoint while a scan is active cancels the old observer and downloads once',async t=>{
  const input={format:'ThreadPick/2',url:algorithm.canonical,complete:true,rows:make(22)};
  let imported=false;
  const s=await page({event:(session,ms)=>{
    if(!imported&&ms===100){
      imported=true;
      const field=session.panel.querySelector('input');
      Object.defineProperty(field,'files',{value:[new Blob([JSON.stringify(input)])]});
      field.onchange();
    }
  }});
  t.after(()=>s.window.close());
  assert(imported);
  assert.equal(s.blobs.length,1);
  const md=await s.blobs[0].text();
  assert.match(md,/断点记录恢复/);
  assert(verifyExport(md,{id,rows:s.rows,issues:0}).consistent);
});
test('v0.2 synthetic files remain readable and an old checkpoint passes fresh reverse validation',()=>{
  const demo=JSON.parse(readFileSync('frontend/sample.json','utf8'));
  const old=JSON.parse(readFileSync('tests/fixtures/checkpoint-v02.json','utf8'));
  const previous=algorithm.canonical;
  const rows=['question','answer'].map((mid,i)=>{
    const message=demo.mapping[mid].message;
    return {mid,uid:mid,num:i+1,role:message.author.role,text:message.content.parts[0],explicit:true,flags:[]};
  });
  try{
    algorithm.canonical='https://chatgpt.com/c/'+demo.id;
    assert(algorithm.prefixMatches(algorithm.readCheckpoint(old),rows));
  }finally{algorithm.canonical=previous}
  const md=readFileSync('tests/fixtures/web-v02.md','utf8');
  assert(verifyExport(md,{id:demo.id,rows,issues:0}).consistent);
});

async function result(session){
  assert.equal(session.blobs.length,1,session.panel.textContent);
  assert.match(session.names[0],/验收.*\.zip$/);
  return unpack(Buffer.from(await session.blobs[0].arrayBuffer()));
}
test('one-click panel replaces ordinary export, roundtrips a real IDB transaction, saves a single bundle',async t=>{
  const audit=worker();
  let clicked=false;
  const s=await page({audit,direct:false,event:s=>{
    if(!clicked&&s.button('一键验收')){clicked=true;s.button('一键验收').click()}
  }});
  t.after(()=>s.window.close());
  const {md,report,json}=await result(s);
  assert.deepEqual(audit.ops,['peek','part','put','get','remove']);
  assert.equal(report.state,'matched',json);
  assert.equal(report.checkpoint.status,'verified');
  assert(report.checkpoint.count>0&&report.checkpoint.count<s.rows.length);
  assert(report.checkpoint.matchesA&&report.checkpoint.matchesB&&report.checkpoint.continued);
  assert.equal(report.before.matched,s.rows.length);
  assert.equal(report.independentReference,false);
  assert.equal(report.final.warnings,0);
  assert(!/示例|记录 \d|下一步|synthetic|chatgpt\.com|"k\d+"/.test(json));
  assert.deepEqual(readExport(md,id).rows.map(r=>r.text),s.rows.map(r=>r.text));
  s.button('单独保存 Markdown').click();s.button('保存验收报告').click();
  assert.equal(await s.blobs[1].text(),md);
  assert.equal(await s.blobs[2].text(),json);
  assert.equal(await audit.attach().request('peek',algorithm.canonical),null);
});
test('stop after persistence and recover from the same store in a fresh document',async t=>{
  const audit=worker();
  let stopped=false;
  const first=await page({audit,event:s=>{
    if(!stopped&&audit.ops.includes('get')){stopped=true;s.button('停止').click()}
  }});
  assert(stopped&&first.button('继续上次验收'));
  assert.equal(first.blobs.length,0);
  first.window.close();
  const paused=await page({audit,direct:false});
  assert(paused.button('继续上次验收'));
  assert.equal(paused.blobs.length,0);
  paused.window.close();
  const second=await page({audit});
  t.after(()=>second.window.close());
  const {report}=await result(second);
  assert.equal(report.state,'matched');
  assert.deepEqual(audit.ops,['peek','part','put','get','peek','peek','get','remove']);
});
test('a changed prefix on the same route is discarded and fallback never passes',async t=>{
  const rows=make(26);rows[1].text='old-branch';
  const audit=worker({onWrite:()=>{rows[1].text='current-branch'}});
  const s=await page({rows,audit});
  t.after(()=>s.window.close());
  const {md,report}=await result(s);
  assert.equal(report.checkpoint.status,'fallback');
  assert.equal(report.state,'review');
  assert.match(s.names[0],/待核对/);
  assert(!md.includes('old-branch')&&md.includes('current-branch'));
  assert.deepEqual(report.before.changed,[2]);
  assert(report.repair.blocked);
});
test('an unavailable store or a short conversation cannot silently pass recovery',async t=>{
  for(const [failWrite,total,reason] of [[true,22,'storage_error'],[false,6,'no_safe_prefix']]){
    const audit=worker({failWrite});
    const s=await page({audit,rows:make(total)});
    t.after(()=>s.window.close());
    const {md,report}=await result(s);
    assert.equal(report.state,'review');
    assert.equal(report.checkpoint.status,'skipped');
    assert.equal(report.checkpoint.reason,reason);
    assert.equal(readExport(md,id).rows.length,total);
    assert(!audit.ops.includes('get'));
  }
});
test('gap in both B sweeps can be filled only by a new live confirmation between two anchors',async t=>{
  const omitted=[],rows=make(38);
  const audit=worker({onWrite:()=>omitted.push(28,29)});
  let live=false;
  const s=await page({audit,rows,omitted,event:s=>{
    if(s.panel.textContent.includes('跨轮差异补扫')){live=true;omitted.length=0}
  }});
  t.after(()=>s.window.close());
  const {md,report,json}=await result(s);
  assert(live,json);
  assert.deepEqual(report.before.firstOnly,[29,30]);
  assert.deepEqual(report.repair.added,[29,30],json);
  assert.equal(report.state,'repaired',json);
  assert(report.after.strong);
  assert.deepEqual(readExport(md,id).rows.map(r=>r.mid),rows.map(r=>r.mid));
});
test('two matching scans with a shared numbered omission are still flagged',async t=>{
  const s=await page({audit:worker(),omitted:[16,17]});
  t.after(()=>s.window.close());
  const {report}=await result(s);
  assert(report.after.strong);
  assert.equal(report.state,'review');
  assert.equal(report.final.contiguous,false);
});
test('temporary records are chunked, URL-bound, non-overwriting, expiring and job-specific',async()=>{
  const audit=worker(),api=audit.attach(),url=algorithm.canonical,key=crypto.randomUUID();
  const payload='x'.repeat(524287)+'🌱中文';
  await api.request('put',url,key,payload);
  assert.deepEqual(audit.ops,['part','part','put']);
  assert.equal(await api.request('get',url,key),payload);
  await assert.rejects(api.request('get',url+'-other',key));
  await assert.rejects(api.request('put',url,crypto.randomUUID(),'replace'));
  await assert.rejects(api.request('remove',url,crypto.randomUUID()));
  assert.equal(await api.request('peek',url),key);
  audit.expire();
  assert.equal(await api.request('peek',url),null);
  await assert.rejects(api.request('get',url,key));
});
test('unverified history cannot fill a gap, replace a conflict or hide duplicate and weak IDs',()=>{
  const {repair,diff}=worker().attach(),a=make(8),b=a.filter(r=>r.num!==4);
  assert.equal(repair(a,b,[]).added.length,0);
  assert.equal(repair(a,b,a.slice(3)).added.length,0);
  assert.equal(repair(a,b,a.concat({...a[3],text:'changed'})).added.length,0);
  assert.equal(repair(a,b,a).added[0],4);
  const short=structuredClone(a);short[1].text='记录';
  assert.equal(repair(a,short,a).extended[0],2);
  short[1].text='new version';
  assert.equal(repair(a,short,a).extended.length,0);
  short[0].mid=short[1].mid;
  assert(!diff(short,short).out.strong);
  short[0].mid='';
  assert(!diff(short,short).out.strong);
  const reversed=[...a].reverse();
  assert.equal(diff(a,reversed).out.reordered.length,7);
});

test('20,000-message acceptance roundtrips storage, aligns repeated prompts and verifies the generated file',async()=>{
  const api=worker().attach(),rows=make(20000);
  const r=algorithm.reconcile(log(rows),log(rows));
  const first=api.snapshot({...r,counts:[rows.length,rows.length],tries:0});
  const job=crypto.randomUUID(),url=algorithm.canonical;
  await api.request('put',url,job,JSON.stringify(first));
  const restored=api.validateSnapshot(JSON.parse(await api.request('get',url,job)));
  assert(api.diff(restored.rows,rows).out.strong);
  const cut=rows.filter((_,i)=>i!==12000&&i!==12001);
  const d=api.diff(restored.rows,cut);
  assert.deepEqual([...d.out.firstOnly],[12001,12002]);
  const fixed=api.repair(restored.rows,cut,rows.slice(11999,12003));
  assert(api.diff(restored.rows,fixed.rows).out.strong);
  const md=markdown(fixed.rows);
  assert.equal(api.checkOutput(md,id,rows),rows.length);
  assert.throws(()=>api.checkOutput(md.replace('记录 1','记录 7'),id,rows),/回读/);
  assert.throws(()=>api.checkOutput(md.slice(0,-20),id,rows),/回读/);
  await api.request('remove',url,job);
});

test('markerless re-rendered prose keeps headings, tables and formulas with replies and excludes UI debris',async t=>{
  const s=await page({layout:'fragments',rows:make(16)});
  t.after(()=>s.window.close());
  const md=await s.blobs[0].text();
  const rows=readExport(md,id).rows;
  assert.equal(rows.length,16,md.slice(0,1800));
  for(const [i,item] of rows.entries()){
    assert.equal(item.role,s.rows[i].role);
    if(i%2){
      assert(item.text.includes('### Section '+i),item.text);
      assert(item.text.includes('cell')&&item.text.includes('x_'+i));
    }else assert.equal(item.text,s.rows[i].text);
  }
  assert(!md.includes('昨天')&&!md.includes('〔未读取到该区块的正文〕'));
});
test('unanchored scans with different ordering stay separate even for repeated prompts',()=>{
  const a=make(10).map(r=>({...r,uid:'',mid:'',num:null}));
  const b=[a[0],{...a[1],text:'other version'},...a.slice(2)];
  const r=algorithm.reconcile({rows:a,notes:['未确认页面底端']},log(b));
  assert.deepEqual([...r.rows].map(v=>v.text),b.map(v=>v.text));
  assert.equal(r.extra.length,1);
  assert.equal(r.extra[0].text,a[1].text);
  assert(r.findings.length);
});

test('extension quick export opens offline and roundtrips the exact Markdown without active input markup',async t=>{
  const rows=make(12);
  rows[0].text='</script><script>window.injection=1</script>';
  const s=await page({audit:worker(),direct:false,rows});
  t.after(()=>s.window.close());
  assert.match(s.names[0],/\.html$/);
  const html=await s.blobs[0].text();
  const doc=new JSDOM(html,{runScripts:'dangerously'});
  t.after(()=>doc.window.close());
  const root=doc.window.document;
  assert.equal(doc.window.injection,undefined);
  assert.equal(root.querySelector('.bubble').textContent,rows[0].text);
  assert.equal(root.querySelectorAll('article').length,rows.length);
  s.button('保存 Markdown').click();
  const md=await s.blobs[1].text();
  assert.equal(JSON.parse(root.querySelector('#payload').textContent).markdown,md);
  assert.equal(readExport(md,id).rows.length,rows.length);
  root.querySelector('#theme').click();
  assert(root.documentElement.classList.contains('dark'));
});
test('offline rendering keeps tables, escaped delimiters and inert code, refuses active Markdown targets',()=>{
  const ctx={};
  vm.runInNewContext(readFileSync('extension/page.js','utf8'),ctx);
  const raw='## 标题\n\n| a | b |\n| --- | --- |\n| one\\|two | **值** |\n\n~~~js\n</script><img src=x onerror=alert(1)>\n~~~\n\n[blocked](javascript:alert) [ok](https://example.org/)';
  const html=ctx.threadPickPage.render({title:'</title><img>',rows:[{role:'assistant',text:raw}],markdown:raw});
  const d=new JSDOM(html);
  const root=d.window.document;
  assert.equal(root.querySelectorAll('img').length,0);
  assert.equal(root.querySelectorAll('.answer a').length,1);
  assert.equal(root.querySelector('td').textContent,'one|two');
  assert.equal(root.querySelector('td strong').textContent,'值');
  assert(root.querySelector('pre code').textContent.includes('<img'));
  d.window.close();
});

test('math siblings stay in order across author boundaries, including user bubbles and MathJax',async t=>{
  const s=await page({audit:worker(),decorate(entry,body,i){
    if(i===0)body.insertAdjacentHTML('beforeend','<span data-latex="u_i"></span>');
    if(i===1){
      const author=entry.ownerDocument.createElement('div');
      author.dataset.messageAuthorRole='assistant';
      entry.append(author);author.append(body);
      author.insertAdjacentHTML('beforeend','<div class="katex-display"><span class="katex" data-math="\\frac{x}{y}"><span aria-hidden="true">noise</span></span></div><div class="markdown">then <math alttext="z^2"></math></div>');
      entry.insertAdjacentHTML('beforeend','<mjx-container display="true"><math><semantics><annotation encoding="application/x-tex">a+b</annotation></semantics></math></mjx-container><div hidden data-tex="hidden"></div><div data-message-author-role="tool"><span data-math="private"></span></div>');
    }
  }});
  t.after(()=>s.window.close());
  const {md,report,html}=await result(s);
  const rows=readExport(md,id).rows;
  assert.equal(rows[0].text,'下一步$u_i$');
  assert.equal(rows[1].text,'记录 1 🌱\n\n$$\n\\frac{x}{y}\n$$\n\nthen $z^2$\n\n$$\na+b\n$$');
  assert(!md.includes('private')&&!md.includes('noise')&&!md.includes('hidden'));
  assert.deepEqual(report.coverage.formulas,{inline:2,display:2,prompts:[],degraded:[]});
  assert(html.includes('\\frac{x}{y}'));
  assert.equal(report.state,'matched');
});

test('identical scans still flag round jumps and missing or unreadable formulas',async t=>{
  const rows=make(22);
  rows[1].text='### 第8轮研究完成';
  rows[2].text='第9轮研究完成';
  rows[3].text='| R9 | R10 |\n第10轮研究建议\n定义为：';
  rows[5].text='**第11轮研究已完成。**';
  const s=await page({rows,audit:worker(),decorate(entry,body,i){
    if(i===7)body.insertAdjacentHTML('afterend','<mjx-container aria-label="square"><svg></svg></mjx-container>');
  }});
  t.after(()=>s.window.close());
  const {md,report}=await result(s);
  assert(report.after.strong);
  assert.equal(report.state,'review');
  assert.deepEqual(report.coverage.gaps,[9,10]);
  assert.deepEqual(report.coverage.mentionedOnly,[9,10]);
  assert.deepEqual(report.coverage.formulas.prompts,[4]);
  assert.deepEqual(report.coverage.formulas.degraded,[8]);
  assert(md.includes('〔公式缺少 TeX 原文〕square'));
  assert(md.includes('待核对轮次 9、10'));
});

test('coverage excludes fenced examples, recognizes bracket math, and bounds large jumps',()=>{
 const api=worker().attach();
 const c=api.coverage([{role:'assistant',text:'第1轮研究已完成\n~~~\n第2轮研究已完成\n~~~\n定义为：\n\\[\nx=2\n\\]\n以及 \\(y\\)\n第99999轮已完成'}],[2]);
 assert.deepEqual([...c.completed],[1,99999]);
 assert.equal(c.gaps.length,0);assert.equal(c.wide.length,1);
 assert.equal(c.formulas.prompts.length,0);
 assert.equal(c.formulas.display,1);assert.equal(c.formulas.inline,1);
 assert.equal(c.missing[0],2);
});

test('unmarked action strips are not empty user bubbles and explicit placeholders stay visible',async t=>{
  const s=await page({layout:'plain',rows:make(12),decorate(entry,body,i){
    entry.insertAdjacentHTML('beforeend','<div class="justify-end"><button>编辑</button><button>分享</button></div>');
    if(i===2)entry.insertAdjacentHTML('beforeend','<div data-message-author-role="user" data-message-id="pending"></div>');
  }});
  t.after(()=>s.window.close());
  const rows=readExport(await s.blobs[0].text(),id).rows;
  assert.equal(rows.filter(r=>r.text==='〔未读取到该区块的正文〕').length,1);
  assert.equal(rows.filter(r=>r.mid==='pending').length,1);
  assert(!rows.some(r=>/编辑|分享/.test(r.text)));
});

test('trace capture sees an isolated source banner, ignores messages, sidebar and cross-origin links',async t=>{
 const s=await page({audit:worker(),capture:true,direct:false,decorate(entry,body,i){
   if(i===1)body.innerHTML='<p>接续自 <a href="https://chatgpt.com/c/fake">Test</a></p>';
   if(i===3)entry.ownerDocument.querySelector('#stage').insertAdjacentHTML('beforeend',
    '<div>接续自 <a href="https://chatgpt.com/c/upstream">Here</a></div><div>接续自 <a href="https://example.org/c/bad">Other</a></div><nav>接续自 <a href="https://chatgpt.com/c/sidebar">Aside</a></nav>');
 }});
 t.after(()=>s.window.close());
 assert.equal(s.blobs.length,0);
 assert.equal(s.trace?.id,id);
 assert(s.trace.rows.length>=22);
 assert.deepEqual(Array.from(s.trace.markers,m=>m.id),['upstream']);
 assert(s.trace.rows.some(r=>r.marker));
});

test('decorative banner text and standalone nested math do not hide the source or simulate a lost formula',async t=>{
 const s=await page({audit:worker(),capture:true,direct:false,decorate(entry,body,i){
   if(i===2)entry.ownerDocument.querySelector('#stage').insertAdjacentHTML('beforeend',
    '<div>接续自<span aria-hidden="true">↪</span><a href="/c/up"><span>Earlier</span><svg><title>open</title></svg></a></div>'+
    '<div class="katex-display"><span class="katex" data-tex="y=x"><math></math></span></div>');
 }});
 t.after(()=>s.window.close());
 assert.deepEqual(Array.from(s.trace.markers,m=>m.id),['up']);
 const math=s.trace.rows.find(r=>r.text.includes('y=x'));
 assert(math);
 assert(!math.flags.some(f=>f.includes('公式节点未能定位')));
});
test('anonymous gap repair needs unique flanks and two consistent witnesses',()=>{
 const item=(role,text)=>({role,text,flags:[]});
 const left=[item('assistant','left answer'),item('user','again')];
 const right=[item('user','status'),item('assistant','current answer')];
 const rows=[...left,...right],live=[...left,item('assistant','omitted'),...right];
 const fill=windows=>algorithm.gapWitnesses(rows,windows);
 assert.equal(fill([live]).length,0);
 assert.equal(fill([live,live]).length,0);
 assert.equal(fill([live,[...live]])[0].chunk[0].text,'omitted');
 assert.equal(fill([live,[...live],[...left,item('assistant','changed'),...right]]).length,0);
 assert.equal(algorithm.gapWitnesses([...rows,...rows],[live,[...live]]).length,0);
});
