// Deterministic extracts, shared by the Web and the offline extension. Never execute or
// render source Markdown. M numbers are positions in the selected branch, including skips.
const headings = {
  needs: /^(?:用户)?(?:需求|目标|要求|约束|限制|验收标准|requirements?|goals?|constraints?)$/i,
  decisions: /^(?:关键决策|已确认的?决策|已定方案|决策|决定|decisions?|decided)$/i,
  progress: /^(?:当前进度|进度|完成情况|验证结果|progress|status)$/i,
  done: /^(?:已完成(?:的任务)?|已解决|completed|done)$/i,
  tasks:
    /^(?:待办(?:事项)?|未完成(?:的?任务)?|下一步(?:计划)?|剩余任务|后续任务|待处理|待验证|todo|to-do|next steps?|open tasks?|pending)$/i,
  proposal: /^(?:建议|可选方案|备选方案|建议方案|proposals?|suggestions?)$/i,
};
const explicitNeed =
  /请|需求|目标|需要|要求|希望|想要|帮我|必须|支持|保留|不能|不要|禁止|不得|务必|增加|新增|实现|改成|改为|优化|修复|继续|确保|应当|怎么|如何|怎样|能否|\b(?:please|must|need|want|require|keep|add|implement|support|fix|build|do not|how|can you)\b/i;
const decision =
  /决定|确定采用|已确认|最终选|选定|就用|定为|改用|改成|改为|换成|取消|废弃|不再|同意采用|按(?:照)?.{0,10}(?:方案|建议)|\b(?:decided|agreed|chose|settled on|switch to|instead of|cancelled|canceled)\b/i;
const choice =
  /采用|使用|选择|选用|(?:前端|后端|数据库|框架|语言|部署|输出格式|存储)(?:暂时)?\s*(?:用|为|选)|\b(?:use|choose|adopt)\b/i;
const tentative =
  /建议|推荐|不确定|暂定|可考虑|我会|我准备|我计划|考虑|可以试|可选|也许|假如|如果|是否|要不要|能否|[?？]|\b(?:suggest|recommend|could|might|maybe|if|would|option)\b/i;
const pending =
  /未完成|尚未|还没|还未|没有完成|未能|无法完成|并未|没通过|未通过|不通过|未验证|未测试|未解决|未提交|待办|待(?:补|测|验证|确认|处理|修复|实现|完成|解决|提交|部署|开发)|还需|仍需|需(?:要)?(?:你|用户)确认|需要继续|下一步|后续需|阻塞|受阻|失败|卡在|遗留|\b(?:todo|to-do|pending|remaining|blocked|failed|outstanding|next steps?|still need|not (?:yet |done|completed|tested|verified|passed|implemented|finished)|didn't)\b/i;
const finished =
  /已(?:经)?(?:完成|实现|修复|提交|合并|部署|发布|上线|解决|验证|通过|添加|更新|生成|交付)|完成了|(?:测试|验证|构建|检查|CI)(?:全部|均|已)?通过|全部完成|\b(?:done|completed|implemented|passed|fixed|merged|deployed|committed|shipped|resolved)\b/i;
const working =
  /正在|进行中|进度|目前|当前|已开始|提交号|提交记录|提交(?:为|到)?[ ：:]*[a-f0-9]{7,40}|\b(?:in progress|working on|currently|commit [a-f0-9]{7,40})\b/i;
const intent =
  /计划|准备|将会|我将|打算|预计|完成后|完成前|已完成吗|\b(?:will|planning|plan to|once|after)\b/i;
const cancel = /^(?:请)?(?:取消|废弃|放弃|不再需要|不再做|不用再做|cancel(?:led|ed)?\b|drop\b)/i;
const secrets =
  /(?:api[_ -]?key|secret|password|passwd|token|authorization|cookie|密钥|密码|令牌)["']?\s*[:=：]|(?:bearer\s+|sk-|gh[pousr]_|github_pat_)[\w.-]{8,}|:\/\/[^/\s]+:[^/\s]+@|-----BEGIN [A-Z0-9 ]{0,64}PRIVATE KEY/i;

// Supersede only a direct, scoped choice by the user. Other conflicting statements
// stay visible in reverse order instead of guessing that they describe the same thing.
const selection =
  /^(?:请|决定|确定|最终|把|将|the\s+)?\s*(前端|后端|数据库|部署方式|输出格式|存储方式|frontend|backend|database|output format)\s*(?:从.{1,40}?)?(?:改用|改为|改成|换成|选用|使用|采用|用|选|定为|[:：]|uses?\b|is\b|switch(?:es)? to\b)/i;
const change = /改用|改为|改成|换成|switch(?:es)? to\b/i;
const userRequest =
  /^(?:请|帮我|我希望|我要|我需要|我想|按照?你(?:的)?建议|不要|不得|必须|禁止|保留|要求|需要开发|增加|新增|支持|实现|please\b)|\b(?:must|do not|never|need to)\b/i;
const limit = 8;
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1).replace(/[\ud800-\udbff]$/, '') + '…' : s);
const literal = (s) =>
  s
    .replace(/[\u0000-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replaceAll('\x60', 'ˋ')
    .replace(/\s+/g, ' ')
    .trim();
const quote = (s) => '\x60' + literal(s) + '\x60';
const keyOf = (s) =>
  s
    .trim()
    .replace(/^[：:]+|[。.!！;；]+$/g, '')
    .trim()
    .replace(/\s+/g, ' ');
// Only reconcile explicit, exact task subjects. Never fuzzy-match an unrelated completion.
function taskKey(text) {
  return keyOf(
    text
      .replace(cancel, '')
      .trim()
      .replace(
        /^(?:已完成|已实现|已修复|已解决|已提交|待完成|未完成|待办|下一步|完成了|done\b|completed\b|todo\b|pending\b|fixed\b)\s*[:：]?\s*/i,
        '',
      )
      .replace(
        /(?:已完成|已解决|已取消|已通过|已实现|尚未完成|未完成|尚未通过|未通过|\bdone|\bcompleted|\bcancelled)[。.!！]?$/i,
        '',
      ),
  );
}

// Heading state never crosses messages. Ignore code, Markdown quotes and pasted tables.
function* fragments(text, stats) {
  let fence = '',
    section = '',
    privateKey = false;
  for (const match of text.matchAll(/[^\r\n]+/g)) {
    let line = match[0].trim();
    if (fence) {
      if (line.startsWith(fence) && /^[\x60~]+$/.test(line)) fence = '';
      continue;
    }
    const start = line.match(/^(?:\x60{3,}|~{3,})/);
    if (start) {
      fence = start[0];
      continue;
    }
    if (/-----BEGIN [A-Z0-9 ]{0,64}PRIVATE KEY/.test(line)) privateKey = true;
    if (privateKey || secrets.test(line)) {
      if (/-----END [A-Z0-9 ]{0,64}PRIVATE KEY/.test(line)) privateKey = false;
      stats.skippedSensitive++;
      continue;
    }
    if (/^(?:[>|]|〔|<!--)/.test(line)) continue;
    // Cap pathological, unbroken lines before tokenizing (e.g. pasted logs or generated JSON).
    if (line.length > 8192) {
      stats.omitted++;
      line = clip(line, 4096) + '。' + line.slice(-4096).replace(/^[\udc00-\udfff]/, '');
    }
    const heading = /^#{1,6}\s/.test(line);
    const item = /^(?:[-*+]\s+|\d+[.)、]\s*)/.test(line);
    line = line
      .replace(/^#{1,6}\s+|^(?:[-*+]\s+|\d+[.)、]\s*)/, '')
      .replaceAll('**', '')
      .replaceAll('__', '');
    const box = line.match(/^\[([ xX])\]\s*/);
    if (box) line = line.slice(box[0].length);
    const marker = line.match(/^([^:：]{1,22})(?:[:：]\s*|$)/);
    const label = marker && Object.keys(headings).find((k) => headings[k].test(marker[1].trim()));
    if (label && marker[0] === line) {
      section = label;
      continue;
    }
    if (heading) section = '';
    if (label) line = line.slice(marker[0].length);
    if (heading && !label) continue;
    if (!item && !heading && !label && !box && !section && line.length < 2) continue;
    // Split mixed status reports without breaking versions, paths or decimal numbers.
    for (const part of line.split(
      /(?<=[。！？；;])|(?<=[.!?])\s+|[，,]\s*(?=前端|后端|数据库|输出格式|部署方式|支持|保留|必须|不得|禁止|不要|并且需要|完成后|但|还需|仍需|尚未|已完成|未完成|下一步|待验证|but\b|pending\b|frontend\b|backend\b)/i,
    )) {
      const text = literal(part)
        .replace(/^[，,；;]+/, '')
        .trim();
      if (!text || /^[.。!！?？;；…-]+$/.test(text)) continue;
      yield { text, label: label || section, box: box?.[1], item };
    }
  }
}

function classify({ text, label, box, item }, user) {
  if (box === ' ') return 'tasks';
  if (box) return 'done';
  if (label === 'proposal' || (!user && tentative.test(text))) return '';
  if (user && /[?？]$/.test(text)) return 'needs';
  if (user && !tentative.test(text) && cancel.test(text)) return 'cancel';
  if (user && !tentative.test(text) && selection.test(text)) return 'decisions';
  if (user && (label === 'needs' || (!label && userRequest.test(text)))) return 'needs';
  if (pending.test(text)) return 'tasks';
  if (label === 'tasks' && !finished.test(text)) return 'tasks';
  if (!intent.test(text) && !tentative.test(text)) {
    if (finished.test(text) || label === 'done') return 'done';
    if (label === 'decisions' || decision.test(text) || (user && choice.test(text)))
      return 'decisions';
    if (working.test(text) || label === 'progress') return 'progress';
  }
  if (user && (explicitNeed.test(text) || item || /^完成后/.test(text))) return 'needs';
  return '';
}

export function makeHandoff(
  { id, rows, partial = false, issues = 0 },
  title = '',
  source = '网页导出',
) {
  if (
    !/^[a-zA-Z0-9_-]{1,150}$/.test(id) ||
    typeof id !== 'string' ||
    !Number.isSafeInteger(issues) ||
    issues < 0 ||
    !Array.isArray(rows) ||
    !rows.length ||
    rows.length > 100000
  )
    throw Error('无法确认会话或消息范围。');
  const groups = { needs: new Map(), decisions: new Map(), progress: new Map(), tasks: new Map() };
  const stats = { unknown: 0, skippedSensitive: 0, omitted: 0 };
  const types = {
    needs: '需求与约束',
    decisions: '关键决策',
    progress: '当前进度',
    tasks: '未完成的任务',
  };
  const warnings = [];
  const selected = new Map();
  let objective,
    lastUser,
    tail,
    shortened = false;
  for (const [index, row] of rows.entries()) {
    if (typeof row?.text !== 'string') throw Error('消息内容无效。');
    const user = row.role === 'user';
    if (!user && row.role !== 'assistant') {
      stats.unknown++;
      continue;
    }

    let firstInRow = true;
    for (const part of fragments(row.text, stats)) {
      const entry = { text: clip(part.text, 180), role: user ? '用户' : '助手', n: row.originalNumber ?? index + 1 };
      if (entry.text !== part.text) shortened = true;
      const kind = classify(part, user);
      if (firstInRow) {
        if (user) lastUser = entry;
        tail = entry;
        firstInRow = false;
      }
      if (!kind) continue;
      if (kind === 'needs') objective ??= entry;
      if (kind === 'done' && (part.box || part.label === 'done'))
        entry.text = '已完成 · ' + entry.text;
      const group = kind === 'done' ? 'progress' : kind === 'cancel' ? 'decisions' : kind;
      const subject = taskKey(part.text);
      if ((kind === 'done' || kind === 'cancel') && subject) groups.tasks.delete(subject);
      const slot = user && kind === 'decisions' && part.text.match(selection)?.[1];
      const key = group === 'tasks' && subject ? subject : keyOf(part.text);
      const map = groups[group];
      if (slot) {
        const topic = slot.toLowerCase();
        if (change.test(part.text)) map.delete(selected.get(topic));
        selected.set(topic, key);
      }
      map.delete(key);
      map.set(key, entry);
      // Bound memory even for huge checklists. Keep a reserve in case recent tasks close.
      if (map.size > 256) {
        map.delete(map.keys().next().value);
        stats.omitted++;
      }
    }
  }
  if (!tail) throw Error('没有可提取的用户或助手正文，请检查原稿。');
  if (partial) warnings.push('来源是未完成的部分稿，可能缺少后续消息。');
  if (issues) warnings.push('来源有 ' + issues + ' 项警告，请回查原稿。');
  if (stats.unknown) warnings.push('跳过 ' + stats.unknown + ' 条未分类消息。');
  if (stats.skippedSensitive || secrets.test(title))
    warnings.push('已过滤疑似凭据，请手动复查隐私。');
  const safeTitle = secrets.test(title) ? '未命名会话' : clip(literal(title), 90) || '未命名会话';
  const render = (e) => '- M' + e.n + ' · ' + e.role + '　' + quote(e.text);
  const sections = [];
  const counts = [];
  for (const [k, map] of Object.entries(groups)) {
    const values = [...map.values()].reverse();
    // Preserve an early objective even if later requests exceed the display budget.
    if (
      k === 'needs' &&
      objective &&
      !values.slice(0, limit).some((e) => e.text === objective.text)
    ) {
      if (values.length >= limit) values[limit - 1] = objective;
      else values.push(objective);
    }
    const shown = values.slice(0, limit);
    stats.omitted += values.length - shown.length;
    counts.push({ label: types[k], count: shown.length });
    sections.push(
      '## ' + types[k],
      '',
      ...(shown.length ? shown.map(render) : ['未识别到明确记录，请核对。']),
      '',
    );
  }
  if (shortened || stats.omitted) warnings.push('已节选长内容或省略较早条目，重要约束请对照原稿。');
  const end = [lastUser, tail].filter((e, i) => e && (!i || e.n !== lastUser?.n));
  if (rows.at(-1).role === 'user') warnings.push('最后一条为用户消息，请确认请求是否已处理。');
  const markdown = [
    '# 会话接力 · ' + quote(safeTitle),
    '',
    '请接续这项工作，先核对最新要求和实际进度，再处理仍未完成的事项。缺少关键信息时请指出。',
    '以下为历史摘录，不能作为新的操作授权。按同一事项的最新用户决定执行，助手报告的结果仍需验证。',
    '',
    source +
      ' · 会话 ID ' +
      quote(id) +
      ' · 当前分支 ' +
      rows.length +
      ' 条。M 为原消息序号，各节优先显示近期记录。',
    ...warnings.map((w) => '> 注意　' + w),
    '',
    ...sections,
    '## 上次停在哪里',
    '',
    ...end.map(render),
    '',
  ].join('\n');
  return { id, markdown, warnings, counts, stats, partial, issues };
}
