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
  function classify(el) {
    const image = el.localName === 'img',
      raw = image ? el.currentSrc || el.src : el.getAttribute('href');
    let u;
    try {
      if (raw) u = new URL(raw, location.href);
    } catch {}
    const blob = u?.protocol === 'blob:' && u.origin === origin;
    const local = u?.origin === origin && reference.test(u.pathname);
    const hosted = u?.protocol === 'https:' && !u.port && /(^|\.)oaiusercontent\.com$/.test(u.hostname);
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
    const canRead = (local || blob || hosted) && !u.username && !u.password;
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
      local: !!local,
      image,
      state: canRead ? 'pending' : sandbox ? 'sandbox_only' : raw ? 'unsupported_link' : 'button_only',
    };
  }
  function inspect(el, role, text) {
    if (!active() || role === 'user' || el.closest(hidden)) return;
    const nodes = [...(el.matches(fileElement) ? [el] : []), ...el.querySelectorAll(fileElement)];
    for (const node of nodes) {
      if (node.closest(hidden + ', [data-message-author-role="user"]') || !node.getClientRects().length)
        continue;
      const f = classify(node);
      if (!f) continue;
      const k = f.url || JSON.stringify([f.name, text]);
      if (!items.has(k)) {
        if (items.size >= 2000) {
          job.mediaCapped = true;
          continue;
        }
        items.set(k, { ...f, anchors: new Set() });
      }
      items.get(k).anchors.add(text);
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
    const head = new TextDecoder().decode(bytes.subarray(0, 512)).trimStart();
    if ((mime === 'text/html' || /^<(?:!doctype\s+html|html)/i.test(head)) && !/\.html?$/i.test(f.name))
      return { state: 'unexpected_html' };
    if (
      mime === 'application/json' &&
      !/\.jsonl?$/i.test(f.name) &&
      /^\{\s*"(?:error|detail|download_url)"/.test(head)
    )
      return { state: 'unexpected_json' };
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
  async function finish(rows) {
    job.payloads = [];
    const refs = [],
      indices = new Map();
    rows.forEach((r, i) => {
      if (!indices.has(r.text)) indices.set(r.text, []);
      indices.get(r.text).push(i + 1);
    });
    let remaining = Math.min(160 * MiB, job.remaining ?? 160 * MiB);
    for (const f of items.values()) {
      if (!active()) break;
      const positions = [...new Set([...f.anchors].flatMap((t) => indices.get(t) || []))];
      const meta = { name: f.name, rows: positions, state: f.state };
      if (positions.length > 1) meta.ambiguous = true;
      if (!positions.length) meta.state = 'unplaced';
      else if (f.url) {
        try {
          const saved = remaining
            ? await download(f, Math.min(64 * MiB, remaining))
            : { state: 'size_limit' };
          remaining -= saved.size || 0;
          Object.assign(meta, saved);
        } catch {
          meta.state = 'unavailable';
        }
      }
      refs.push(meta);
    }
    if (job.mediaCapped) refs.push({ name: '…', rows: [], state: 'count_limit' });
    return { refs, math: [...math] };
  }
  job.media = { inspect, collectMath, finish, stop: () => abort.abort() };
})();
