import {readExport} from '../extension/reader.js';
export {readExport};
export function targetOf(value) {
  const s=value.trim();
  if (!s) return null;
  if (/^[a-zA-Z0-9_-]{1,150}$/.test(s)) return {id:s,url:'https://chatgpt.com/c/'+s,share:false};
  try {
    const u=new URL(s),m=u.pathname.match(/\/(c|share|conversation|chat|thread)\/([a-zA-Z0-9_-]{1,150})\/?$/);
    if(!m||u.port||u.username||u.password||!/^https:\/\/(?:(?:www\.)?chatgpt\.com|chat\.openai\.com)$/.test(u.origin))return null;
    return {id:m[2],url:u.origin+u.pathname,share:m[1]==='share'};
  }catch{return null}
}
export function basename(title,id) {
  let name=Array.from(title.replace(/[\\/:*?"<>|\u0000-\u001f]/g,'_').trim()).slice(0,80).join('').replace(/[. ]+$/,'');
  return (name||'ChatGPT')+'_'+id.slice(0,8);
}

const normalize=text=>text.replace(/\r\n?/g,'\n').trim();
// All positions in the report are one-based. Never include IDs, filenames or message text.
export function verifyExport(input,reference){
  const page=readExport(input,reference.id),expected=reference.rows;
  if(page.source==='backup')throw Error('该文件来自备份恢复，请使用独立的网页导出做比对。');
  const ids=new Map(),anonymous=new Map();
  const key=r=>r.role+'\n'+normalize(r.text);
  const report={consistent:false,backup:expected.length,web:page.rows.length,partial:page.partial,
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
