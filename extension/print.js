import { toHTML } from './popup-html.js';
import { filename, toMarkdown } from './adapters/schema.js';
import { canUse, readEntitlements, EXPORT_FEATURES } from './entitlements.js';
import { download } from './export.js';

// Keep the file picker in a standalone page so changing focus cannot destroy the popup mid-save.
function vault(job) {
  const button = document.createElement('button');
  const status = document.createElement('p');
  document.body.prepend(button, status);
  const picker = typeof window.showSaveFilePicker === 'function';
  button.textContent = picker ? '选择 Obsidian Vault 内的保存位置' : '下载 Markdown 后移入 Vault';
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      const md = toMarkdown(job.conv, { ...job, preset: 'obsidian' });
      if (!picker) return download(job.conv, 'md', md);
      const file = await window.showSaveFilePicker({
        id: 'threadpick-vault', suggestedName: filename(job.conv, 'md'),
        types: [{ description: 'Markdown', accept: { 'text/markdown': ['.md'] } }],
      });
      const stream = await file.createWritable();
      await stream.write(md);
      await stream.close();
      status.textContent = '已保存 ' + file.name;
    } catch (error) {
      status.textContent = error.name === 'AbortError' ? '已取消保存' : error.message;
    } finally {
      button.disabled = false;
    }
  });
}

async function show() {
  const job = await chrome.runtime.sendMessage({ type: 'threadpick-take', id: location.hash.slice(1) });
  if (!job) throw Error('导出任务已过期，请重新导出。');
  const state = await readEntitlements();
  if (!canUse(job.vault ? EXPORT_FEATURES.notes : EXPORT_FEATURES.pdf, state) ||
      (job.vault && !canUse('export_obsidian', state)) ||
      (job.conv.rangeRequested && !canUse('range_filter', state)) ||
      (job.conv.assistantOnly && !canUse('assistant_filter', state)) ||
      (job.includeThinking && !canUse('include_thinking', state)) ||
      (job.conv.branches && !canUse('branch_all_export', state)) ||
      (job.conv.branchLabel && !canUse('branch_select', state)) ||
      (job.conv.lineage && !canUse('upstream_trace', state))) throw Error('请先激活 Pro。');
  const page = new DOMParser().parseFromString(toHTML(job.conv, job), 'text/html');
  document.title = job.vault ? job.conv.title : filename(job.conv, 'pdf').slice(0, -4);
  document.head.append(page.querySelector('style'));
  document.body.replaceWith(page.body);
  if (job.vault) return vault(job);
  const bar = document.createElement('div');
  bar.className = 'print-bar';
  const print = document.createElement('button');
  print.textContent = '保存为 PDF / 打印';
  print.addEventListener('click', () => window.print());
  bar.append('ThreadPick · A4 打印预览', print);
  document.body.prepend(bar);
  document.querySelectorAll('details').forEach(node => { node.open = true; });
  await document.fonts.ready;
  window.print();
}
show().catch(error => { document.body.textContent = error.message; });
