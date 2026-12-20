export function targetOf(value) {
  const s=value.trim();
  if (!s) return null;
  if (/^[a-zA-Z0-9_-]{1,150}$/.test(s)) return {id:s,url:'https://chatgpt.com/c/'+s,share:false};
  try {
    const u=new URL(s),m=u.pathname.match(/\/(c|share|conversation|chat|thread)\/([a-zA-Z0-9_-]{1,150})\/?$/);
    if(!m||u.username||u.password||!/^https:\/\/(?:(?:www\.)?chatgpt\.com|chat\.openai\.com)$/.test(u.origin))return null;
    return {id:m[2],url:u.origin+u.pathname,share:m[1]==='share'};
  }catch{return null}
}
export function basename(title,id) {
  let name=Array.from(title.replace(/[\\/:*?"<>|\u0000-\u001f]/g,'_').trim()).slice(0,80).join('').replace(/[. ]+$/,'');
  return (name||'ChatGPT')+'_'+id.slice(0,8);
}

// The last line is an offset table, never a copy of the bodies. Parse the saved bytes again.
export function readExport(input,id) {
  const md=input.replace(/\r\n?/g,'\n').replace(/\n$/,'');
  const end=md.lastIndexOf('\n')+1;
  const footer=md.slice(end);
  const invalid=()=>{throw Error('缺少有效的 v0.2 网页索引，文件可能已截断或改动。请用原始网页导出文件。')};
  if(!footer.startsWith('<!-- ThreadPick ')||!footer.endsWith(' -->'))invalid();
  let data;
  try{data=JSON.parse(footer.slice('<!-- ThreadPick '.length,-4))}catch{invalid()}
  if(data?.v!==2||data.size!==end||typeof data.partial!=='boolean'||
     !Number.isSafeInteger(data.issues)||data.issues<0||!Array.isArray(data.rows)||
     !data.rows.length||data.rows.length>100000)invalid();
  if(data.id!==id)throw Error('网页文件与备份的会话 ID 不同，已停止核对。');
  let previous=0;
  const rows=data.rows.map((entry,i)=>{
    if(!Array.isArray(entry)||entry.length!==4)invalid();
    const [pos,len,role,mid]=entry;
    if(!Number.isSafeInteger(pos)||pos<=previous||!Number.isSafeInteger(len)||len<1||
       pos+len>=end||md[pos+len]!=='\n'||!['user','assistant',''].includes(role)||
       typeof mid!=='string'||!/^[a-zA-Z0-9_-]{0,150}$/.test(mid))invalid();
    const title='## '+String(i+1).padStart(3,'0')+' · '+(role==='user'?'用户':role==='assistant'?'助手':'待核对');
    if(!md.slice(previous,pos).includes('\n'+title))invalid();
    previous=pos+len;
    return {mid,role,text:md.slice(pos,previous)};
  });
  return {rows,partial:data.partial,issues:data.issues};
}

const normalize=text=>text.replace(/\r\n?/g,'\n').trim();
// All positions in the report are one-based. Never include IDs, filenames or message text.
export function verifyExport(input,reference){
  const page=readExport(input,reference.id),expected=reference.rows;
  const ids=new Map(),anonymous=new Map();
  const key=r=>r.role+'\n'+normalize(r.text);
  const report={backup:expected.length,web:page.rows.length,partial:page.partial,
    backupWarnings:reference.issues,webWarnings:page.issues,matchedIds:0,
    missing:[],extra:[],different:[],reordered:[],weak:[],duplicate:[]};
  for(const [i,r] of page.rows.entries()){
    if(r.mid){
      if(ids.has(r.mid))report.duplicate.push(i+1);
      else ids.set(r.mid,i);
    }else{
      const k=key(r);
      if(!anonymous.has(k))anonymous.set(k,{items:[],next:0});
      anonymous.get(k).items.push(i);
    }
  }
  const used=new Set();
  let last=-1;
  for(const [i,r] of expected.entries()){
    let j=ids.get(r.mid);
    if(j==null||used.has(j)){
      const queue=anonymous.get(key(r));
      if(!queue||queue.next===queue.items.length){report.missing.push(i+1);continue}
      j=queue.items[queue.next++];report.weak.push(i+1);
    }else report.matchedIds++;
    const item=page.rows[j];
    used.add(j);
    if(j<last)report.reordered.push(i+1);
    last=Math.max(last,j);
    if(item.role!==r.role||normalize(item.text)!==normalize(r.text))report.different.push(i+1);
  }
  for(let j=0;j<page.rows.length;j++)if(!used.has(j))report.extra.push(j+1);
  report.consistent=!report.partial&&!report.backupWarnings&&!report.webWarnings&&
    ['missing','extra','different','reordered','weak','duplicate'].every(k=>!report[k].length);
  return report;
}
