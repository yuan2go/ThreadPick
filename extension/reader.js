// The last line is an offset table, never a copy of the bodies. Parse the saved bytes again.
export function readExport(input, id) {
  const md = input.replace(/\r\n?/g, '\n').replace(/\n$/, '');
  const end = md.lastIndexOf('\n') + 1;
  const footer = md.slice(end);
  const invalid = () => {
    throw Error('缺少有效的 ThreadPick 网页索引，文件可能已截断或改动。请用原始网页导出文件。');
  };
  if (!footer.startsWith('<!-- ThreadPick ') || !footer.endsWith(' -->')) invalid();
  let data;
  try {
    data = JSON.parse(footer.slice('<!-- ThreadPick '.length, -4));
  } catch {
    invalid();
  }
  if (
    data?.v !== 2 ||
    data.size !== end ||
    typeof data.partial !== 'boolean' ||
    !Number.isSafeInteger(data.issues) ||
    data.issues < 0 ||
    !Array.isArray(data.rows) ||
    !data.rows.length ||
    data.rows.length > 100000
  )
    invalid();
  if (typeof data.id !== 'string' || !/^[a-zA-Z0-9_-]{1,150}$/.test(data.id)) invalid();
  if (id !== undefined && data.id !== id) throw Error('网页文件与备份的会话 ID 不同，已停止核对。');
  if (data.numbers !== undefined && (!data.partial || !Array.isArray(data.numbers) ||
      data.numbers.length !== data.rows.length || data.numbers.some((n, i) =>
        !Number.isSafeInteger(n) || n <= (data.numbers[i - 1] ?? 0)))) invalid();
  let previous = 0;
  const rows = data.rows.map((entry, i) => {
    if (!Array.isArray(entry) || entry.length !== 4) invalid();
    const [pos, len, role, mid] = entry;
    if (
      !Number.isSafeInteger(pos) ||
      pos <= previous ||
      !Number.isSafeInteger(len) ||
      len < 1 ||
      pos + len >= end ||
      md[pos + len] !== '\n' ||
      !['user', 'assistant', ''].includes(role) ||
      typeof mid !== 'string' ||
      !/^[a-zA-Z0-9_-]{0,150}$/.test(mid)
    )
      invalid();
    const title =
      '## ' +
      String(data.numbers?.[i] ?? i + 1).padStart(3, '0') +
      ' · ' +
      (role === 'user' ? '用户' : role === 'assistant' ? '助手' : '待核对');
    if (!md.slice(previous, pos).includes('\n' + title)) invalid();
    previous = pos + len;
    return { mid, role, ...(data.numbers && { originalNumber: data.numbers[i] }), text: md.slice(pos, previous) };
  });
  return { ...(['backup','trace'].includes(data.source)?{source:data.source}:{}), id: data.id, rows, partial: data.partial, issues: data.issues };
}
