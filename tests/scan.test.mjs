import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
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
async function page({event,layout='typed',rows=make(22),omitted=[]}={}){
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
      entry.append(body);
      stage.append(entry);
    }
    const notice=document.createElement('div');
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
  vm.runInNewContext(source,ctx);
  await settle();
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
