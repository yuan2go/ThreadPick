import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import test from 'node:test';
import {deflateRawSync} from 'node:zlib';
import {targetOf,basename} from '../frontend/logic.js';

const fixture=readFileSync('frontend/sample.json','utf8');
const sample=JSON.parse(fixture), id=sample.id;
const worker=readFileSync('extension/archive-worker.js','utf8');
const sandbox={self:{},TextDecoder,DecompressionStream,Uint8Array,DataView};
vm.runInNewContext(worker,sandbox);
const scan=(files,id='')=>sandbox.load(files,id,()=>{});
const f=(a,n='conversations.json')=>new File([typeof a==='string'?a:JSON.stringify(a)],n);
const other={...sample,title:sample.title,id:'different',note:'https://chatgpt.com/c/'+id};
function zip(payload,damage=false) {
  const raw=Buffer.from(payload), data=deflateRawSync(raw), name=Buffer.from('offline/conversations-001.json');
  const local=Buffer.alloc(30),central=Buffer.alloc(46),end=Buffer.alloc(22);
  local.writeUInt32LE(0x04034b50);local.writeUInt16LE(8,8);local.writeUInt16LE(name.length,26);
  central.writeUInt32LE(0x02014b50);central.writeUInt16LE(8,10);
  central.writeUInt32LE(damage?1:sandbox.crc(raw),16);
  central.writeUInt32LE(data.length,20);central.writeUInt32LE(raw.length,24);central.writeUInt16LE(name.length,28);
  end.writeUInt32LE(0x06054b50);end.writeUInt16LE(1,8);end.writeUInt16LE(1,10);
  end.writeUInt32LE(central.length+name.length,12);end.writeUInt32LE(local.length+name.length+data.length,16);
  return new File([local,name,data,central,name,end],'fixture.zip');
}
vm.runInNewContext('function crc(bytes){return (~crcUpdate(-1,bytes))>>>0}',sandbox);
test('link validation and file name',()=>{
  assert.equal(targetOf('https://chatgpt.com/g/g-demo/c/a-b?x=1#foo').id,'a-b');
  assert.equal(targetOf('https://chatgpt.com.example.org/c/a-b'),null);
  assert.equal(targetOf('https://chatgpt.com/share/share-id').share,true);
  assert.equal(targetOf('user:pass@host'),null);
 assert.equal(targetOf('https://chatgpt.com:8080/c/demo'),null);
  assert.equal(basename('a:/b',id),'a__b_demo-thr');
});
test('same titles and embedded links do not change identity',async()=>{
 const files=[f([sample,other])];
 assert.equal((await scan(files)).list.length,2);
 const result=await scan(files,id);
 assert.equal(JSON.parse(result.selected.raw).id,id);
 assert(!result.selected.raw.includes('different'));
 await assert.rejects(scan(files,'not-found'),/没有找到/);
});
test('arrays, nested groups, split files, UTF-8 and escapes',async()=>{
 const complicated={...sample,note:'{}[]"\n🦀'.repeat(18000)};
 const out=await scan([f([other],'conversations-001.json'),f({conversations:[complicated]},'conversations-003.json')],id);
 assert(out.gap);assert.equal(JSON.parse(out.selected.raw).note,complicated.note);
 const lines=f(JSON.stringify(other)+'\n'+JSON.stringify(sample),'conversations.jsonl');
 assert.equal((await scan([lines],id)).selected.id,id);
});
test('conflicting backup copies and invalid files are rejected',async()=>{
 await assert.rejects(scan([f([sample,{...sample,title:'replacement'}])],id),/不同/);
 await assert.rejects(scan([f('[{},')],id),/不完整/);
 await assert.rejects(scan([f('['+fixture+fixture+']')],id));
});
test('deflate and CRC check',async()=>{
 assert.equal((await scan([zip(fixture)],id)).selected.id,id);
 await assert.rejects(scan([zip(fixture,true)],id),/CRC/);
});
test('scanning and merging recover a missing turn without collapsing repeated prompts',()=>{
 const src=readFileSync('extension/scan.js','utf8');
 const code=src.slice(src.indexOf('  const soft='),src.indexOf('  function describe('));
 const ctx={};vm.runInNewContext(code,ctx);
 const rows=['user','assistant','user','assistant'].map((role,i)=>({role,text:i%2?'reply':'repeat',uid:'n'+i,num:i+1,flags:[],ratio:i/4}));
 const report=ctx.reconcile({rows:rows.filter((_,i)=>i!==2),notes:[]},{rows,notes:[]});
 assert.equal(report.rows.length,4);assert.equal(report.stat.second,1);
 assert.equal(report.rows.filter(r=>r.text==='repeat').length,2);
});
test('scan uses a temporary active tab and no broad host permissions',()=>{
 const manifest=JSON.parse(readFileSync('extension/manifest.json','utf8'));
 assert.deepEqual(manifest.permissions,['activeTab','scripting','storage']);assert(!manifest.host_permissions);
 let handler,command,executed=[];
 const chrome={commands:{onCommand:{addListener:f=>{command=f}}},action:{onClicked:{addListener:f=>{handler=f}},setBadgeText:async()=>{},setTitle:async()=>{}},
 scripting:{executeScript:async opt=>{executed.push(opt);return [{result:'https://chatgpt.com/c/demo',documentId:'test-document'}]}}};
 vm.runInNewContext(readFileSync('extension/action.js','utf8'),{chrome,URL});
 return (async()=>{
  await handler({id:1,url:'https://example.com/c/demo'});assert.equal(executed.length,0);
  await handler({id:1,url:'https://chatgpt.com/c/demo'});assert.equal(executed.length,2);
  assert.equal(executed.at(-1).target.documentIds[0],'test-document');
  assert.deepEqual(Array.from(executed.at(-1).files),['page.js','audit.js','scan.js']);
  await command('audit',{id:1,url:'https://chatgpt.com/c/demo'});
  assert.deepEqual(Array.from(executed.at(-1).files),['page.js','audit.js','start-audit.js','scan.js']);
  assert.equal(executed.at(-1).target.documentIds[0],'test-document');
 })();
});

import {recover} from '../extension/recovery.js';
import {readExport,verifyExport} from '../frontend/logic.js';
test('offline recovery selects exact current branch, excludes hidden messages and rejects self-comparison',()=>{
 const {md,report,rows}=recover(sample,id);
 assert.equal(report.total,2);
 assert.equal(readExport(md,id).rows.length,2);
 assert.equal(rows[1].text,sample.mapping.answer.message.content.parts[0]);
 assert(!md.includes('拍一张照片'));
 assert.throws(()=>verifyExport(md,{rows,id}),/独立/);
 assert.throws(()=>recover(sample,'different'),/不同/);
 const changed=structuredClone(sample);
 changed.mapping.question.message.metadata={is_visually_hidden_from_conversation:true};
 assert.equal(recover(changed,id).rows.length,1);
 changed.mapping.root.parent='answer';
 assert.throws(()=>recover(changed,id),/循环/);
 changed.mapping.root.parent='absent';
 assert.throws(()=>recover(changed,id),/缺失/);
});
test('missing volumes, unfinished answers and non-text parts are reported',()=>{
 const changed=structuredClone(sample);
 changed.mapping.answer.message.status='in_progress';
 changed.mapping.answer.message.content.parts.push({content_type:'image_asset_pointer'});
 const {report}=recover(changed,id,true);
 assert.equal(report.state,'review');
 assert.equal(report.warnings.length,3);
 assert(!JSON.stringify(report).includes('薄荷'));
});
