// Runs only during an explicit trace, in the extension's isolated world.
// Keep ephemeral URLs here. The controller receives bytes and labels only.
(() => {
  const job = globalThis.threadPickTraceData;
  if (!job) return;
  const items = new Map(),
    math = new Map(),
    origin = location.origin;
  const MiB = 1024 * 1024,
    abort = new AbortController();
  const hidden =
    'nav,aside,header,footer,pre,code,[hidden],[aria-hidden="true"],[role="toolbar"],.sr-only,[data-message-author-role="tool"],[data-message-author-role="system"]';
  const fileElement = 'a[href],a[download],button,[data-testid*="file"],[data-testid*="attachment"],img';
  const active = () =>
    job === globalThis.threadPickTraceData && location.pathname === job.here && !abort.signal.aborted;
  const compact = (s) =>
    String(s || '')
      .replace(/\s+/g, ' ')
      .trim();
  const labelOf = (e) =>
    compact(
      e.getAttribute('download') ||
        e.getAttribute('aria-label') ||
        e.getAttribute('alt') ||
        e.textContent,
    );
  const suffix = /[\w\u0080-\uffff-]\.[a-z0-9]{1,10}\s*$/i;
  const reference =
    /^\/(?:backend-api\/(?:estuary\/content|files\/(?:content|[\w-]+\/(?:content|download)))|files\/[\w-]+\/(?:download|content))\/?$/;
  function source(raw) {
    let u;
    try {
      if (raw) u = new URL(raw, location.href);
    } catch {}
    const blob = u?.protocol === 'blob:' && u.origin === origin;
    const local = u?.origin === origin && reference.test(u.pathname);
    const hosted = u?.protocol === 'https:' && !u.port && /(^|\.)oaiusercontent\.com$/.test(u.hostname);
    const canRead = (local || blob || hosted) && !u.username && !u.password;
    return { u, local, blob, hosted, canRead };
  }
  function classify(el) {
    const image = el.localName === 'img',
      raw = image ? el.currentSrc || el.src : el.getAttribute('href');
    const { u, local, blob, hosted, canRead } = source(raw);
    const label = labelOf(el);
    const explicit = el.hasAttribute('download') || /^(?:下载|download)(?:\s|文件|原文|$)/i.test(label);
    const sandbox = u?.protocol === 'sandbox:' && u.pathname.startsWith('/mnt/data/');
    const library = u?.origin === origin && u.pathname === '/library' && u.searchParams.has('file_id');
    const card = el.matches('[data-testid*="file"],[data-testid*="attachment"]');
    if (image && !local && !hosted && !blob) return;
    if (
      !image &&
      !(explicit || sandbox || local || library || hosted || blob || (card && suffix.test(label)))
    )
      return;
    if (
      !image &&
      !raw &&
      !suffix.test(label) &&
      !card &&
      !el.closest('[data-testid*="file"],[data-testid*="attachment"]')
    )
      return;
    let name = label.replace(/^(?:下载|download)\s*/i, '').trim();
    if (!suffix.test(name) && u && suffix.test(u.pathname)) {
      try {
        name = decodeURIComponent(u.pathname.split('/').pop());
      } catch {}
    }
    if (!name || name.includes('://')) name = image ? 'image' : 'attachment';
    return {
      name: name.slice(0, 220),
      url: canRead ? u.href : null,
      reference: sandbox ? 'sandbox:' + u.pathname : undefined,
      local: !!local,
      image,
      state: canRead ? 'pending' : sandbox ? 'sandbox_only' : raw ? 'unsupported_link' : 'button_only',
    };
  }
  function inspect(el, role, _text, { mid } = {}) {
    if (!active() || el.closest(hidden)) return;
    const nodes = [...(el.matches(fileElement) ? [el] : []), ...el.querySelectorAll(fileElement)];
    let ordinal = 0;
    for (const node of nodes) {
      if (node.closest(hidden) || !node.getClientRects().length)
        continue;
      const f = classify(node);
      if (!f) continue;
      const k = JSON.stringify([role, mid, ++ordinal, f.reference || f.url, f.name]);
      if (!items.has(k)) {
        if (items.size >= 2000) {
          job.mediaCapped = true;
          continue;
        }
        items.set(k, { ...f, mid, role, ordinal });
      }
    }
  }
  function collectMath(root, tex) {
    if (math.has(tex) || tex.length > 16000 || math.size >= 10000) return;
    const tree = root.matches('math') ? root : root.querySelector('math');
    if (!tree) return;
    let count = 0;
    function read(node, depth) {
      if (depth > 48 || ++count > 3000) throw Error();
      if (node.nodeType === 3) return node.data;
      const name = node.localName;
      if (
        !/^(?:math|semantics|mrow|mi|mo|mn|ms|mtext|mfrac|mroot|msqrt|msub|msup|msubsup|mover|munder|munderover|mtable|mtr|mtd|mspace|mpadded|mstyle|mphantom|mmultiscripts|mprescripts|none)$/.test(
          name,
        )
      )
        throw Error();
      return [
        name,
        ...Array.from(node.childNodes)
          .filter(
            (n) =>
              n.nodeType === 3 ||
              (n.nodeType === 1 && !['annotation', 'annotation-xml'].includes(n.localName)),
          )
          .map((n) => read(n, depth + 1)),
      ];
    }
    try {
      math.set(tex, read(tree, 0));
    } catch {
      /* Markdown always retains the TeX source. */
    }
  }
  async function download(f, limit) {
    const response = await fetch(f.url, {
      method: 'GET',
      credentials: f.local ? 'same-origin' : 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30000)]),
    });
    if (response.status !== 200 || !response.body) return { state: 'http_' + response.status };
    const mime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const size = Number(response.headers.get('content-length') || -1);
    if (size > limit) {
      await response.body.cancel();
      return { state: 'size_limit' };
    }
    const reader = response.body.getReader(),
      chunks = [];
    let n = 0;
    try {
      while (true) {
        if (!active()) throw Error();
        const { done, value } = await reader.read();
        if (done) break;
        n += value.byteLength;
        if (n > limit) return { state: 'size_limit' };
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    if (!n || (size >= 0 && !response.headers.has('content-encoding') && size !== n))
      return { state: 'incomplete' };
    const bytes = new Uint8Array(n);
    let pos = 0;
    for (const part of chunks) {
      bytes.set(part, pos);
      pos += part.length;
    }
    const head = new TextDecoder().decode(bytes.subarray(0, 8192)).trimStart();
    if (/^(?:text\/html|application\/xhtml\+xml)$/.test(mime) ||
        /<(?:!doctype\s+html|html|head|body|form|meta|script)\b/i.test(head))
      return { state: 'unexpected_html' };
    if (mime.includes('json') || /^[{\[]/.test(head) || /\.json$/i.test(f.name)) {
      try {
        const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        if (data && typeof data === 'object' &&
            (['error','errors','detail','download_url','redirect','login_url'].some(k => Object.hasOwn(data, k)) ||
             data.success === false || data.ok === false || Number(data.status ?? data.code) >= 400 ||
             /error|unauthori[sz]ed|forbidden|expired|not found|log.?in/i.test(data.message || data.status)))
          return { state: 'unexpected_json' };
      } catch {
        if (mime.includes('json') || /\.json$/i.test(f.name)) return { state: 'unexpected_json' };
      }
    }
    if (/\.pdf$/i.test(f.name) && !head.startsWith('%PDF-')) return { state: 'unexpected_format' };
    if (/\.(?:zip|xlsx|docx|pptx)$/i.test(f.name) && !head.startsWith('PK'))
      return { state: 'unexpected_format' };
    if (f.image && !mime.startsWith('image/')) return { state: 'unexpected_format' };
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const sha256 = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    const slot = job.payloads.push(bytes) - 1;
    const ext = {
      'image/png': '.png',
      'image/jpeg': '.jpg',
      'image/webp': '.webp',
      'application/pdf': '.pdf',
      'application/zip': '.zip',
    }[mime];
    return {
      state: 'saved',
      slot,
      sha256,
      size: n,
      name: !suffix.test(f.name) && ext ? f.name + ext : f.name,
    };
  }
  let remaining = Math.min(160 * MiB, job.remaining ?? 160 * MiB), structuredCount = 0;
  async function save(file) {
    if (!active()) return { state: 'unavailable' };
    if (!remaining) return { state: 'size_limit' };
    try {
      const saved = await download(file, Math.min(64 * MiB, remaining));
      remaining -= saved.size || 0;
      return saved;
    } catch {
      return { state: 'unavailable' };
    }
  }
  async function structured({ url, name, image }) {
    const { u, canRead, local } = source(url);
    if (!canRead) return { state: 'unsupported_link' };
    if (items.size + ++structuredCount > 2000) return { state: 'count_limit' };
    return save({ url: u.href, local, name, image });
  }
  async function finish(rows) {
    job.payloads = [];
    const refs = [],
      indices = new Map();
    rows.forEach((r, i) => {
      if (!r.mid) return;
      if (!indices.has(r.mid)) indices.set(r.mid, []);
      indices.get(r.mid).push(i + 1);
    });
    for (const f of items.values()) {
      if (!active()) break;
      const positions = indices.get(f.mid) || [];
      const meta = { name: f.name, rows: positions, state: f.state, mid: f.mid,
        ordinal: f.ordinal, reference: f.reference };
      if (!positions.length) meta.state = 'unplaced';
      else if (positions.length !== 1 || f.ambiguous || rows[positions[0] - 1].role !== f.role)
        Object.assign(meta, { ambiguous: true, state: 'ambiguous' });
      else if (f.url) Object.assign(meta, await save(f));
      refs.push(meta);
    }
    if (job.mediaCapped) refs.push({ name: '…', rows: [], state: 'count_limit' });
    return { refs, math: [...math] };
  }
  job.media = { inspect, collectMath, finish, structured, stop: () => abort.abort() };
})();
