import { readExport } from './reader.js';

const input = document.querySelector('#input'),
  result = document.querySelector('#result');
const resume = document.querySelector('#resume');
let revision = 0;
input.onchange = async () => {
  const file = input.files[0],
    token = ++revision;
  resume.hidden = true;
  resume.removeAttribute('href');
  result.textContent = '';
  if (!file) return;
  try {
    if (file.size > 64 * 1024 * 1024) throw Error('文件超过 64 MiB。');
    const text = await file.text();
    if (token !== revision) return;
    if (/\.json$/i.test(file.name)) {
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
        ' 条。打开原会话后点击扩展的「导入断点」，重新选择此文件。';
      resume.href = data.url;
      resume.hidden = false;
    } else {
      const data = readExport(text);
      const count = (role) => data.rows.filter((r) => r.role === role).length;
      result.textContent =
        (data.partial ? '未完成的部分稿' : '已读取网页索引') +
        ' · ' +
        data.rows.length +
        ' 个区块\n用户 ' +
        count('user') +
        '　助手 ' +
        count('assistant') +
        '　待分类 ' +
        count('') +
        '　警告 ' +
        data.issues +
        ' 项';
    }
  } catch (e) {
    result.textContent = e instanceof SyntaxError ? '无法解析断点文件。' : e.message;
  }
};
