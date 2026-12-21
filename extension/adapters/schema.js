export function identify(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.username || u.password) return null;
  const url = u.origin + u.pathname.replace(/\/$/, '');
  if (['https://chatgpt.com', 'https://chat.openai.com'].includes(u.origin)) {
    const match = u.pathname.match(/^\/(?:(?:g\/[\w-]+\/)?(c)|share|chat|conversation|thread)\/([\w-]{1,150})\/?$/);
    if (match) return { platform: 'chatgpt', id: match[2], url, api: !!match[1] };
  }
  if (u.origin === 'https://gemini.google.com') {
    const match = u.pathname.match(/^\/(?:u\/\d+\/)?(?:app|gem\/[\w-]+|share)\/([\w-]{1,150})\/?$/);
    if (match) return { platform: 'gemini', id: match[1], url, api: false };
  }
  return null;
}

const string = (s) => typeof s === 'string';
const strings = (list) => Array.isArray(list) && list.every(string);

const nonempty = s => string(s) && !!s.trim();
const validAssets = assets => assets === undefined || (Array.isArray(assets) && assets.every(a =>
  nonempty(a?.name) && nonempty(a.path) && /^assets\/\d+_[\p{L}\p{N}._-]+$/u.test(a.path)));
const validMessages = rows => Array.isArray(rows) && rows.every(m =>
  ['user', 'assistant'].includes(m?.role) && nonempty(m.id) && string(m.content) &&
  (m.layerStart === undefined || nonempty(m.layerStart)) &&
  (m.thinking === undefined || string(m.thinking)) &&
  validAssets(m.assets) &&
  (m.attachments === undefined || strings(m.attachments)));

function validBranches(branches, filtered) {
  const ids = new Set();
  return Array.isArray(branches) && branches.length > 0 && branches.every((b,i) => {
    if (!nonempty(b?.leafId) || ids.has(b.leafId)) return false;
    ids.add(b.leafId);
    return b.index === i+1 && b.isCurrent === (i === 0) && Number.isSafeInteger(b.forkIndex) &&
      (i === 0 ? b.forkIndex === 0 : b.forkIndex > 0) && nonempty(b.label) &&
      validMessages(b.messages) && b.messages.length > 0 && (filtered || b.forkIndex <= b.messages.length) &&
      (b.messageCount === undefined || b.messageCount === b.messages.length);
  });
}

function validLineage(conv) {
  const ids = new Set(), chain = conv.lineage;
  return Array.isArray(chain) && chain.length > 0 && chain.length <= 11 && chain.at(-1)?.id === conv.id &&
    chain.every(layer => {
      const target = identify(layer?.url);
      if (!target?.api || target.id !== layer.id || target.url !== layer.url ||
          new URL(layer.url).origin !== new URL(conv.url).origin || ids.has(layer.id)) return false;
      ids.add(layer.id);
      return nonempty(layer.title) && Number.isSafeInteger(layer.messageCount) && layer.messageCount > 0;
    });
}

export function validate(conv) {
  const target = identify(conv?.url);
  if (!target || target.url !== conv.url || target.platform !== conv.platform || target.id !== conv.id ||
      !string(conv.title) || !conv.title.trim() || !string(conv.exportedAt) ||
      !/^\d{4}-\d\d-\d\dT/.test(conv.exportedAt) || !Number.isFinite(Date.parse(conv.exportedAt)) ||
      !(conv.source === 'dom' || (conv.source === 'api' && target.api)) ||
      (conv.partial !== undefined && typeof conv.partial !== 'boolean') ||
      !strings(conv.warnings) || !validMessages(conv.messages) || !validAssets(conv.panelAssets) ||
      (conv.source !== 'api' && [conv.branchLabel, conv.branches, conv.lineage].some(v => v !== undefined)) ||
      (conv.branchLabel !== undefined && !nonempty(conv.branchLabel)) ||
      (conv.branches !== undefined && !validBranches(conv.branches, conv.filtered)) ||
      (conv.lineage !== undefined && !validLineage(conv))) {
    throw Error('会话数据格式异常，已停止导出。');
  }
  if (!conv.messages.length) throw Error('没有读到消息，请等待会话加载完毕后重试。');
  return conv;
}

export function filename(conv, format) {
  const title = Array.from(conv.title.replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim())
    .slice(0, 48).join('').replace(/[. ]+$/, '');
  return [conv.platform, title, conv.id.slice(0, 24), conv.filtered && '已筛选', conv.partial && '待核对',
    conv.branches && '全分支', conv.lineage?.length > 1 && '含上游' + (conv.lineage.length-1) + '层'].filter(Boolean).join('-') + '.' + format;
}

export function branchHeading(b) {
  return '分支 ' + String(b.index).padStart(2, '0') +
    (b.isCurrent ? '（当前）' : '（第 ' + b.forkIndex + ' 条分叉）');
}

export function toMarkdown(conv, { includeThinking = false, indexed = false } = {}) {
  validate(conv);
  const label = (s) => s.replace(/\s+/g, ' ').replace(/</g, '&lt;').trim();
  let md = '# ' + label(conv.title) + '\n\n[原会话](' + conv.url + ') · ' + conv.platform +
    ' · 导出时间 ' + conv.exportedAt + ' · 来源 ' + conv.source +
    (conv.branches ? ' · 当前分支共 ' : ' · 共 ') + conv.messages.length + ' 条\n';
  for (const warning of conv.warnings) md += '\n> ' + label(warning) + '\n';
  for (const a of conv.panelAssets || []) md += '\n[Canvas · ' + label(a.name) + '](' + a.path + ')\n';

  if (conv.branchLabel) md += '\n**所选分支** ' + label(conv.branchLabel) + '\n';
  if (conv.lineage?.length > 1) {
    md += '\n## 上游追溯路径\n\n' + conv.lineage.map(layer =>
      label(layer.title) + '（' + layer.messageCount + ' 条）').join(' → ') + '\n';
  }

  // The v2 reader accepts one continuous conversation. Never splice alternate replies into it.
  const rows = [];
  function append(messages, primary) {
    for (const [i, m] of messages.entries()) {
      if (m.layerStart) md += '\n## 会话分段 · ' + label(m.layerStart) + '\n';
      md += '\n---\n\n## ' + String(i + 1).padStart(3, '0') + ' · ' +
        (m.role === 'user' ? '用户' : '助手') + '\n\n';
      const parts = [];
      if (includeThinking && m.thinking) {
        parts.push('> **思考过程**\n> ' + m.thinking.replace(/\r?\n/g, '\n> '));
      }
      if (m.content) parts.push(m.content);
      for (const name of m.attachments || []) parts.push('〔附件〕 ' + label(name));
      for (const asset of m.assets || []) {
        parts.push((asset.image ? '!' : '') + '[' + label(asset.name).replace(/[[\]\\]/g, '\\$&') + '](' + asset.path + ')');
      }
      const body = (parts.join('\n\n') || '〔无可导出的正文〕').replace(/\r\n?/g, '\n');
      if (indexed && primary) rows.push([md.length, body.length, m.role, /^[\w-]{1,150}$/.test(m.id) ? m.id : '']);
      md += body + '\n';
    }
  }
  if (conv.branches) {
    md += '\n## 分支目录\n\n';
    for (const b of conv.branches) md += '- ' + branchHeading(b) + ' · ' + b.messages.length + ' 条\n';
    if (indexed) md += '\n> 断点验收索引仅收录当前分支。\n';
    for (const b of conv.branches) {
      md += '\n## ' + branchHeading(b) + '\n';
      append(b.messages, b.isCurrent);
    }
  } else append(conv.messages, true);
  if (indexed) {
    const index = { v: 2, id: conv.id, size: md.length, partial: !!conv.partial || !!conv.filtered, issues: conv.warnings.length, rows };
    if (conv.lineage?.length > 1) index.source = 'trace';
    md += '<!-- ThreadPick ' + JSON.stringify(index) + ' -->\n';
  }
  return md;
}
