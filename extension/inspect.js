import { readExport } from './reader.js';
import { mountWorkbench } from './workbench.js';
mountWorkbench();
const viewPage = document.querySelector('#view-page');
const relay = document.querySelector('#relay');
const editor = document.querySelector('#draft');
const notice = document.querySelector('#notice');
const copy = document.querySelector('#copy');
const save = document.querySelector('#save');
let worker;
editor.oninput = () => {
  notice.textContent = '';
  copy.disabled = save.disabled = !editor.value.trim();
};
copy.onclick = async () => {
  const token = revision;
  try {
    await navigator.clipboard.writeText(editor.value);
    if (token === revision) notice.textContent = '已复制，粘贴到新聊天即可继续。';
  } catch {
    if (token !== revision) return;
    editor.select();
    notice.textContent = '请按 Ctrl+C 或 ⌘C 复制。';
  }
};
function generate(file, token) {
  result.textContent = '正在整理会话…';
  worker = new Worker(new URL('./handoff-worker.js', import.meta.url), { type: 'module' });
  worker.onerror = () => {
    if (token !== revision) return;
    result.textContent = '提取中断，请重新选择文件。';
    worker.terminate();
  };
  worker.onmessage = ({ data }) => {
    if (token !== revision) return;
    worker.terminate();
    const { summary, result: draft, error } = data;
    result.textContent = '';
    if (summary) {
      const { partial, total, users, assistants, issues } = summary;
      result.textContent =
        (partial ? '未完成的部分稿' : '已读取网页索引') +
        ' · ' +
        total +
        ' 个区块\n用户 ' +
        users +
        '　助手 ' +
        assistants +
        '　待分类 ' +
        (total - users - assistants) +
        '　警告 ' +
        issues +
        ' 项';
    }
    if (error) {
      result.textContent += '\n' + error;
      return;
    }
    relay.hidden = false;
    editor.value = draft.markdown;
    editor.oninput();
    notice.textContent = draft.warnings.join(' ');
    save.onclick = () => {
      const link = document.createElement('a');
      const url = URL.createObjectURL(new Blob([editor.value], { type: 'text/markdown;charset=utf-8' }));
      link.href = url;
      link.download = 'ThreadPick-' + draft.id.slice(0, 12) + '-HANDOFF.md';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    };
  };
  worker.postMessage({ file });
}

const input = document.querySelector('#input'),
  result = document.querySelector('#result');
const resume = document.querySelector('#resume');
let revision = 0;
input.onchange = async () => {
  const file = input.files[0],
    token = ++revision;
  worker?.terminate();
  relay.hidden = true;
  viewPage.hidden = true;
  viewPage.onclick = null;
  editor.value = '';
  save.onclick = null;
  notice.textContent = '';
  input.value = '';
  resume.hidden = true;
  resume.removeAttribute('href');
  result.textContent = '';
  if (!file) return;
  try {
    if (file.size > 64 * 1024 * 1024) throw Error('文件超过 64 MiB。');
    if (!/\.json$/i.test(file.name)) {
      const markdown = await file.text();
      if (token !== revision) return;
      const doc = readExport(markdown);
      const warnings =
        doc.partial || doc.issues
          ? ['来源文件有未完成内容或待核对项，原始提示与附录可在 Markdown 中查看。']
          : [];
      viewPage.hidden = false;
      viewPage.onclick = () => {
        const a = document.createElement('a');
        const html = globalThis.threadPickPage.render({
          title: file.name.replace(/\.md$/i, ''),
          rows: doc.rows,
          markdown,
          warnings,
          scope: '从已有文件转换 · 仅展示主文',
        });
        a.href = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
        a.download = 'ThreadPick-' + doc.id.slice(0, 8) + '.html';
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      };
      return generate(file, token);
    }
    const text = await file.text();
    if (token !== revision) return;

    const data = JSON.parse(text);
    const valid =
      /^https:\/\/(?:(?:www\.)?chatgpt\.com|chat\.openai\.com)\/(?:[a-zA-Z0-9_-]+\/)*(?:c|share|chat|conversation|thread)\/[a-zA-Z0-9_-]+$/;
    if (
      data?.format !== 'ThreadPick/2' ||
      typeof data.url !== 'string' ||
      !valid.test(data.url) ||
      typeof data.complete !== 'boolean' ||
      !Array.isArray(data.rows) ||
      !data.rows.length ||
      data.rows.length > 100000 ||
      !data.rows.every((v) => typeof v?.text === 'string')
    )
      throw Error('无法识别断点。');
    result.textContent =
      '普通扫描已记录 ' +
      data.rows.length +
      ' 条。打开原会话，在扩展的 ChatGPT 扫描面板中点击「导入断点」，重新选择此文件。';
    resume.href = data.url;
    resume.hidden = false;
  } catch (e) {
    result.textContent = e instanceof SyntaxError ? '无法解析断点文件。' : e.message;
  }
};

import { recover } from './recovery.js';
const target = document.querySelector('#target'),
  archive = document.querySelector('#archive');
const status = document.querySelector('#backup-status'),
  preview = document.querySelector('#preview');
const download = document.querySelector('#backup-save');
const match = location.hash.match(/^#recover=([a-zA-Z0-9_-]{1,150})$/);
if (match) {
  target.value = match[1];
  target.focus();
}
let scan,
  serial = 0;
function clearBackup() {
  serial++;
  scan?.terminate();
  download.hidden = true;
  download.onclick = null;
  status.textContent = preview.textContent = '';
}
target.oninput = () => {
  clearBackup();
  archive.value = '';
  archive.dispatchEvent(new Event('reset-hint'));
};
archive.onchange = () => {
  clearBackup();
  const files = Array.from(archive.files),
    token = serial;
  archive.value = '';
  if (!files.length) return;
  const id = target.value
    .trim()
    .match(
      /^(?:https:\/\/(?:chatgpt\.com|chat\.openai\.com)\/(?:[\w-]+\/)*c\/)?([\w-]{1,150})\/?(?:[?#].*)?$/,
    )?.[1];
  if (!id) {
    status.textContent = '请先填写原会话 ID 或链接。';
    return;
  }
  scan = new Worker('archive-worker.js');
  status.textContent = '正在本机检索指定会话…';
  scan.onerror = () => {
    if (token === serial) status.textContent = '读取失败，请尝试解压并选择 JSON。';
  };
  scan.onmessage = async ({ data }) => {
    if (token !== serial) return;
    if (data.progress !== undefined) {
      status.textContent = '正在本机读取 ' + Math.round(data.progress * 100) + '%';
      return;
    }
    scan.terminate();
    try {
      if (data.error) throw Error(data.error);
      const { md, report, rows } = recover(JSON.parse(data.result.selected.raw), id, data.result.gap);
      const api = globalThis.threadPickAudit;
      report.coverage = api.coverage(rows);
      report.warnings.push(...report.coverage.warnings);
      if (report.warnings.length) report.state = 'review';
      report.checkedMarkdownRows = api.checkOutput(md, id, rows);
      const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(md));
      if (token !== serial) return;
      report.markdownSha256 = Array.from(new Uint8Array(hash), (n) =>
        n.toString(16).padStart(2, '0'),
      ).join('');
      const html = globalThis.threadPickPage.render({
        title: data.result.selected.title,
        rows,
        markdown: md,
        warnings: report.warnings,
        scope: report.scope,
        source: 'https://chatgpt.com/c/' + id,
      });
      const zip = api.archive(md, report, html);
      status.textContent =
        '已从备份读取 ' +
        rows.length +
        ' 条，用户 ' +
        report.users +
        '，助手 ' +
        report.assistants +
        '。\n' +
        [report.scope, ...report.warnings].join('\n');
      preview.textContent =
        '首条　' + rows[0].text.slice(0, 100) + '\n末条　' + rows.at(-1).text.slice(-100);
      download.hidden = false;
      download.onclick = () => {
        const a = document.createElement('a');
        a.download =
          'ThreadPick-' +
          id.slice(0, 8) +
          '-备份恢复' +
          (report.warnings.length ? '_待核对' : '') +
          '.zip';
        a.href = URL.createObjectURL(zip);
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      };
    } catch (e) {
      if (token === serial) status.textContent = e.message;
    }
  };
  scan.postMessage({ files, id });
};

const branchFiles = document.querySelector('#branch-files');
const focusInput = document.querySelector('#focus');
const branchResult = document.querySelector('#branch-result');
const branchSave = document.querySelector('#branch-save');
let batch, timer;
function inspectBranches() {
  clearTimeout(timer);
  batch?.terminate();
  batch = null;
  branchSave.hidden = true;
  branchSave.onclick = null;
  branchResult.textContent = '';
  const files = Array.from(branchFiles.files);
  if (!files.length) return;
  branchResult.textContent = '正在本机核对 ' + files.length + ' 份文件…';
  timer = setTimeout(() => {
    const task = (batch = new Worker('branches.js', { type: 'module' }));
    task.onerror = () => {
      if (batch !== task) return;
      task.terminate();
      branchResult.textContent = '读取失败，请确认扩展版本和文件大小。';
    };
    task.onmessage = ({ data }) => {
      if (batch !== task) return;
      task.terminate();
      if (data.error) {
        branchResult.textContent = data.error;
        return;
      }
      branchResult.textContent = data.summary;
      branchSave.hidden = false;
      branchSave.onclick = () => {
        const a = document.createElement('a');
        a.download = 'ThreadPick-branches.zip';
        a.href = URL.createObjectURL(data.blob);
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      };
    };
    task.postMessage({ files, focus: focusInput.value });
  }, 350);
}
branchFiles.onchange = focusInput.oninput = inspectBranches;

const traceFile = document.querySelector('#trace-file');
const traceRounds = document.querySelector('#trace-rounds');
const traceResult = document.querySelector('#trace-result');
let verifier;
function inspectTrace() {
  verifier?.terminate();
  const file = traceFile.files[0];
  traceResult.textContent = '';
  if (!file) return;
  traceResult.textContent = '正在本机核对追溯文件…';
  const job = new Worker(new URL('./verify-trace.js', import.meta.url), { type: 'module' });
  verifier = job;
  function finish(message) {
    job.terminate();
    if (job === verifier) traceResult.textContent = message;
  }
  job.onmessage = (event) => finish(event.data);
  job.onerror = () => finish('核对过程意外中断。');
  job.postMessage({file, value: traceRounds.value});
}
traceFile.onchange = traceRounds.onchange = inspectTrace;
document.querySelector('#trace-check').onclick = inspectTrace;

const bundleField = name => document.querySelector('#bundle-'+name);
let bundleWorker, bundleBlob;
function resetBundle(){
  bundleWorker?.terminate();
  bundleWorker = bundleBlob = null;
  bundleField('save').hidden=true;
  bundleField('result').textContent='';
}
for(const field of ['source','assets','ids'])bundleField(field).oninput=resetBundle;
bundleField('start').onclick=()=>{
  resetBundle();
  const files=Array.from(bundleField('source').files),assets=Array.from(bundleField('assets').files);
  const result=bundleField('result');
  if(!files.length){result.textContent='请选择备份。';return;}
  result.textContent='正在本机读取指定会话和匹配的文件…';
  const task=new Worker(new URL('./bundle.js',import.meta.url),{type:'module'});
  bundleWorker=task;
  task.onerror=()=>{if(task===bundleWorker)result.textContent='本机处理失败，请检查备份。';task.terminate();};
  task.onmessage=({data})=>{
    task.terminate();
    if(task!==bundleWorker)return;
    result.textContent=data.error||data.summary;
    if(data.blob){bundleBlob=data.blob;bundleField('save').hidden=false;}
  };
  task.postMessage({files,assets,lines:bundleField('ids').value});
};
bundleField('save').onclick=()=>{
  if(!bundleBlob)return;
  const a=document.createElement('a');
  a.href=URL.createObjectURL(bundleBlob);
  a.download='ThreadPick-多层会话与文件_待核对.zip';
  a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href),60000);
};

import {parseRoute, sha256} from './live.js';
import {traceJobs} from './trace-store.js';
const routeInput=document.querySelector('#live-plan');
const routeState=document.querySelector('#live-state');
const savedRoute=JSON.parse(localStorage.getItem('threadpick.route')||'null');
const focus=document.querySelector('#live-focus'), pageOnly=document.querySelector('#live-page');
routeInput.value=savedRoute?.ids.join('\n')||'';
focus.value=savedRoute?.focus?.join(',')||'';
pageOnly.checked=savedRoute?.pageOnly ?? true;
document.querySelector('#live-save').onclick=()=>{
  try{
    const plan=parseRoute(routeInput.value, { focus: focus.value.split(/[,，\s]+/).filter(Boolean).map(Number), pageOnly: pageOnly.checked });
    if(plan.ids.length)localStorage.setItem('threadpick.route',JSON.stringify(plan));
    else localStorage.removeItem('threadpick.route');
    routeState.textContent=plan.ids.length?'已保存 '+plan.ids.length+' 层。请在第一条会话按 Alt + Shift + L。':'已清除本机设置。';
  }catch(e){routeState.textContent=e.message;}
};

const field = name => document.getElementById('trace-' + name);
async function listTraces(clear) {
  try {
    const jobs = await traceJobs(clear);
    document.getElementById('available').textContent = jobs.filter(job => !job.busy).length;
    document.getElementById('running').textContent = jobs.filter(job => job.busy).length;
    field('jobs').textContent = jobs.map(job =>
      (job.busy ? '运行中' : '可恢复') + ' · ' + job.count + ' 层 · ' +
      new Date(job.expires).toLocaleString() + ' 过期').join('\n') || '没有跨层断点。';
  } catch {
    document.getElementById('available').textContent = document.getElementById('running').textContent = '—';
    field('jobs').textContent = '无法访问本机断点。';
  }
}
field('list').onclick = () => listTraces(false);
field('clear').onclick = () => listTraces(true);
listTraces(false);

const gap = field('gap'), matchResult = field('match-result');
function resetMatch() {
  matchResult.textContent = '';
  field('expected').value = '';
  field('supplement').value = '';
  field('supplement').dispatchEvent(new Event('reset-hint'));
}
field('inventory').onchange = async () => {
  resetMatch();
  gap.replaceChildren();
  const file = field('inventory').files[0];
  if (!file) return;
  try {
    if (file.size > 16 * 1024 * 1024) throw Error();
    const { format, references } = JSON.parse(await file.text());
    if (file !== field('inventory').files[0]) return;
    if (format !== 'ThreadPickLive/1') throw Error();
    for (const r of references) {
      if (r.state === 'saved') continue;
      gap.add(new Option([r.layer, r.view, r.mid || r.origin, r.ordinal, r.reference || r.name].join(' · ')));
    }
    if (!gap.length) matchResult.textContent = '未发现缺失引用。';
  } catch { matchResult.textContent = '请提供有效的 files.json。'; }
};
gap.onchange = resetMatch;
field('supplement').onchange = field('expected').oninput = () => { matchResult.textContent = ''; };
field('match').onclick = async () => {
  const file = field('supplement').files[0], reference = gap.value;
  const expected = field('expected').value.trim().toLowerCase();
  if (!reference || !file || file.size > 64 * 1024 * 1024) {
    matchResult.textContent = '请选择缺口和不超过 64 MiB 的本机文件。';
    return;
  }
  const hash = await sha256(await file.arrayBuffer());
  if (file !== field('supplement').files[0] || reference !== gap.value ||
      expected !== field('expected').value.trim().toLowerCase()) return;
  matchResult.textContent = [reference, hash === expected && file.size ? '已验证原件' : '未核实补件',
    file.size + ' 字节', hash].join('\n');
};
