'use strict';
// 本地 Worker 分段读取 ZIP。除精确选中的会话外，主页面仅接收标题等索引信息。
const decoder=new TextDecoder(),MiB=1024*1024;
function fail(message){throw Error(message)}
function insist(ok,message){if(!ok)fail(message)}
const crcT=Uint32Array.from({length:256},(_,i)=>{for(let j=0;j<8;j++)i=(i&1)?0xedb88320^(i>>>1):i>>>1;return i>>>0});
function crcUpdate(c,b){for(let i=0;i<b.length;i++)c=crcT[(c^b[i])&255]^(c>>>8);return c}
const u16=(d,i)=>d.getUint16(i,true),u32=(d,i)=>d.getUint32(i,true);
function u64(d,i){let n=Number(d.getBigUint64(i,true));insist(Number.isSafeInteger(n),'ZIP 偏移超出浏览器支持范围。请先解压。');return n}
async function view(f,i,n){insist(i>=0&&n>=0&&i+n<=f.size,'ZIP 结构不完整，请核对下载是否完成。');return new DataView(await f.slice(i,i+n).arrayBuffer())}
const zipHelp="请先完整解压 ZIP，再选择解压后的文件夹。";
async function zipList(f){
  let p=Math.max(f.size-65557,0),tail=await view(f,p,f.size-p),k=tail.byteLength-22;
  for(;k>=0;k--)if(u32(tail,k)===0x06054b50&&k+22+u16(tail,k+20)===tail.byteLength)break;
  insist(k>=0,'没有找到 ZIP 目录。'+zipHelp);
  insist(!u16(tail,k+4)&&!u16(tail,k+6),'不支持跨磁盘 ZIP。'+zipHelp);
  let count=u16(tail,k+10),len=u32(tail,k+12),start=u32(tail,k+16);
  if(count===65535||len===4294967295||start===4294967295){
    let loc=await view(f,p+k-20,20);insist(u32(loc,0)===0x07064b50,'缺少 ZIP64 定位信息。'+zipHelp);
    const end=await view(f,u64(loc,8),56);insist(u32(end,0)===0x06064b50,'ZIP64 目录无效。'+zipHelp);
    count=u64(end,32);len=u64(end,40);start=u64(end,48)
  }
  insist(len<=128*MiB&&count<=500000,'压缩包目录过大。'+zipHelp);
  let cd=await view(f,start,len),a=[],j=0;
  for(let i=0;i<count;i++){
    insist(j+46<=len&&u32(cd,j)===0x02014b50,'无法识别 ZIP 目录项。'+zipHelp);
    let flags=u16(cd,j+8),method=u16(cd,j+10),sum=u32(cd,j+16),packed=u32(cd,j+20),size=u32(cd,j+24),nl=u16(cd,j+28),ext=u16(cd,j+30),cl=u16(cd,j+32),offset=u32(cd,j+42);
    const name=decoder.decode(new Uint8Array(cd.buffer,j+46,nl)).replace(/\\/g,'/');
    const end=j+46+nl+ext;
    for(let q=j+46+nl;q+4<=end;){
      let tag=u16(cd,q),sz=u16(cd,q+2),r=q+4;
      if(tag===1){
        if(size===4294967295){size=u64(cd,r);r+=8}
        if(packed===4294967295){packed=u64(cd,r);r+=8}
        if(offset===4294967295)offset=u64(cd,r);
      }q+=4+sz
    }
    j=end+cl;
    if(name.endsWith('/')||name.startsWith('__MACOSX/'))continue;
    a.push({name,size,sum,async open(){
      insist(!(flags&1),'不支持加密 ZIP。'+zipHelp);
      const h=await view(f,offset,30);
      insist(u32(h,0)===0x04034b50&&method===u16(h,8),'ZIP 文件头无效。'+zipHelp);
      const off=offset+30+u16(h,26)+u16(h,28);
      insist(off+packed<=start,'ZIP 数据长度不符。'+zipHelp);
      let s=f.slice(off,off+packed).stream();
      if(method===0)return s;
      insist(method===8&&typeof DecompressionStream!=='undefined','当前浏览器或压缩方式不支持直接解压。'+zipHelp);
      return s.pipeThrough(new DecompressionStream('deflate-raw'))
    }});
  }
  return a
}
async function* readChunks(e){
  const reader=(await e.open()).getReader();
  let c=-1,n=0;
  try{
    while(true){
      const x=await reader.read();if(x.done)break;
      n+=x.value.length;
      insist(n<=e.size,'文件大小与目录记录不一致。'+zipHelp);
      if(e.sum!==undefined)c=crcUpdate(c,x.value);
      yield x.value
    }
    insist(n===e.size&&(e.sum===undefined||((~c)>>>0)===e.sum),'文件长度或 CRC 校验失败。请重新下载或解压备份。');
  }finally{try{await reader.cancel()}catch{}reader.releaseLock()}
}
const basename=n=>n.split('/').pop();
function jsonCandidate(n){
  return /^(?:(?:chatgpt[-_ ]?)?(?:conversations?|chats?)(?:[._ -]\d+|[._ -]of[._ -]\d+|\d+|[ (]\d+\))*|[0-9]+)\.jsonl?$/i.test(basename(n))||/^[a-f0-9-]{32,36}\.json$/i.test(basename(n))||/\/(?:conversations?|chats?)\/[^/]+\.jsonl?$/i.test('/'+n)
}
async function listFiles(files){
  let json=[],entries=[];
  for(const f of files){
    const path=f.webkitRelativePath||f.name;
    if(!f.webkitRelativePath&&/\.zip$/i.test(path)){
      for(const item of await zipList(f))entries.push(item)
    }else entries.push({name:path,size:f.size,explicit:!f.webkitRelativePath,open:async()=>f.stream()});
  }
  for(let e of entries){
    if(/\.jsonl?$/i.test(e.name)&&(jsonCandidate(e.name)||e.explicit))json.push(e);

  }
  insist(json.length,'没有找到对话 JSON。请解压后手动选择 conversations.json 或所有编号的对话 JSON。');
  const total=json.reduce((n,x)=>n+x.size,0);
  insist(total<=12*1024*MiB,'对话 JSON 合计超过 12 GiB，请只选择所需的分卷。');
  return {json,total,entries}
}

function gaps(entries){
  const sequence=entries.map(e=>basename(e.name).match(/^(?:conversations?|chats?)[._ -]?(\d+)(?:[._ -]of[._ -](\d+))?\.jsonl?$/i)).filter(Boolean);
  const numbers=[...new Set(sequence.map(m=>Number(m[1])))].sort((a,b)=>a-b);
  return numbers.length>0 && (numbers[0]>1 || numbers.some((n,i)=>i>0&&n!==numbers[i-1]+1)
    || sequence.some(m=>m[2]&&Number(m[2])>numbers.length));
}
// Split a JSON array at object boundaries without keeping the whole file in memory.
// Object strings may contain nested arrays, escaped quotation marks and braces.
async function scanEntry(e,record,progress){
  const utf=new TextDecoder('utf-8',{fatal:true}),lines=/\.jsonl$/i.test(e.name);
  let depth=0,quote=false,escape=false,parts=[],size=0,state='start',array=false;
  function append(s){
    if((size+=s.length)>96*MiB)fail('有一个会话或顶层对象过大，请选用分卷 JSON。');
    parts.push(s);
  }
  function consume(s){
    let start=depth>0?0:-1;
    for(let i=0;i<s.length;i++){
      const c=s[i];
      if(quote){
        if(escape)escape=false;
        else if(c==='\\')escape=true;
        else if(c==='"')quote=false;
        continue;
      }
      if(!depth){
        if(c===' '||c==='\n'||c==='\t'||c==='\r')continue;
        if(c==='[' && state==='start'){state='first';array=true;continue}
        if(c===']' && array && ['first','after'].includes(state)){state='end';continue}
        if(c===',' && array && state==='after'){state='next';continue}
        if(c==='{' && (['start','first','next'].includes(state)||(!array&&lines&&state==='after'))){
          start=i;depth=1;continue;
        }
        fail('无法识别 JSON 数组或对象的边界。请检查文件完整性。');
      }
      if(c==='"')quote=true;
      else if(c==='{')depth++;
      else if(c==='}' && --depth===0){
        append(s.slice(start,i+1));start=-1;const raw=parts.join('');parts=[];size=0;
        let obj;
        try{obj=JSON.parse(raw)}catch{fail('某条 JSON 会话解析失败，请检查原备份。')}
        if(Array.isArray(obj.conversations)){
          for(const v of obj.conversations)record(v,JSON.stringify(v));
        }else if(obj.conversations && typeof obj.conversations==='object'){
          for(const v of Object.values(obj.conversations))record(v,JSON.stringify(v));
        }else record(obj,raw);
        state='after';
      }
    }
    if(start>=0)append(s.slice(start));
  }
  for await(const b of readChunks(e)){consume(utf.decode(b,{stream:true}));progress(b.length)}
  consume(utf.decode());
  insist(!quote&&!depth&&state===(array?'end':'after'),'JSON 不完整，可能缺少结尾。');
}
async function load(files,target,progress){
  const {json,total}=await listFiles(files),records=new Map();
  let bytes=0,selected=null;
  for(const e of json)await scanEntry(e,(v,raw)=>{
    const id=v?.conversation_id||v?.id;
    if(typeof id!=='string'||!/^[a-zA-Z0-9_-]{1,150}$/.test(id)||(!v.mapping && !v.current_node))return;
    if(target && target!==id)return;
    const title=typeof v.title==='string'?v.title.slice(0,350):'未命名会话';
    const info={id,title,updated:Number(v.update_time)||0};
    if(target){
      insist(!selected || selected.raw===raw,'找到多个内容不同的同 ID 备份，请仅选择同一批导出。');
      selected={...info,raw};
    }
    records.set(id,info);
  },n=>{bytes+=n;progress(Math.min(1,bytes/Math.max(1,total)))});
  if(target)insist(selected,'没有找到该会话 ID。请核对账号、备份日期及所选分卷。');
  insist(records.size>0,'未识别到可导出的会话。请使用含 mapping 的 ChatGPT 备份。');
  return {selected,list:target?[]:[...records.values()].sort((a,b)=>b.updated-a.updated),gap:gaps(json)};
}
self.onmessage=async({data:{files,id}})=>{
  let last=0;
  try{
    const result=await load(files,id,p=>{
      if(performance.now()-last>100||p===1){last=performance.now();self.postMessage({progress:p})}
    });
    self.postMessage({result});
  }catch(e){
    self.postMessage({error:e instanceof TypeError?'无法读取压缩包或编码。请先解压并选择 JSON。':e.message});
  }
};

// The branch worker reads only the indexed transcript and companion report.
// Ignore embedded HTML, paths from the archive and unrelated members.
self.readThreadPickFile = async function (file, remaining) {
  const read = async (entry,limit) => {
    insist(entry.size<=limit,'所选分支文件过大，请分批核对。');
    const decoder=new TextDecoder('utf-8',{fatal:true});
    let text='';
    for await(const bytes of readChunks(entry))text+=decoder.decode(bytes,{stream:true});
    return text+decoder.decode();
  };
  if(/\.(?:md|markdown)$/i.test(file.name)){
    return {md:await read({size:file.size,open:()=>file.stream()},remaining),size:file.size};
  }
  insist(/\.zip$/i.test(file.name),'请选择拾谈验收 ZIP 或原始 Markdown。');
  const entries=await zipList(file);
  const one=name=>{
    const matches=entries.filter(e=>e.name===name);
    insist(matches.length===1,'验收 ZIP 需要唯一的 '+name+'。');
    return matches[0];
  };
  const entry=one('ThreadPick.md');
  const md=await read(entry,remaining);
  const raw=await read(one('ThreadPick-audit.json'),8*MiB);
  const report=JSON.parse(raw);
  const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(md));
  const hex=Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,'0')).join('');
  insist(['ThreadPickAuditReport/1','ThreadPickBackupReport/1'].includes(report?.format)
    && report.markdownSha256===hex,'验收报告与 Markdown 不配套，已停止。');
  return {md,raw,size:entry.size+raw.length,report};
};

// Scan all selected IDs once. File content is read only after exact matching.
self.threadPickSources = async function(files,ids) {
  const {json,entries}=await listFiles(files);
  const records=new Map();
  for(const entry of json)await scanEntry(entry,(doc,raw)=>{
    const id=doc?.conversation_id||doc?.id;
    if(!ids.includes(id)||!doc.mapping)return;
    insist(!records.has(id)||records.get(id)===raw,'同一会话存在不同备份，请选择同一批次。');
    records.set(id,raw);
  },()=>{});
  return {records,gap:gaps(json),entries:entries.filter(e=>!json.includes(e)),readChunks};
};
