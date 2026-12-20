import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';

const program=process.argv[2]||'target/release/threadpick'+(process.platform==='win32'?'.exe':'');
const child=spawn(program,['--no-open'],{stdio:['ignore','pipe','inherit']});
const deadline=setTimeout(()=>{child.kill();process.exit(2)},30000);
try {
 const [chunk]=await Promise.race([once(child.stdout,'data'),once(child,'error').then(([e])=>{throw e})]);
 const root=chunk.toString().match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0];
 assert(root,'startup URL not available');
 const api=(path,options)=>fetch(root+path,options);
 for(const name of ['','app.js','styles.css','logic.js','logo.svg','archive-worker.js','bookmark.js','sample.json']){
  const r=await api(name);assert.equal(r.status,200);assert((await r.text()).length>50);
 }
 assert.equal((await api('api/v1/status',{headers:{Origin:'https://example.org'}})).status,403);
 assert.equal((await api('.env')).status,404);
 const {nonce}=await (await api('api/v1/status')).json();
 const headers={'X-ThreadPick':nonce,'Content-Type':'application/json'};
 const base='api/v1/conversations/demo-thread-01/';
 const body=readFileSync('frontend/sample.json','utf8');
 const send=(path,more={})=>api(path,{method:'POST',headers,body,...more});
 assert.equal((await send(base+'preview',{headers:{}})).status,403);
 assert.equal((await send('api/v1/conversations/wrong/preview')).status,422);
 assert.equal((await send(base+'preview',{body:'invalid'})).status,422);
 const p=await (await send(base+'preview')).json();
 assert.equal(p.users,1);assert.equal(p.assistants,1);assert.equal(p.other,1);
 const ref=await (await send(base+'reference')).json();
 assert.deepEqual(ref.rows.map(r=>r.mid),['question','answer']);
 assert.equal(ref.issues,0);
 const md=await (await send(base+'markdown')).text();
 assert(md.includes('上接 M1')&&md.includes('10 cm'));
 const current=await (await send(base+'markdown',{headers:{...headers,'X-Include-Branches':'0'}})).text();
 assert(!current.includes('上接 M1'));
 const done=once(child,'exit');
 assert.equal((await api('api/v1/stop',{method:'POST',headers})).status,200);
 assert.equal((await done)[0],0);
 console.log('PASS local service: assets, isolation, ID, tree, Markdown, stop');
} finally {clearTimeout(deadline);if(child.exitCode==null)child.kill()}
