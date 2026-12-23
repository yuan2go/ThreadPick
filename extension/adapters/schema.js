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
const validRefs = m => m.fileRefs === undefined || (Array.isArray(m.fileRefs) && m.fileRefs.every(ref =>
  nonempty(ref?.name) && (ref.path === undefined || m.assets?.some(a => a.path === ref.path)) &&
  (ref.url === undefined || (string(ref.url) &&
    /^https:\/\/(?:chatgpt\.com\/library\?file_id=(?:file[_-]|libfile_)[\w-]{1,180}|(?:chatgpt\.com|chat\.openai\.com)\/(?:files|assets)\/[\w./-]+)$/.test(ref.url)))));
const validMessages = rows => Array.isArray(rows) && rows.every(m =>
  ['user', 'assistant'].includes(m?.role) && nonempty(m.id) && string(m.content) &&
  (m.originalNumber === undefined || (Number.isSafeInteger(m.originalNumber) && m.originalNumber > 0)) &&
  (m.layerStart === undefined || nonempty(m.layerStart)) &&
  (m.thinking === undefined || string(m.thinking)) &&
  validAssets(m.assets) && validRefs(m) &&
  (m.issues === undefined || strings(m.issues)) && (m.notes === undefined || strings(m.notes)) &&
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
      (conv.issues !== undefined && !strings(conv.issues)) || (conv.notes !== undefined && !strings(conv.notes)) ||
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

// A leading assistant response is a round of its own. Further replies stay
// with the same prompt until another user message starts the next round.
export function roundCount(messages) {
  return Number(messages[0]?.role === 'assistant') + messages.filter(m => m.role === 'user').length;
}

// Zero-based indices apply to the current branch before round and role filters.
export function filterConversation(conv, { startRound, endRound, assistantOnly = false,
  selectedIndices, selectedMessageIds, preserveOriginalNumbers = false } = {}) {
  validate(conv);
  const precise = selectedIndices !== undefined || selectedMessageIds !== undefined;
  function selection(values, valid) {
    if (values === undefined) return;
    if (!Array.isArray(values) || !values.every(valid)) throw Error('勾选的消息无效，请重新选择。');
    return new Set(values);
  }
  const indices = selection(selectedIndices, i => Number.isInteger(i) && i >= 0 && i < conv.messages.length);
  const ids = selection(selectedMessageIds, nonempty);
  if (ids) {
    const found = conv.messages.filter(m => ids.has(m.id));
    if (found.length !== ids.size || new Set(found.map(m => m.id)).size !== ids.size) {
      throw Error('勾选的消息已变化或 ID 重复，请重新选择。');
    }
  }
  const totalRounds = roundCount(conv.messages);
  const start = startRound === undefined ? 1 : startRound;
  const end = endRound === undefined ? totalRounds : endRound;
  if (typeof assistantOnly !== 'boolean') throw Error('仅助手选项必须为布尔值。');
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end > totalRounds || start > end) {
    throw Error('请输入 1 至 ' + totalRounds + ' 的整数，开始轮次不能大于结束轮次。');
  }
  const rangeRequested = startRound !== undefined || endRound !== undefined;
  function select(rows) {
    let round = 0;
    const selected = [];
    rows.forEach((m, i) => {
      if (!round || m.role === 'user') round++;
      // An unbounded export must retain longer alternate branches.
      if (round < start || (endRound !== undefined && round > end) || (assistantOnly && m.role !== 'assistant') ||
          (indices && !indices.has(i)) || (ids && !ids.has(m.id))) return;
      const row = { ...m };
      if (m.fileRefs) row.fileRefs = m.fileRefs.map(ref => ({ ...ref }));
      if (m.media) row.media = m.media.map(item => ({ ...item }));
      if (precise && preserveOriginalNumbers) row.originalNumber = m.originalNumber ?? i + 1;
      else if (precise) delete row.originalNumber;
      selected.push(row);
    });
    return selected;
  }
  const messages = select(conv.messages);
  if (!messages.length) throw Error('所选范围内没有可导出的消息。');
  const result = { ...conv, messages, warnings: [...conv.warnings], assistantOnly, rangeRequested,
    roundRange: { start, end, totalRounds } };
  if (precise) {
    result.selection = { count: messages.length, preserveOriginalNumbers };
    // A page selection does not identify turns in alternate branches.
    delete result.branches;
  } else if (conv.branches) result.branches = conv.branches.map(branch => {
    const rows = branch.isCurrent ? messages : select(branch.messages);
    if (!rows.length) throw Error('分支 ' + branch.index + ' 在当前筛选范围内没有消息，请调整筛选条件。');
    return { ...branch, messages: rows, messageCount: rows.length };
  });
  if (precise || assistantOnly || rangeRequested) {
    result.filtered = precise || !!conv.filtered || assistantOnly || messages.length !== conv.messages.length ||
      !!result.branches?.some((b, i) => b.messages.length !== conv.branches[i].messages.length);
    // Labels can contain text from a prompt outside the requested range.
    const shorten = label => label.split('「')[0].split(' · 共')[0];
    if (result.branchLabel) result.branchLabel = shorten(result.branchLabel);
    for (const branch of result.branches || []) branch.label = shorten(branch.label);
    delete result.panels;
    delete result.panelAssets;
  }
  return result;
}

export function scopeLabel(conv) {
  if (conv.selection) return '已筛选 ' + conv.messages.length + ' 条 · ' +
    (conv.selection.preserveOriginalNumbers ? '保留原序号' : '重新编号');
  const range = conv.roundRange;
  return [range && conv.rangeRequested ? '第 ' + range.start + ' 至 ' + range.end + ' 轮' :
    '共 ' + (range?.totalRounds ?? roundCount(conv.messages)) + ' 轮', conv.assistantOnly && '仅助手'].filter(Boolean).join(' · ');
}

// The pre-split ChatGPT adapter set partial for every warning. Only migrate
// its exact informational messages. Unknown/explicit integrity flags win.
const legacyApiNotes = new Set([
  '有思考过程缺少可读取的文字。',
  '有思考过程缺少对应的最终回复。',
  '有消息尚未生成完毕或已中断，请核对原文。',
  '有消息尚未生成完毕或已中断。',
]);
function legacyNote(text) {
  return legacyApiNotes.has(text) ||
    /^另有 [1-9]\d* 个附件无页面直链，已保留文件名占位（详见 manifest\.json）$/.test(text);
}

export function diagnostics(conv) {
  const legacy = conv.source === 'api' && conv.issues === undefined && conv.notes === undefined;
  const warnings = conv.warnings || [];
  const notes = [...new Set(legacy ? warnings.filter(legacyNote) : conv.notes || [])];
  const issues = [...new Set(conv.issues ?? warnings.filter(s => !notes.includes(s)))];
  if (conv.partial && !issues.length && !(legacy && notes.length)) {
    issues.push('可能缺少历史消息，请核对首尾。');
  }
  return { issues, notes, partial: issues.length > 0 };
}

export function downloadSummary({ downloadStats: stats }) {
  if (!stats?.total) return '';
  const { total, downloaded, failed, noAddress, successRate, library } = stats;
  return '附件已打包 ' + downloaded + ' / ' + total + '（' + successRate + '%）· 未打包 ' + failed +
    (noAddress ? '（含无地址 ' + noAddress + '）' : '') +
    (library.total ? ' · Library ' + library.downloaded + ' / ' + library.total : '');
}

// Resolve links from the exported rows, so filtering never exposes filenames
// from omitted rounds. Only validated archive paths can be rendered locally.
export function fileOverview(conv) {
  const files = new Map();
  for (const branch of conv.branches || [{ messages: conv.messages }]) {
    branch.messages.forEach((row, i) => {
      const number = (branch.index ? '分支 ' + branch.index + ' ' : '') + '#' + String(row.originalNumber ?? i + 1).padStart(3, '0');
      const refs = row.fileRefs || [];
      const assets = (row.assets || []).filter(a => !refs.some(ref => ref.path === a.path));
      for (const ref of [...refs, ...assets]) {
        const key = ref.fileId || ref.url || ref.path || ref;
        if (!files.has(key)) files.set(key, { ...ref, indices: new Set() });
        const entry = files.get(key);
        if (entry.name === '下载文件') entry.name = ref.name;
        entry.indices.add(number);
      }
    });
  }
  return [...files.values()].map(f => ({ ...f, numbers: [...f.indices].join('、') }));
}

const fileLabel = name => name.replace(/\s+/g, ' ').replace(/[|[\]\\`*]/g, '\\$&').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function fileLink(ref) {
  const name = fileLabel(ref.name);
  const main = ref.path || ref.url;
  return (main ? '[' + name + '](' + main + ')' : name) +
    (ref.path && ref.url ? '（[在线原链](' + ref.url + ')）' : '') +
    (ref.failed ? '〔未离线打包〕' : '');
}

// Transform prose before computing the Markdown index. Keep literals byte-for-byte
// and do not shift the generated document or message headings.
export function formatBody(value, shiftHeadings = false, refs = []) {
  const text = value.replace(/\r\n?/g, '\n');
  const tokens = new RegExp([
    /^[ \t]*(?<fence>`{3,}|~{3,})[^\n]*(?:\n|$)/,
    /(?<!`)(?<ticks>`+)(?!`)[\s\S]*?(?<!`)\k<ticks>(?!`)/,
    /\$\$[\s\S]*?\$\$|\$[^\n$]+\$/,
    /(?<!\\)\\\[(?<block>[\s\S]*?)\\\]|(?<!\\)\\\((?<math>[^\n]*?)\\\)/,
    /^(?<indent>[ \t]*)(?<heading>#{1,6})(?=[ \t]|$)/,
    /(?<image>!)?\[(?<label>[^\]\n]+)\]\((?<url>https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)/,
  ].map(re => re.source).join('|'), 'gm');
  let cursor = 0, out = '';
  for (let match; (match = tokens.exec(text)); ) {
    const { fence, heading, indent, block, math, image, label, url } = match.groups;
    if (fence) {
      const close = new RegExp('^[ \\t]*' + fence[0] + '{' + fence.length + ',}[ \\t]*$', 'gm');
      close.lastIndex = tokens.lastIndex;
      if (!close.test(text)) break;
      tokens.lastIndex = close.lastIndex;
      continue;
    }
    let replacement;
    const file = url && refs.find(ref => ref.url === url && (ref.path || ref.failed));
    if (file) replacement = fileLink(file);
    else if (heading && shiftHeadings) replacement = indent + '#'.repeat(Math.min(6, heading.length + 2));
    else if (block !== undefined) replacement = '$$' + block + '$$';
    else if (math !== undefined) replacement = '$' + math + '$';
    else if (label && !image && Array.from(label).length > 120) replacement = label + ' [来源](' + url + ')';
    else continue;
    out += text.slice(cursor, match.index) + replacement;
    cursor = tokens.lastIndex;
  }
  return out + text.slice(cursor);
}

export function filename(conv, format, opts = {}) {
  const title = Array.from(conv.title.replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim())
    .slice(0, 48).join('').replace(/[. ]+$/, '');
  const range = opts.roundRange ?? conv.roundRange;
  const requested = opts.startRound !== undefined || opts.endRound !== undefined || opts.roundRange || conv.rangeRequested;
  const start = opts.startRound ?? range?.start ?? 1;
  const end = opts.endRound ?? range?.end ?? roundCount(conv.messages);
  return [conv.platform, title, conv.id.slice(0, 24), conv.filtered && !conv.selection && '已筛选', diagnostics(conv).partial && '待核对',
    conv.branches && '全分支', conv.lineage?.length > 1 && '含上游' + (conv.lineage.length-1) + '层',
    requested && 'R' + start + '-' + end, (opts.assistantOnly ?? conv.assistantOnly) && '仅助手',
    conv.selection && '精选' + conv.messages.length + '条'].filter(Boolean).join('-') + '.' + format;
}

export function branchHeading(b) {
  return '分支 ' + String(b.index).padStart(2, '0') +
    (b.isCurrent ? '（当前）' : '（第 ' + b.forkIndex + ' 条分叉）');
}

function frontmatter(conv) {
  // JSON double-quoted scalars are YAML-safe, including quotes, slashes and newlines.
  const quote = value => JSON.stringify(value).replace(/[\x7f-\x9f\u2028\u2029]/g,
    c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  return ['---', 'title: ' + quote(conv.title), 'source: ' + quote(conv.url), 'platform: ' + conv.platform,
    'conversation_id: ' + quote(conv.id), 'exported_at: ' + quote(conv.exportedAt),
    'messages: ' + conv.messages.length, 'tags:', '  - ai-chat', '  - ' + conv.platform, '---', '', ''].join('\n');
}

export function toMarkdown(conv, { includeThinking = false, indexed = false, preset = 'standard' } = {}) {
  validate(conv);
  if (!['standard', 'obsidian', 'notion'].includes(preset)) throw Error('未知的 Markdown 预设。');
  if (preset === 'notion') indexed = false;
  const label = (s) => s.replace(/\s+/g, ' ').replace(/</g, '&lt;').trim();
  let md = (preset === 'obsidian' ? frontmatter(conv) : '') +
    '# ' + label(conv.title) + '\n\n[原会话](' + conv.url + ') · ' + conv.platform +
    ' · 导出时间 ' + conv.exportedAt + ' · 来源 ' + conv.source +
    (conv.branches ? ' · 当前分支共 ' : ' · 共 ') + conv.messages.length + ' 条\n';
  if (conv.selection || conv.rangeRequested || conv.assistantOnly) md += '\n' + scopeLabel(conv) + '\n';
  const { issues, notes, partial } = diagnostics(conv);
  if (partial || notes.length) md += '\n> ' + (partial ? '导出完成（需核对）' : '导出完成（完整）') + '\n';
  for (const issue of issues) md += '> 需核对 · ' + label(issue) + '\n';
  for (const note of notes) md += '> 说明 · ' + label(note) + '\n';
  for (const a of conv.panelAssets || []) md += '\n[Canvas · ' + label(a.name) + '](' + a.path + ')\n';

  if (conv.branchLabel) md += '\n**所选分支** ' + label(conv.branchLabel) + '\n';
  if (conv.lineage?.length > 1) {
    md += '\n## 上游追溯路径\n\n' + conv.lineage.map(layer =>
      label(layer.title) + '（' + layer.messageCount + ' 条）').join(' → ') + '\n';
  }

  if (downloadSummary(conv)) md += '\n> ' + downloadSummary(conv) + '\n';
  const files = fileOverview(conv);
  if (files.length) {
    md += '\n## 会话文件与附件总览\n\n| 文件名 | 所属消息 | 链接 |\n| --- | --- | --- |\n';
    for (const file of files) md += '| ' + fileLabel(file.name) + ' | ' + file.numbers + ' | ' + fileLink(file) + ' |\n';
  }

  // The v2 reader accepts one continuous conversation. Never splice alternate replies into it.
  const rows = [];
  function append(messages, primary) {
    for (const [i, m] of messages.entries()) {
      if (m.layerStart) md += '\n## 会话分段 · ' + label(m.layerStart) + '\n';
      md += '\n---\n\n## ' + String(m.originalNumber ?? i + 1).padStart(3, '0') + ' · ' +
        (m.role === 'user' ? '用户' : '助手') + '\n\n';
      const parts = [];
      if (includeThinking && m.thinking) {
        const heading = preset === 'obsidian' ? '> [!note]- 思考过程' : '> **思考过程**';
        parts.push(heading + '\n> ' + formatBody(m.thinking, true).replace(/\n/g, '\n> '));
      }
      const refs = m.fileRefs || [];
      if (m.content) parts.push(formatBody(m.content, true, refs));
      for (const ref of refs) {
        if (!ref.url || !m.content.includes('](' + ref.url + ')')) parts.push(fileLink(ref));
      }
      for (const name of m.attachments || []) {
        if (!refs.some(ref => ref.name === name)) parts.push('〔附件〕 ' + label(name));
      }
      for (const asset of m.assets || []) {
        if (!asset.image && refs.some(ref => ref.path === asset.path)) continue;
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
    const index = { v: 2, id: conv.id, size: md.length, partial: partial || !!conv.filtered, issues: issues.length, rows };
    if (conv.selection?.preserveOriginalNumbers) index.numbers = conv.messages.map(m => m.originalNumber);
    if (conv.lineage?.length > 1) index.source = 'trace';
    md += '<!-- ThreadPick ' + JSON.stringify(index) + ' -->\n';
  }
  return md;
}
