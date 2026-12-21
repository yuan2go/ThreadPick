// Shared by the recovery ES module and chrome.scripting's classic isolated scripts.
(() => {
  const thoughts = new Set(['thoughts', 'reasoning_recap', 'reasoning']);

  // Runs only in the extension's isolated world. Never infer the active branch from timestamps.
  function mainline(doc, expectedId) {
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
  }

  function visible(m) {
    const role = m?.author?.role;
    if (!['user', 'assistant'].includes(role) || m.metadata?.is_hidden ||
        m.metadata?.is_visually_hidden_from_conversation ||
        ['model_editable_context', 'user_editable_context'].includes(m.content?.content_type)) return false;
    return role === 'user' || ((!m.recipient || ['all', 'user'].includes(m.recipient)) && m.channel !== 'analysis');
  }

  function isTurn(m) {
    return visible(m) && !(m.author.role === 'assistant' && thoughts.has(m.content?.content_type));
  }

  function preview(m) {
    const parts = Array.isArray(m.content?.parts) ? m.content.parts : [m.content];
    const part = parts.find(p => typeof p === 'string' || (typeof p?.text === 'string' &&
      !thoughts.has(p.content_type || p.type)));
    const text = (typeof part === 'string' ? part : part?.text || '').replace(/\s+/g, ' ').trim();
    const chars = Array.from(text.slice(0, 64));
    return text ? '「' + chars.slice(0, 20).join('') + (chars.length > 20 ? '…' : '') + '」' : '';
  }

  function branches(doc, expectedId) {
    if (!doc || typeof expectedId !== 'string' || !expectedId) throw Error('会话 ID 无效。');
    mainline(doc, expectedId);
    // Rebuild edges from parent pointers. Stale or omitted children arrays are common.
    const graph = doc.mapping, keys = Object.keys(graph);
    const children = new Map(keys.map(key => [key, []])), roots = [], ids = new Set();
    for (const key of keys) {
      const node = graph[key];
      if (!key || !node || (node.id != null && node.id !== key)) throw Error('节点 ID 重复或不匹配。');
      const id = node.message?.id;
      if (id != null && (typeof id !== 'string' || !id || ids.has(id))) throw Error('消息 ID 缺失或重复。');
      if (id != null) ids.add(id);
      if (node.parent === null) roots.push(key);
      else if (children.has(node.parent)) children.get(node.parent).push(key);
      else throw Error('分支缺少父节点。');
    }
    if (roots.length !== 1) throw Error('分支缺少唯一根节点或存在循环。');

    // Keep one candidate per last visible turn, collapsing hidden/tool-only tails.
    const queue = roots.slice(), tips = new Map(), leaves = new Set(), depth = new Map();
    const current = new Set([doc.current_node]);
    for (const key of queue) {
      const { parent, message } = graph[key];
      const previous = tips.get(parent);
      if (current.has(parent)) current.add(key);
      if (isTurn(message)) {
        leaves.delete(previous);
        leaves.add(key);
        tips.set(key, key);
        depth.set(key, (depth.get(previous) || 0) + 1);
      } else tips.set(key, previous);
      for (const child of children.get(key)) queue.push(child);
    }
    if (queue.length !== keys.length) throw Error('分支存在循环。');
    const currentLeafId = [...leaves].find(key => current.has(key)) || tips.get(doc.current_node);
    if (!leaves.has(currentLeafId)) throw Error('无法确认当前分支的有效末端。');

    const pathTo = key => mainline({ ...doc, current_node: key }, expectedId);
    const main = new Set(pathTo(currentLeafId).filter(n => isTurn(n.message)).map(n => n.key));
    const forks = new Map();
    for (const key of queue) {
      const tip = tips.get(key);
      if (tip && !main.has(tip)) forks.set(key, forks.get(graph[key].parent) || tip);
    }
    const time = key => Number(graph[forks.get(key)]?.message?.create_time ?? graph[key].message.create_time) || 0;
    const forkAt = key => depth.get(forks.get(key)) || 0;
    const ordered = [...leaves].sort((a,b) => forkAt(a) - forkAt(b) || time(a) - time(b) || a.localeCompare(b));
    return { currentLeafId, branches: ordered.map((leafId, i) => {
      const isCurrent = leafId === currentLeafId, forkIndex = forkAt(leafId);
      const label = (isCurrent ? '当前分支' :
        `分支 ${i+1} · 第 ${forkIndex} 条分叉` + preview(graph[forks.get(leafId)].message)) +
        ` · 共 ${depth.get(leafId)} 条`;
      // Inspection doesn't need to expand every shared prefix in a long tree.
      return { leafId, index: i+1, isCurrent, forkIndex, label, messageCount: depth.get(leafId),
        get path() { return pathTo(leafId); } };
    }) };
  }

  globalThis.threadPickMainline = mainline;
  globalThis.threadPickBranches = branches;
  globalThis.threadPickTurns = { visible, thoughts, isTurn };
})();
