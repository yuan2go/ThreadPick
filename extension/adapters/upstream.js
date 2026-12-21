// This adapter resolves IDs only. Authenticated requests stay in chatgpt.js.
globalThis.threadPickUpstream = (() => {
  const valid = id => typeof id === 'string' && /^[\w-]{1,150}$/.test(id);
  // Fallback mapping keys (e.g. "answer") are local to a single document.
  const identified = new WeakSet();

  function relation(doc, path) {
    const ref = doc.branched_from ?? doc.forked_from;
    const fields = obj => [obj?.parent_conversation_id, obj?.branched_from_conversation_id,
      obj?.source_conversation_id].filter(id => id != null);
    let ids = fields(doc);
    if (typeof ref === 'string') ids.push(ref);
    else if (ref?.conversation_id != null) ids.push(ref.conversation_id);
    // Only the selected path is authority. Prose, banners and sibling edits aren't.
    if (!ids.length) ids = path.flatMap(({ message }) =>
      globalThis.threadPickTurns.isTurn(message) ? fields(message.metadata) : []);
    if (!ids.length) return {};
    if (ids.some(id => !valid(id)) || new Set(ids).size > 1) return { error: '父会话 ID 无效或冲突' };
    const point = doc.branch_point_message_id ?? doc.branched_from_message_id ??
      doc.forked_from_message_id ?? ref?.message_id;
    if (point != null && !valid(point)) return { error: '分叉消息 ID 无效' };
    return { id: ids[0], point };
  }

  // A parent can have switched to another branch after the child was created.
  function parentPath(doc, { id, point }, childPath) {
    const byId = new Map();
    for (const [key, node] of Object.entries(doc.mapping || {})) {
      const mid = node?.message?.id;
      if (mid) byId.set(mid, byId.has(mid) ? null : key);
    }
    let key;
    if (point) {
      key = byId.has(point) ? byId.get(point) : Object.hasOwn(doc.mapping || {}, point) && point;
      if (!key) throw Error('上游分叉消息不存在或不唯一');
    } else {
      for (const { message } of childPath) {
        if (globalThis.threadPickTurns.isTurn(message) && byId.get(message.id)) key = byId.get(message.id);
      }
    }
    return globalThis.threadPickMainline(key ? { ...doc, current_node: key } : doc, id);
  }

  function same(a, b) {
    return a.role === b.role && a.content === b.content &&
      JSON.stringify(a.attachments) === JSON.stringify(b.attachments);
  }

  // Longest exact parent suffix / child prefix, linear even for repeated turns.
  function overlap(parent, child) {
    const prefix = [0];
    function advance(n, row) {
      while (n && (n === child.length || !same(child[n], row))) n = prefix[n - 1];
      return n + Number(same(child[n], row));
    }
    for (let i = 1; i < child.length; i++) prefix.push(advance(prefix[i - 1], child[i]));
    let n = 0;
    for (const row of parent) n = advance(n, row);
    return n;
  }

  function join(parent, child, title, warnings) {
    if (!parent.length) return child;
    const positions = new Map();
    let segment = 0;
    for (const [i, m] of parent.entries()) {
      if (m.layerStart) { positions.clear(); segment = i; }
      if (identified.has(m)) positions.set(m.id, i);
    }
    let last = -1, count = 0;
    for (let i = 0; i < child.length; i++) {
      const pos = identified.has(child[i]) ? positions.get(child[i].id) : undefined;
      if (pos === undefined) continue;
      // A truncated inherited prefix may skip older parent turns, but must not
      // swallow a new child turn just because a later ID happens to match.
      let start = pos, offset = i;
      while (start > Math.max(segment, last+1) && offset > count && same(parent[start-1], child[offset-1])) {
        start--; offset--;
      }
      if (offset !== count || pos <= last || parent[pos].role !== child[i].role) break;
      last = pos;
      count = i+1;
    }
    if (count) return [...parent.slice(0, last+1), ...child.slice(count)];
    const n = overlap(parent.slice(segment), child);
    if (n) return [...parent, ...child.slice(n)];
    warnings.add('未能确认精确分叉点，已按层顺序保留');
    const first = { ...child[0], layerStart: title };
    if (identified.has(child[0])) identified.add(first);
    return [...parent, first, ...child.slice(1)];
  }

  return { valid, relation, parentPath, join, identified };
})();
