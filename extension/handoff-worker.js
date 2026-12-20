import { readExport } from './reader.js';
import { makeHandoff } from './handoff.js';

self.onmessage = async ({ data }) => {
  try {
    let { reference, title, file } = data;
    if (file) {
      if (file.size > 64 * 1024 * 1024) throw Error('文件超过 64 MiB。');
      const text = await file.text();
      reference = readExport(text);
      title = text
        .slice(0, 350)
        .split(/[\n\r]/, 1)[0]
        .replace(/^#\s*/, '');
    } else if (reference?.id !== data.id) {
      throw Error('返回的会话与选择的备份不一致。');
    }
    // Keep the structural check usable even when every message is unclassified or code.
    const { rows, issues, partial } = reference;
    const summary = {
      total: rows.length,
      issues,
      partial,
      users: rows.filter((r) => r.role === 'user').length,
      assistants: rows.filter((r) => r.role === 'assistant').length,
    };
    try {
      const result = makeHandoff(reference, title, file ? '网页导出' : '备份');
      self.postMessage({ summary, result });
    } catch (e) {
      self.postMessage({ summary, error: e.message });
    }
  } catch (e) {
    self.postMessage({ error: e.message || '读取会话失败，请重新选择文件。' });
  }
};
