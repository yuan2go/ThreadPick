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

export function validate(conv) {
  const target = identify(conv?.url);
  if (!target || target.url !== conv.url || target.platform !== conv.platform || target.id !== conv.id ||
      !string(conv.title) || !conv.title.trim() || !string(conv.exportedAt) ||
      !/^\d{4}-\d\d-\d\dT/.test(conv.exportedAt) || !Number.isFinite(Date.parse(conv.exportedAt)) ||
      !(conv.source === 'dom' || (conv.source === 'api' && target.api)) ||
      (conv.partial !== undefined && typeof conv.partial !== 'boolean') ||
      !strings(conv.warnings) || !Array.isArray(conv.messages) ||
      !conv.messages.every((m) => ['user', 'assistant'].includes(m?.role) &&
        string(m.id) && m.id && string(m.content) &&
        (m.thinking === undefined || string(m.thinking)) &&
        (m.attachments === undefined || strings(m.attachments)))) {
    throw Error('会话数据格式异常，已停止导出。');
  }
  if (!conv.messages.length) throw Error('没有读到消息，请等待会话加载完毕后重试。');
  return conv;
}

export function filename(conv, format) {
  const title = Array.from(conv.title.replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim())
    .slice(0, 48).join('').replace(/[. ]+$/, '');
  return [conv.platform, title, conv.id.slice(0, 24), conv.filtered && '已筛选', conv.partial && '待核对'].filter(Boolean).join('-') + '.' + format;
}

export function toMarkdown(conv, { includeThinking = false, indexed = false } = {}) {
  validate(conv);
  const label = (s) => s.replace(/\s+/g, ' ').replace(/</g, '&lt;').trim();
  let md = '# ' + label(conv.title) + '\n\n[原会话](' + conv.url + ') · ' + conv.platform +
    ' · 导出时间 ' + conv.exportedAt + ' · 来源 ' + conv.source + ' · 共 ' + conv.messages.length + ' 条\n';
  for (const warning of conv.warnings) md += '\n> ' + label(warning) + '\n';

  // Only downloaded files need the reader.js v2 offsets. Count UTF-16 after CRLF normalization.
  const rows = [];
  for (const [i, m] of conv.messages.entries()) {
    md += '\n---\n\n## ' + String(i + 1).padStart(3, '0') + ' · ' +
      (m.role === 'user' ? '用户' : '助手') + '\n\n';
    const parts = [];
    if (includeThinking && m.thinking) {
      parts.push('> **思考过程**\n> ' + m.thinking.replace(/\r?\n/g, '\n> '));
    }
    if (m.content) parts.push(m.content);
    for (const name of m.attachments || []) parts.push('〔附件〕 ' + label(name));
    const body = (parts.join('\n\n') || '〔无可导出的正文〕').replace(/\r\n?/g, '\n');
    if (indexed) rows.push([md.length, body.length, m.role, /^[\w-]{1,150}$/.test(m.id) ? m.id : '']);
    md += body + '\n';
  }
  if (indexed) {
    const index = { v: 2, id: conv.id, size: md.length, partial: !!conv.partial || !!conv.filtered, issues: conv.warnings.length, rows };
    md += '<!-- ThreadPick ' + JSON.stringify(index) + ' -->\n';
  }
  return md;
}
