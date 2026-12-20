import {targetOf,basename,verifyExport} from './logic.js';

const $=id=>document.getElementById(id);
let server, files=[], selected, worker, index=[], page=40, revision=0, busy=false;
const target=()=>targetOf($('target').value);

function info(message='',error=false) {
  $('message').textContent=message;
  $('message').hidden=!message;
  $('message').classList.toggle('error',error);
}
function lock(value) {
  busy=value;
  for(const id of ['files','target','scan','demo','save','branches','liveTab','fileTab','clear','raw','exit','search','more','verify','report'])$(id).disabled=value;
  $('cancel').hidden=!value;
  $('progress').hidden=!value||!worker;
}
function resetResult() {
  selected=null;
  $('result').hidden=true;
  $('empty').hidden=false;
  $('previewTitle').textContent='导出范围';
  $('tag').textContent=$('live').hidden?'备份':'网页';
  info();
}
function chooseMode(backup) {
  if(busy)return;
  $('live').hidden=backup;$('backup').hidden=!backup;
  $('fileTab').setAttribute('aria-pressed',String(backup));
  $('liveTab').setAttribute('aria-pressed',String(!backup));
  $('hintTitle').textContent=backup?'按 ID 精确匹配':'当前显示的对话分支';
  $('hint').textContent=backup?'标题相同的会话仍会分别列出。选择后可先核对首尾消息，决定是否把编辑或重新生成的分支放入附录。':'普通扫描与反向慢扫会对齐消息顺序，发现差异时回到对应位置补扫。不能确认的版本会保留在文末。';
  $('limit').textContent=backup?'结果以所选备份为限。单会话转换上限 24 MiB。':'未加载的内容和旧分支可能缺失。文件名带有“待核对”时，请检查文首提示。';
  resetResult();
}
function setTarget() {
  resetResult();
  const t=target();
  if(t)$('open').href=t.url;else $('open').removeAttribute('href');
  $('open').setAttribute('aria-disabled',String(!t));
  if(!t && $('target').value.trim())info('请粘贴完整的 ChatGPT 会话链接，或只填写 ID。',true);
}
function chooseFiles(list) {
  if(busy||!list.length)return;
  files=Array.from(list);
  index=[];$('browse').hidden=true;
  $('filename').textContent=files.length===1?files[0].name:'已选择 '+files.length+' 个文件';
  resetResult();
}
function renderList() {
  const key=$('search').value.toLowerCase().trim();
  const hits=index.filter(c=>[c.title,c.id].some(s=>s.toLowerCase().includes(key)));
  $('found').textContent='已找到 '+hits.length+' 条，选择一条会话';
  const fragment=document.createDocumentFragment();
  for(const item of hits.slice(0,page)) {
    const b=document.createElement('button'),small=document.createElement('span');
    b.textContent=item.title||'未命名会话';small.textContent=item.id;b.appendChild(small);
    b.onclick=()=>{if(!busy){$('target').value=item.id;setTarget();scan()}};
    fragment.appendChild(b);
  }
  $('list').replaceChildren(fragment);$('more').hidden=page>=hits.length;
}
function stopReading(){
  revision++;worker?.terminate();worker=null;lock(false);resetResult();info('已取消，未保存文件。');
}
async function api(cmd,record,branches=true) {
  if(!server)throw Error('本机服务尚未连接，请重新打开应用。');
  const blob=new Blob([record.raw],{type:'application/json'});
  if(blob.size>server.maxBytes)throw Error('会话超过 24 MiB，可单独保存 JSON。');
  const r=await fetch('/api/v1/conversations/'+encodeURIComponent(record.id)+'/'+cmd,{
    method:'POST',headers:{'X-ThreadPick':server.nonce,'X-Include-Branches':branches?'1':'0','X-Archive-Gap':record.gap?'1':'0'},
    body:blob
  });
  if(!r.ok)throw Error((await r.json()).error||'本机转换失败');
  return cmd==='markdown'?r.blob():r.json();
}
function show(record,meta) {
  selected={...record,meta};
  $('verifyPanel').hidden=!meta;$('report').hidden=true;$('report').onclick=null;
  $('comparison').textContent='选择 v0.2 网页导出的原始 .md，与当前备份主线逐条比对。';
  $('empty').hidden=true;$('result').hidden=false;
  $('previewTitle').textContent='核对会话';
  $('name').textContent=record.title||'未命名会话';
  $('identity').textContent=record.id;
  $('save').hidden=!meta;$('branches').parentElement.hidden=!meta||!meta.other;
  $('tag').textContent=meta&&!meta.warnings.length?'已匹配 ID':'待核对';
  $('userCount').textContent=meta?.users??'—';$('answerCount').textContent=meta?.assistants??'—';
  $('branchCount').textContent=meta?.other??'—';
  $('first').textContent=meta?.first||'—';$('last').textContent=meta?.last||'—';
  $('warnings').textContent=meta?.warnings.join('\n')||'';
}
function scan() {
  if(busy)return;
  if(!files.length)return info('请先选择 ZIP 或会话 JSON。',true);
  const t=target();
  if(!t && $('target').value.trim())return info('当前链接无效，请修正或清空后按标题查找。',true);
  if(t?.share)return info('分享链接 ID 可能与备份会话不同。请粘贴原会话链接，或清空后按标题搜索。',true);
  const rev=++revision;
  resetResult();
  worker=new Worker('/archive-worker.js');
  lock(true);$('progress').value=0;info('正在读取本地备份…');
  const finish=()=>{worker?.terminate();worker=null;lock(false)};
  worker.onerror=()=>{if(rev===revision){finish();info('本地读取失败。请检查文件或改选解压后的 JSON。',true)}};
  worker.onmessage=async({data})=>{
    if(rev!==revision)return;
    if(data.progress!=null){$('progress').value=data.progress;return}
    if(data.error){finish();info(data.error,true);return}
    const result=data.result;
    if(!result.selected) {
      index=result.list;$('browse').hidden=false;$('search').value='';page=40;
      renderList();finish();info(result.gap?'分卷可能不连续，请检查所选文件。':'',result.gap);return;
    }
    const record={...result.selected,gap:result.gap};
    try {
      info('正在核对当前分支…');const meta=await api('preview',record);
      if(rev!==revision)return;
      show(record,meta);info('已匹配会话。请核对右侧的首尾消息。');
    } catch(e){if(rev===revision){show(record,null);info(e.message,true)}}
    finally{if(rev===revision)finish()}
  };
  worker.postMessage({files,id:t?.id||''});
}
function save(blob,name){
  const url=URL.createObjectURL(blob),a=document.createElement('a');
  a.href=url;a.download=name;document.body.appendChild(a);a.click();a.remove();
  setTimeout(()=>URL.revokeObjectURL(url),60000);
}
$('liveTab').onclick=()=>chooseMode(false);$('fileTab').onclick=()=>chooseMode(true);
$('target').oninput=setTarget;
$('clear').onclick=()=>{$('target').value='';setTarget();$('target').focus()};
$('open').onclick=e=>{if(!target()){e.preventDefault();info('请输入要打开的会话链接或 ID。',true)}};
$('bookmark').onclick=e=>{e.preventDefault();info('将这枚书签拖到浏览器书签栏。在目标会话页点击书签即可导出。')};
$('files').onchange=e=>{chooseFiles(e.target.files);e.target.value=''};
$('drop').onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();$('files').click()}};
for(const name of ['dragover','drop'])window.addEventListener(name,e=>e.preventDefault());
$('drop').ondragover=e=>{e.preventDefault();$('drop').classList.add('highlight')};
$('drop').ondragleave=()=>$('drop').classList.remove('highlight');
$('drop').ondrop=e=>{e.preventDefault();$('drop').classList.remove('highlight');chooseFiles(e.dataTransfer.files)};
$('scan').onclick=scan;$('cancel').onclick=stopReading;
$('search').oninput=()=>{page=40;renderList()};$('more').onclick=()=>{page+=40;renderList()};
$('save').onclick=async()=>{
  if(!selected?.meta||busy)return;
  const rev=++revision, record=selected;
  lock(true);$('cancel').hidden=true;
  try {
    const blob=await api('markdown',record,$('branches').checked);
    if(rev===revision)save(blob,basename(record.title,record.id)+(record.meta.warnings.length?'_待核对':'')+'.md');
  }catch(e){info(e.message,true)}finally{if(rev===revision)lock(false)}
};
function displayComparison(r){
  const lines=[
    r.consistent?'与这份备份的当前分支一致。':'仍需核对。网页渲染、版本或分支差异也可能造成不匹配。',
    '备份 '+r.backup+' 条，网页 '+r.web+' 条，匹配消息 ID '+r.matchedIds+' 条。'
  ];
  if(r.partial)lines.push('这是中断时保存的部分稿。');
  if(r.webWarnings||r.backupWarnings)lines.push('网页警告 '+r.webWarnings+' 项，备份警告 '+r.backupWarnings+' 项。');
  for(const [key,label] of Object.entries({missing:'未匹配',different:'作者或正文不同',reordered:'顺序有变',weak:'仅按正文匹配',extra:'网页多出',duplicate:'重复标识'})){
    const arr=r[key];
    if(arr.length)lines.push(label+' '+arr.length+' 条（'+(['extra','duplicate'].includes(key)?'网页':'备份')+'序号 '+arr.slice(0,12).join('、')+(arr.length>12?'…':'')+'）。');
  }
  $('comparison').textContent=lines.join('\n');
  $('report').hidden=false;
  $('report').onclick=()=>save(new Blob([JSON.stringify(r,null,2)],{type:'application/json'}),'ThreadPick-report.json');
}
$('verify').onclick=()=>$('markdown').click();
$('markdown').onchange=async e=>{
  const file=e.target.files[0];e.target.value='';
  if(!file||busy||!selected?.meta)return;
  const rev=revision,record=selected;
  lock(true);$('cancel').hidden=true;$('report').hidden=true;
  $('comparison').textContent='正在对照备份主线…';
  try{
    if(file.size>64*1024*1024)throw Error('网页文件超过 64 MiB。');
    const [text,reference]=await Promise.all([file.text(),api('reference',record)]);
    if(rev===revision&&record===selected)displayComparison(verifyExport(text,reference));
  }catch(err){if(rev===revision)$('comparison').textContent=err.message}
  finally{if(rev===revision)lock(false)}
};
$('raw').onclick=()=>{if(selected)save(new Blob([selected.raw],{type:'application/json'}),basename(selected.title,selected.id)+'.json')};
$('demo').onclick=async()=>{
  try {
    const file=new File([await (await fetch('/sample.json')).blob()],'sample.json');
    if(busy)return;
    chooseMode(true);$('target').value='demo-thread-01';setTarget();chooseFiles([file]);scan();
  }catch{info('无法载入示例，请检查本机服务。',true)}
};
$('exit').onclick=async()=>{
  if(!server)return;
  try {
    const r=await fetch('/api/v1/stop',{method:'POST',headers:{'X-ThreadPick':server.nonce}});
    if(!r.ok)throw Error();
    document.body.replaceChildren();
    const node=document.createElement('main');node.textContent='拾谈已退出，可以关闭本页。';document.body.appendChild(node);
  }catch{info('未确认服务已退出，请检查终端。',true)}
};
async function boot(){
  setTarget();
  try{
    server=await (await fetch('/api/v1/status')).json();
    $('service').textContent='本机已连接';
    const r=await fetch('/bookmark.js');
    if(!r.ok)throw Error();
    $('bookmark').href='javascript:'+encodeURIComponent(await r.text());
  }catch{
    $('service').textContent='连接异常';$('service').classList.add('off');info('请从本机 ThreadPick 程序打开此页。',true);
  }
}
boot();
