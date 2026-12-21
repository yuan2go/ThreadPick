// Runs only in the extension's isolated world. Never infer the active branch from timestamps.
globalThis.threadPickMainline = function mainline(doc, expectedId) {
  const ids = [doc.id, doc.conversation_id].filter(id => id != null);
  if (!ids.length || ids.some(id => id !== expectedId)) {
    throw Error('接口返回的会话 ID 不匹配。');
  }
  const path = [], visited = new Set();
  let key = doc.current_node;
  if (!key || !doc.mapping || Array.isArray(doc.mapping)) throw Error('无法确认会话当前分支。');
  while (key !== null) {
    const node = Object.hasOwn(doc.mapping, key) && doc.mapping[key];
    if (typeof key !== 'string' || !key || !node || !Object.hasOwn(node, 'parent') ||
        visited.has(key) || (node.id && node.id !== key)) {
      throw Error('会话主线缺少节点或存在循环，已停止导出。');
    }
    visited.add(key);
    if (node.message) path.push({ key, message: node.message });
    key = node.parent;
  }
  return path.reverse();
};
