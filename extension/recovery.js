import './adapters/tree.js';

export const { threadPickMainline, threadPickBranches } = globalThis;

// Strictly follow the selected leaf back to the root, never flatten a branching graph.
export function recover(doc, id, gap = false) {
  const valid = (v) => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,150}$/.test(v);
  if (!valid(id) || (doc?.conversation_id || doc?.id) !== id) throw Error('备份与目标会话 ID 不同。');
  const graph = doc.mapping,
    path = [],
    seen = new Set(),
    ids = new Set();
  let key = doc.current_node;
  if (!graph || typeof graph !== 'object' || !valid(key)) throw Error('无法确认当前分支，已停止导出。');
  while (key !== null) {
    if (!valid(key) || !Object.hasOwn(graph, key) || seen.has(key) || seen.size >= 100000)
      throw Error('当前分支有缺失或循环，无法可靠恢复。');
    const node = graph[key];
    if (!node || (node.id != null && node.id !== key) || !Object.hasOwn(node, 'parent'))
      throw Error('节点或父链无效，已停止导出。');
    seen.add(key);
    path.push([key, node.message]);
    key = node.parent;
  }
  const rows = [],
    unsupported = [],
    unfinished = [],
    attachments = [];
  let excluded = 0;
  for (const [node, m] of path.reverse()) {
    const role = m?.author?.role;
    if (
      !['user', 'assistant'].includes(role) ||
      m.metadata?.is_visually_hidden_from_conversation ||
      (m.recipient && m.recipient !== 'all') ||
      (m.channel && m.channel !== 'final') ||
      [
        'thoughts',
        'reasoning_recap',
        'model_editable_context',
        'user_editable_context',
        'tool_result',
      ].includes(m.content?.content_type)
    ) {
      excluded++;
      continue;
    }
    const n = rows.length + 1,
      mid = m.id ?? node;
    if (!valid(mid) || ids.has(mid)) throw Error('消息标识无效或重复，无法可靠恢复。');
    ids.add(mid);
    const c = m.content || {},
      chunks = [];
    if (Array.isArray(c.parts)) {
      for (const p of c.parts) {
        if (typeof p === 'string') chunks.push(p);
        else if (typeof p?.text === 'string') chunks.push(p.text);
        else {
          chunks.push('〔非文本内容，见原备份〕');
          unsupported.push(n);
        }
      }
    } else if (typeof c.text === 'string') chunks.push(c.text);
    if (m.status && m.status !== 'finished_successfully') unfinished.push(n);
    if (m.metadata?.attachments?.length) {
      attachments.push(n);
      for (const file of m.metadata.attachments)
        chunks.push('〔附件 · ' + String(file?.name || '未命名').replace(/[\r\n<>]/g, ' ') + '〕');
    }
    const text = chunks.join('\n\n').replace(/\r\n?/g, '\n');
    if (!text.trim()) unsupported.push(n);
    rows.push({ role, mid, text: text.trim() ? text : '〔未提取到可见正文，见原备份〕' });
  }
  if (!rows.length) throw Error('当前分支没有可导出的用户或助手消息。');
  const warnings = [];
  if (gap) warnings.push('备份分卷编号不连续。');
  if (unsupported.length) warnings.push('部分消息为空或包含非文本内容。');
  if (unfinished.length) warnings.push('备份中存在未正常完成的消息。');
  if (attachments.length) warnings.push('附件仅保留名称。');
  const users = rows.filter((r) => r.role === 'user').length;
  if (!users || users === rows.length) warnings.push('缺少一方的消息，请复核。');
  const report = {
    format: 'ThreadPickBackupReport/1',
    state: warnings.length ? 'review' : 'snapshot',
    source: 'local_backup',
    scope: '仅含所选备份当时的当前分支，未比对线上最新记录。',
    total: rows.length,
    users,
    assistants: rows.length - users,
    excluded,
    unsupported: [...new Set(unsupported)],
    unfinished,
    attachments,
    warnings,
  };
  const title = String(doc.title || 'ChatGPT').replace(/[\r\n<>]/g, ' ');
  let md =
    '# ' +
    title +
    '\n\n[原会话](https://chatgpt.com/c/' +
    id +
    ')\n\n> 备份当前分支 · ' +
    rows.length +
    ' 条。' +
    report.scope +
    '\n';
  for (const w of warnings) md += '\n> 请核对　' + w + '\n';
  const index = [];
  for (const [i, row] of rows.entries()) {
    md +=
      '\n---\n\n## ' +
      String(i + 1).padStart(3, '0') +
      ' · ' +
      (row.role === 'user' ? '用户' : '助手') +
      '\n\n';
    index.push([md.length, row.text.length, row.role, row.mid]);
    md += row.text + '\n';
  }
  const footer = {
    v: 2,
    source: 'backup',
    id,
    size: md.length,
    partial: false,
    issues: warnings.length,
    rows: index,
  };
  md += '<!-- ThreadPick ' + JSON.stringify(footer).replace(/-/g, '\\u002d') + ' -->\n';
  return { md, report, rows };
}
