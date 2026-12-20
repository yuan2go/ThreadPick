import {JSDOM} from 'jsdom';
import {readFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import vm from 'node:vm';
const program=spawn('target/release/threadpick'+(process.platform==='win32'?'.exe':''),['--no-open']);
const [line]=await once(program.stdout,'data');
const root=line.toString().match(/http:\/\/127\.0\.0\.1:\d+\//)[0];
const realFetch=globalThis.fetch;
const response=await realFetch(root);
const html=await response.text();
const {window}=new JSDOM(html,{url:root});
globalThis.window=window;
globalThis.document=window.document;
const downloads=[];
window.HTMLAnchorElement.prototype.click=function(){downloads.push(this.download)};
globalThis.fetch=(url,opts)=>realFetch(new URL(url,root),opts);
class LocalWorker{
  constructor(path){
    const context={self:{postMessage:msg=>queueMicrotask(()=>{if(!this.dead)this.onmessage({data:msg})})},
      File,Blob,TextDecoder,DecompressionStream,Uint8Array,DataView,performance};
    this.ctx=context;
    vm.runInNewContext(readFileSync('frontend'+path,'utf8'),context);
  }
  postMessage(data){this.ctx.self.onmessage({data})}
  terminate(){this.dead=true}
}
globalThis.Worker=LocalWorker;
const el=id=>document.getElementById(id);
async function until(fn){for(let i=0;i<200;i++){if(fn())return;await new Promise(r=>setTimeout(r,15))}throw Error(el('message').textContent+' / '+el('service').textContent)}
try {
  await import('../frontend/app.js');
  await until(()=>el('bookmark').href);
  assert(el('bookmark').href.startsWith('javascript:'));
  el('target').value='https://chatgpt.com/c/demo-123?junk=yes';el('target').oninput();
  assert.equal(el('open').href,'https://chatgpt.com/c/demo-123');
  el('demo').click();
  await until(()=>!el('result').hidden);
  assert.equal(el('branchCount').textContent,'1');
  assert.equal(el('userCount').textContent,'1');
  el('save').click();
  await until(()=>downloads.length===1);
  assert(downloads[0].endsWith('.md'));
  el('raw').click();assert(downloads[1].endsWith('.json'));
  el('clear').click();el('scan').click();
  await until(()=>!el('browse').hidden);
  el('list').children[0].click();
  await until(()=>!el('result').hidden);
  assert.equal(el('identity').textContent,'demo-thread-01');
  const source=readFileSync('extension/scan.js','utf8');
  const doc=JSON.parse(readFileSync('frontend/sample.json','utf8'));
  const scan={id:doc.id,canonical:'https://chatgpt.com/c/'+doc.id,
    nameOf:r=>r==='user'?'用户':'助手',escapeTag:s=>s};
  vm.runInNewContext(source.slice(source.indexOf('  const soft='),source.indexOf('  function createPanel()')),scan);
  const rows=['question','answer'].map((mid,i)=>{
    const msg=doc.mapping[mid].message;
    return {mid,uid:mid,num:i+1,role:msg.author.role,text:msg.content.parts[0],explicit:true,flags:[]};
  });
  const log={rows,notes:[]};
  const result=scan.reconcile(log,log);
  const md=scan.exportText(doc.title,{...result,counts:[2,2],initial:result.stat,tries:0});
  async function compare(text){
    await el('markdown').onchange({target:{files:[new File([text],'web.md')]}});
    return el('comparison').textContent;
  }
  assert.match(await compare(md),/当前分支一致/);
  el('report').click();
  assert.equal(downloads.at(-1),'ThreadPick-report.json');
  assert.match(await compare(md.replace('10 cm','11 cm')),/正文不同 1 条/);
  assert.match(await compare(md.slice(0,-8)),/截断/);
  assert(el('report').hidden);
  el('exit').click();await until(()=>document.body.textContent.includes('已退出'));
  console.log('Local UI connected to Rust: URL, demo, index select, preview, MD, JSON, comparison, stop OK');
} finally {
  program.kill();
  window.close();
}
// Downloads keep delayed object URL cleanup timers alive for 60 seconds.
process.exit(0);
