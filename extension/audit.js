// Isolated content-script world. No fetch, page storage or host permissions.
(() => {
  'use strict';
  const CHUNK = 512 * 1024;
  function request(op, url, jobId, payload) {
    return new Promise((resolve, reject) => {
      const port = chrome.runtime.connect({ name: 'threadpick-audit-v1' });
      const parts = [];
      let done = false;
      function finish(error, value) {
        if (done) return;
        done = true;
        port.disconnect();
        if (error) reject(Error(error));
        else resolve(value);
      }
      port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError;
        if (!done) {
          done = true;
          reject(Error('扩展存储连接中断，请重新打开扩展。'));
        }
      });
      port.onMessage.addListener((msg) => {
        if (msg.error) {
          finish(
            msg.error === 'occupied'
              ? '已有验收断点，请先继续或清除。'
              : msg.error === 'missing'
                ? '验收断点已失效，请重新开始。'
                : '扩展本地存储失败，请检查可用空间。',
          );
        } else if (typeof msg.part === 'string') parts.push(msg.part);
        else finish(null, msg.end ? parts.join('') : msg.result);
      });
      try {
        if (payload) {
          if (payload.length > 128 * 1024 * 1024) throw Error();
          for (let i = 0; i < payload.length; i += CHUNK)
            port.postMessage({ op: 'part', url, data: payload.slice(i, i + CHUNK) });
        }
        port.postMessage({ op, url, jobId });
      } catch {
        finish('未能写入完整验收断点，请检查文件大小及存储空间。');
      }
    });
  }

  function stats(report) {
    const r = report.rows;
    return {
      total: r.length,
      users: r.filter((v) => v.role === 'user').length,
      assistants: r.filter((v) => v.role === 'assistant').length,
      unknown: r.filter((v) => !v.role).length,
      empty: r.filter((v) => !v.text).length,
      missingId: r.filter((v) => !v.mid).length,
      conflicts: r.filter((v) => v.conflict).length,
      contiguous: report.contiguous,
      warnings: report.findings.length,
      forward: report.counts[0],
      reverse: report.counts[1],
      repairPositions: report.tries,
    };
  }
  // Persist only data needed for comparing against a new scanner instance.
  function snapshot(report) {
    return {
      stats: stats(report),
      rows: report.rows.map(({ mid, uid, num, role, text, ratio }) => ({
        mid: mid || '',
        uid,
        num,
        role,
        text,
        ratio,
      })),
    };
  }
  function validateSnapshot(value) {
    const reject = () => {
      throw Error('首次扫描记录损坏，请清除验收断点后重试。');
    };
    if (!Array.isArray(value?.rows) || !value.rows.length || value.rows.length !== value.stats?.total)
      reject();
    for (const row of value.rows) {
      if (
        typeof row?.mid !== 'string' ||
        typeof row.text !== 'string' ||
        !['user', 'assistant', ''].includes(row.role) ||
        !Number.isFinite(row.ratio) ||
        (row.num !== null && !Number.isInteger(row.num))
      )
        reject();
    }
    // Rebuild the allowed fields. Never echo arbitrary properties from stored data in the report.
    const safe = {};
    const shape = stats({ rows: [], counts: [0, 0], findings: [], contiguous: false, tries: 0 });
    for (const [key, example] of Object.entries(shape)) {
      const n = value.stats[key];
      if (typeof example === 'boolean' ? typeof n !== 'boolean' : !Number.isSafeInteger(n) || n < 0)
        reject();
      safe[key] = n;
    }
    return { rows: value.rows, stats: safe };
  }
  const same = (a, b) =>
    !!a && !!b && a.role === b.role && a.text === b.text && (a.mid || '') === (b.mid || '');
  function prefix(seed, rows) {
    return seed.length > 0 && seed.length < rows.length && seed.every((v, i) => same(v, rows[i]));
  }
  function diff(a, b) {
    const out = {
      firstOnly: [],
      secondOnly: [],
      changed: [],
      reordered: [],
      renumbered: [],
      duplicatesA: [],
      duplicatesB: [],
      weak: [],
      matched: 0,
    };
    const index = new Map(),
      seen = new Set(),
      used = new Set(),
      targets = [];
    b.forEach((v, i) => {
      if (!v.mid) return;
      if (index.has(v.mid)) out.duplicatesB.push(i + 1);
      else index.set(v.mid, i);
    });
    let latest = -1;
    a.forEach((row, i) => {
      if (row.mid && seen.has(row.mid)) out.duplicatesA.push(i + 1);
      if (row.mid) seen.add(row.mid);
      let j = index.get(row.mid);
      // Without a stable ID equality is positional, never proof of message identity.
      if (!row.mid && same(row, b[i])) {
        j = i;
        out.weak.push(i + 1);
      }
      if (j === undefined || used.has(j)) {
        out.firstOnly.push(i + 1);
        targets.push(row);
        return;
      }
      used.add(j);
      if (row.mid) out.matched++;
      if (j < latest) {
        out.reordered.push(i + 1);
        targets.push(row, b[j]);
      }
      latest = Math.max(latest, j);
      if (row.num !== b[j].num) {
        out.renumbered.push(i + 1);
        targets.push(row, b[j]);
      }
      if (!same(row, b[j])) {
        out.changed.push(i + 1);
        targets.push(row, b[j]);
      }
    });
    b.forEach((row, j) => {
      if (!used.has(j)) {
        out.secondOnly.push(j + 1);
        targets.push(row);
      }
    });
    out.equal = a.length === b.length && a.every((r, i) => same(r, b[i]));
    out.strong =
      out.equal &&
      !out.renumbered.length &&
      !out.weak.length &&
      !out.duplicatesA.length &&
      !out.duplicatesB.length;
    return { out, targets };
  }

  // Only fresh observations can fill gaps. A historical row is never inserted by itself.
  function repair(a, b, observations) {
    const byNum = new Map(),
      byId = new Map(),
      ambiguous = new Set();
    const first = new Map(a.filter((r) => r.mid).map((r) => [r.mid, r]));
    for (const v of observations) {
      if (!v.mid || !v.text || !v.explicit || !Number.isInteger(v.num) || v.flags.length || v.conflict)
        continue;
      if (byNum.has(v.num) && !same(v, byNum.get(v.num))) ambiguous.add(v.num);
      if (byId.has(v.mid) && byId.get(v.mid) !== v.num) {
        ambiguous.add(byId.get(v.mid));
        ambiguous.add(v.num);
      }
      byNum.set(v.num, v);
      byId.set(v.mid, v.num);
    }
    const existing = new Set(b.map((v) => v.mid)),
      rows = [],
      added = [],
      extended = [];
    const confirmed = (v) => v.mid && !ambiguous.has(v.num) && same(v, byNum.get(v.num));
    const ordered = b.every((v, i) => Number.isInteger(v.num) && (!i || b[i - 1].num < v.num));
    for (const [i, current] of b.entries()) {
      const prev = b[i - 1];
      if (
        ordered &&
        i &&
        current.num - prev.num > 1 &&
        current.num - prev.num <= byNum.size &&
        confirmed(prev) &&
        confirmed(current) &&
        same(first.get(prev.mid), prev) &&
        same(first.get(current.mid), current) &&
        first.get(prev.mid).num === prev.num &&
        first.get(current.mid).num === current.num
      ) {
        const missing = [];
        for (let n = prev.num + 1; n < current.num; n++) {
          const v = byNum.get(n);
          if (
            !v ||
            ambiguous.has(n) ||
            existing.has(v.mid) ||
            !same(v, first.get(v.mid)) ||
            first.get(v.mid).num !== n
          )
            break;
          missing.push(v);
        }
        if (missing.length === current.num - prev.num - 1) {
          for (const v of missing) {
            rows.push(v);
            added.push(rows.length);
            existing.add(v.mid);
          }
        }
      }
      const live = byNum.get(current.num);
      if (
        current.mid &&
        !current.conflict &&
        live &&
        current.mid === live.mid &&
        live.role === current.role &&
        !ambiguous.has(current.num) &&
        same(live, first.get(current.mid)) &&
        first.get(current.mid).num === current.num &&
        live.text.length > current.text.length &&
        live.text.startsWith(current.text)
      ) {
        rows.push(live);
        extended.push(rows.length);
      } else rows.push({ ...current });
    }
    return { rows, added, extended };
  }

  // Read the actual generated index back before packaging. No second copy of the transcript in the report.
  function checkOutput(markdown, id, rows, partial = false) {
    const invalid = () => {
      throw Error('Markdown 回读校验失败，未生成验收包。请保留断点并重试。');
    };
    const start = markdown.lastIndexOf('\n<!-- ThreadPick ') + 1;
    if (!start || !markdown.endsWith(' -->\n')) invalid();
    const index = JSON.parse(markdown.slice(start + '<!-- ThreadPick '.length, -5));
    if (
      index.id !== id ||
      index.v !== 2 ||
      index.partial !== partial ||
      index.size !== start ||
      index.rows?.length !== rows.length
    )
      invalid();
    let end = 0;
    for (const [i, row] of rows.entries()) {
      const [pos, length, role, mid] = index.rows[i];
      const body = row.text || '〔未读取到该区块的正文〕';
      const expectedId = /^[a-zA-Z0-9_-]{1,150}$/.test(row.mid || '') ? row.mid : '';
      if (
        !Number.isSafeInteger(pos) ||
        pos <= end ||
        length !== body.length ||
        pos + length >= start ||
        markdown[pos + length] !== '\n' ||
        markdown.slice(pos, pos + length) !== body ||
        mid !== expectedId ||
        role !== (row.role || '')
      )
        invalid();
      end = pos + length;
    }
    return index.rows.length;
  }
  // A detached text block is only a candidate. Never open links from a file
  // or from a message. Live scans require a trusted banner or user confirmation.
  function sourceCandidate(row) {
    if (row.role || row.mid || row.text?.length > 1800) return null;
    return row.text?.trim().match(/^(?:接续自|分支自|从以下对话分支|Branched from|Continued from)\s*\[[^\n]{1,500}\]\(https:\/\/chatgpt\.com\/(?:[\w-]+\/)*c\/([\w-]{1,150})\/?(?:[?#][^)\s]*)?\)$/i)?.[1] || null;
  }
  // These are textual clues, never evidence that an entire reply is present.
  function coverage(rows, focus = []) {
    const unanswered = [], interrupted = [], placement = [], sourceRows = [];
    const hits = new Map(),
      mentions = new Set(),
      prompts = [],
      degraded = [],
      warnings = [];
    let inline = 0, display = 0;
    const occurrences = new Map(), headings = new Map(), formulaPositions = [];
    const equation = /^(?:\${1,2}|\\[\[(]|\\(?:begin|frac|sum|sqrt)\b|.{1,90}[=≈≡≤≥∑])/;
    const heading = /^(?:#{1,6}\s+)?(?:\*\*)?(?:第\s*(\d{1,5})\s*轮|R(\d{1,5})(?!\d))(?:\*\*)?\s*(?:隔离)?(?:研究|实验|验证)?(?:补充)?\s*(?:已经|已)?完成(?=$|代码实现|历史回放|[，。！：:,.!\s*])/i;
    for (const [i, row] of rows.entries()) {
      if (row.role === 'user' && rows[i+1]?.role === 'user') unanswered.push(i+1);
      if (row.role !== 'user' && /^(?:本轮对话已中断|本条消息已中断|回复已中断|This response was interrupted)/i.test(row.text?.trim())) interrupted.push(i+1);
      if (row.flags?.some(f=>f.includes('公式节点未能定位'))) placement.push(i+1);
      if (sourceCandidate(row)) sourceRows.push(i+1);
      let fence = '', math = '', broken = false, chunks = [];
      const lines = [], counts = {row:i+1,inline:0,display:0};
      function record(value, type) {
        const key = value.trim();
        if (!key) { broken = true; return; }
        counts[type]++;
        // A variable mentioned twice in prose is not a duplicated equation.
        if (type === 'inline' && !/[=≈≡≤≥∑]|\\(?:frac|sum|int|sqrt)\b/.test(key)) return;
        if (!occurrences.has(key)) occurrences.set(key, []);
        occurrences.get(key).push(i+1);
      }
      for (const raw of (row.text || '').split('\n')) {
        const line = raw.trim();
        if (!line) continue;
        if (fence) {
          if (line.startsWith(fence) && !line.slice(fence.length).replaceAll(fence[0], '').trim())
            fence = '';
          continue;
        }
        const start = line.match(/^(\x60{3,}|~{3,})/);
        if (math && (start || heading.test(line))) {
          broken = true;
          math = '';
          chunks = [];
        }
        if (start) {
          fence = start[1];
          lines.push('code');
          continue;
        }
        if (!math) lines.push(line);
        const clean = line.replace(/\x60[^\x60]*\x60/g, '');
        let offset = 0, readable = '';
        // Tokenize one line at a time. A broken block must not swallow the next round.
        for (const m of clean.matchAll(/(?<!\\)(\$\$|\\\[|\\\]|\\\(|\\\)|\$)/g)) {
          const token = m[0], part = clean.slice(offset,m.index);
          if (math) {
            if (token !== math) continue;
            chunks.push(part);
            record(chunks.join(''), math === '$' || math === '\\)' ? 'inline' : 'display');
            chunks = [];
            math = '';
          } else {
            readable += part + ' ';
            if (token === '\\]' || token === '\\)') broken = true;
            else math = token === '\\[' ? '\\]' : token === '\\(' ? '\\)' : token;
          }
          offset = m.index + token.length;
        }
        if (math === '$' || math === '\\)') {
          const rest = clean.slice(offset);
          // A bare currency amount does not imply a broken formula.
          if (math === '\\)' || /[=^_]|\\[a-z]/i.test(rest)) broken = true;
          readable += rest;
          math = '';
        } else if (math) chunks.push(clean.slice(offset), '\n');
        else readable += clean.slice(offset);
        if (row.role === 'user') continue;
        for (const m of readable.matchAll(/第\s*(\d{1,5})\s*轮|\bR(\d{1,5})(?!\d)/gi))
          mentions.add(Number(m[1] || m[2]));
        const m = readable.match(heading);
        if (m && row.role === 'assistant') {
          const n = Number(m[1] || m[2]);
          if (!hits.has(n)) hits.set(n, new Set());
          hits.get(n).add(i + 1);
          headings.set(n, (headings.get(n) || 0) + 1);
        }
      }
      inline += counts.inline;
      display += counts.display;
      if (counts.inline || counts.display) formulaPositions.push(counts);
      if (
        broken || math ||
        row.flags?.some((f) => f.includes('公式缺少')) ||
        row.text?.includes('〔公式缺少 TeX 原文〕')
      )
        degraded.push(i + 1);
      if (
        row.role !== 'user' &&
        lines.some((line, j) => {
          if (!/(?:目标函数|定义为|表示为|公式(?:为|如下)?|计算式为)[：:](?:\*\*)?$/.test(line))
            return false;
          const next =
            lines[j + 1] ??
            (rows[i + 1]?.role === 'assistant' && !row.mid ? rows[i + 1].text.trim() : '');
          return !equation.test(next);
        })
      )
        prompts.push(i + 1);
    }
    const completed = [...hits.keys()].sort((a, b) => a - b),
      gaps = [],
      wide = [];
    for (let i = 1; i < completed.length; i++) {
      const a = completed[i - 1],
        b = completed[i];
      if (b - a > 101) wide.push([a, b]);
      else for (let n = a + 1; n < b; n++) gaps.push(n);
    }
    const brief = (xs) => xs.slice(0, 20).join('、') + (xs.length > 20 ? ' 等' : '');
    const duplicateRounds = completed.filter(n=>headings.get(n)>1).map(round=>({
      round, rows:[...hits.get(round)], count:headings.get(round)
    }));
    const repeatedFormulas = [...occurrences.values()].filter(group=>group.length>1)
      .map(group=>({rows:[...new Set(group)],count:group.length}));
    if (duplicateRounds.length) warnings.push('完成段标题重复，待核对轮次 ' + brief(duplicateRounds.map(r=>r.round)) + '。');
    if (repeatedFormulas.length) warnings.push('相同算式多次出现，可能为正常引用，区块 ' + brief([...new Set(repeatedFormulas.flatMap(f=>f.rows))]) + '。');
    const missing = focus.filter((n) => !hits.has(n));
    const headingOnly = focus.filter(n => hits.has(n) && [...hits.get(n)].every(index => {
      const lines = rows[index - 1].text.split(/\r?\n/).map(line => line.trim());
      const start = lines.findIndex(line => {
        const match = line.match(heading);
        return match && Number(match[1] || match[2]) === n;
      });
      for (const line of lines.slice(start + 1)) {
        if (heading.test(line)) break;
        if (/[\p{L}\p{N}]/u.test(line)) return false;
      }
      return true;
    }));
    if (headingOnly.length) warnings.push('仅检测到完成标题，缺少可核对的正文，轮次 ' + brief(headingOnly) + '。');
    if (placement.length) warnings.push('公式节点位置待复核，区块 ' + brief(placement) + '。');
    if (unanswered.length) warnings.push('相邻用户消息之间未见回复，前一条在区块 ' + brief(unanswered) + '。');
    if (interrupted.length) warnings.push('检测到回复中断提示，区块 ' + brief(interrupted) + '。');
    if (sourceRows.length) warnings.push('有独立接续标记留在正文，需核对上游，区块 ' + brief(sourceRows) + '。');
    if (gaps.length) warnings.push('未识别到连续的完成段，待核对轮次 ' + brief(gaps) + '。');
    if (wide.length) warnings.push('完成段编号跨度过大，请复核。');
    if (missing.length) warnings.push('指定轮次未找到完成段 ' + brief(missing) + '。');
    if (prompts.length) warnings.push('公式引导语后未识别到算式，区块 ' + brief(prompts) + '。');
    if (degraded.length) warnings.push('公式原文缺失或定界符不完整，区块 ' + brief(degraded) + '。');
    return {
      completed,
      positions: completed.map((n) => ({ round: n, rows: [...hits.get(n)] })),
      gaps,
      wide,
      missing,
      headingOnly,
      mentionedOnly: [...new Set([...gaps, ...focus])].filter((n) => !hits.has(n) && mentions.has(n)),
      duplicateRounds, repeatedFormulas, formulaPositions,
      unanswered, interrupted, placement, sourceRows,
      formulas: { inline, display, prompts, degraded },
      warnings,
    };
  }
  // Write UTF-8 entries as a single ZIP (stored). This avoids a second download prompt.
  const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
    for (let j = 0; j < 8; j++) i = (i >>> 1) ^ (i & 1 ? 0xedb88320 : 0);
    return i >>> 0;
  });
  function archive(md, report, html) {
    return pack([
      ['ThreadPick.html', html],
      ['ThreadPick.md', md],
      ['ThreadPick-audit.json', JSON.stringify(report, null, 2)],
    ]);
  }
  function pack(files) {
    const enc = new TextEncoder(),
      local = [],
      central = [];
    let offset = 0,
      dirSize = 0;
    for (const [file, text] of files) {
      const name = enc.encode(file),
        bytes = text instanceof Uint8Array ? text : enc.encode(text);
      let crc = 0xffffffff;
      for (const n of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ n) & 255];
      const header = new DataView(new ArrayBuffer(30)),
        dir = new DataView(new ArrayBuffer(46));
      header.setUint32(0, 0x04034b50, true);
      header.setUint16(4, 20, true);
      header.setUint16(6, 0x0800, true); // Bit 11: UTF-8 path.
      header.setUint16(12, 0x21, true);
      header.setUint32(14, ~crc, true);
      header.setUint32(18, bytes.length, true);
      header.setUint32(22, bytes.length, true);
      header.setUint16(26, name.length, true);
      dir.setUint32(0, 0x02014b50, true);
      dir.setUint16(4, 20, true);
      // Copy version-needed through name length, including flags at offset +8.
      new Uint8Array(dir.buffer).set(new Uint8Array(header.buffer, 4), 6);
      dir.setUint32(42, offset, true);
      local.push(header, name, bytes);
      central.push(dir, name);
      offset += 30 + name.length + bytes.length;
      dirSize += 46 + name.length;
    }
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, central.length / 2, true);
    end.setUint16(10, central.length / 2, true);
    end.setUint32(12, dirSize, true);
    end.setUint32(16, offset, true);
    return new Blob([...local, ...central, end], { type: 'application/zip' });
  }
  globalThis.threadPickAudit = {
    request,
    stats,
    snapshot,
    validateSnapshot,
    prefix,
    diff,
    repair,
    checkOutput,
    coverage,
    sourceCandidate,
    pack,
    archive,
  };
})();
