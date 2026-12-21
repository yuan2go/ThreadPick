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
      const url = URL.createObjectURL(
        new Blob([editor.value], { type: 'text/markdown;charset=utf-8' }),
      );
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
    if (!/\.json$/i.test(file.name)) return generate(file, token);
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
