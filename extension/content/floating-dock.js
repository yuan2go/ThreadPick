// Run in the extension's isolated world. No history patches or page-world message bridge.
(async () => {
  const { identify, PRESET_FEATURES,
    getEntitlementState, canUse, EXPORT_FEATURES, showProBadge } =
    await import(chrome.runtime.getURL('export.js'));
  const storage = chrome.storage.local;
  const host = document.createElement('div');
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = `
    <style>
      :host { all:initial !important; position:fixed !important; right:16px !important; top:50% !important;
        transform:translateY(-50%) !important; z-index:2147483646 !important; }
      [hidden] { display:none !important }
      section { font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
        color-scheme:light dark; --brand:#0D9488; --bg:#fff; --text:#0F172A; --line:#E2E8F0; --soft:#ECFDF5; color:var(--text) }
      @media (prefers-color-scheme:dark) {
        section { --bg:#1E293B; --text:#F8FAFC; --line:#334155; --soft:#064E3B }
      }
      button { display:flex; align-items:center; gap:7px; border:0; background:transparent; color:inherit; cursor:pointer;
        font:inherit; border-radius:9px; width:100%; padding:8px; white-space:nowrap }
      button:hover { background:var(--soft) }
      button:disabled { opacity:.55; cursor:wait }
      #toggle, aside { background:var(--bg); border:1px solid var(--line); box-shadow:0 5px 20px #0f172a20 }
      #toggle { width:auto; padding:6px 12px 6px 6px; border-radius:22px; font-weight:600 }
      aside svg { width:16px; height:16px; fill:none; stroke:currentColor; stroke-width:1.8;
        stroke-linecap:round; stroke-linejoin:round; color:var(--brand) }
      aside small { margin-left:auto; font-size:11px; opacity:.7 }
      #copy { border-top:1px solid var(--line) }
      #toggle:hover { border-color:var(--brand) }
      aside { position:absolute; right:0; top:50%; transform:translateY(-50%); width:205px;
        max-height:85vh; overflow:auto; border-radius:14px; padding:7px }
      b { color:#92400e; background:#fef3c7; border-radius:6px; font-size:10px; padding:1px 5px; margin-left:auto }
      strong { padding:5px 8px; display:flex; justify-content:space-between; align-items:center }
      #close { width:auto; padding:0 6px; font-size:18px }
      #hide { border-top:1px solid var(--line); font-size:12px; opacity:.8 }
      output { display:block; font-size:12px; padding:8px; white-space:pre-line; overflow-wrap:anywhere }
      output:empty { display:none }
    </style>
    <section>
      <button id="toggle" aria-expanded="false">
        <svg width="24" height="24" viewBox="0 0 32 32" aria-hidden="true">
          <defs><linearGradient id="bg" x2="1" y2="1"><stop stop-color="#14B8A6"/><stop offset="1" stop-color="#0F766E"/></linearGradient></defs>
          <rect width="32" height="32" rx="9" fill="url(#bg)"/>
          <path fill="white" d="M10 7h12q4 0 4 4v8q0 4-4 4h-7l-6 4v-4q-3-1-3-4v-8q0-4 4-4Z"/>
          <path stroke="#0D9488" stroke-width="2" stroke-linecap="round" d="M11 13h10m-10 4h6"/>
        </svg>导出
      </button>
      <aside hidden>
        <strong>ThreadPick<button id="close" aria-label="收起">×</button></strong>
        <button id="md"><svg viewBox="0 0 24 24"><path d="M5 2h9l5 5v15H5zM14 2v6h5M9 12h6m-6 4h4"/></svg>导出 Markdown<small>.md</small></button>
        <button id="html"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><ellipse cx="12" cy="12" rx="4" ry="10"/><path d="M2 12h20"/></svg>导出离线网页<small>.html</small></button>
        <button id="pdf"><svg viewBox="0 0 24 24"><path d="M6 8V3h12v5m0 9h4V8H2v9h4m0-4h12v8H6zM18 11h1"/></svg>导出出版级 PDF<b hidden>PRO</b></button>
        <button id="zip"><svg viewBox="0 0 24 24"><path d="M3 4h18v5H3zM5 9v11h14V9m-9 4h4"/></svg>导出完整归档<small>.zip</small><b hidden>PRO</b></button>
        <button id="copy"><svg viewBox="0 0 24 24"><rect x="8" y="8" width="12" height="13" rx="2"/><path d="M15 5V3H4v13h1"/></svg>复制全文<small>标准</small></button>
        <button id="notion"><svg viewBox="0 0 24 24"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 16V8l8 8V8"/></svg>复制全文到 Notion<b hidden>PRO</b></button>
        <output></output>
        <button id="hide">隐藏此悬浮球</button>
      </aside>
    </section>`;

  const el = id => root.getElementById(id);
  for (const key of ['pdf','zip','notion']) {
    el(key).querySelector('b').hidden = !showProBadge(EXPORT_FEATURES[key] || PRESET_FEATURES[key]);
  }
  const menu = root.querySelector('aside');
  const output = root.querySelector('output');
  function expand(open) {
    menu.hidden = !open;
    el('toggle').hidden = open;
    el('toggle').setAttribute('aria-expanded', String(open));
    (open ? el('md') : el('toggle')).focus({ preventScroll: true });
  }
  let enabled = (await storage.get('dockEnabled')).dockEnabled !== false;
  let href;
  function refresh() {
    if (href !== location.href || !enabled) {
      href = location.href;
      output.textContent = '';
      if (!menu.hidden) expand(false);
    }
    if (!enabled || !identify(href)) host.remove();
    else if (!host.isConnected) document.documentElement.append(host);
  }
  refresh();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.dockEnabled) return;
    enabled = changes.dockEnabled.newValue !== false;
    refresh();
  });
  window.addEventListener('popstate', refresh);
  window.addEventListener('pageshow', refresh);
  window.navigation?.addEventListener('currententrychange', refresh);
  // Isolated scripts cannot observe page-world pushState in browsers without Navigation API.
  const poll = setInterval(() => {
    if (!chrome.runtime.id) { host.remove(); clearInterval(poll); }
    else if (href !== location.href) refresh();
  }, 600);

  el('toggle').addEventListener('click', () => {
    refresh();
    if (host.isConnected) expand(true);
  });
  el('close').addEventListener('click', () => expand(false));
  root.addEventListener('keydown', event => { if (event.key === 'Escape') expand(false); });
  el('hide').addEventListener('click', () => storage.set({ dockEnabled: false }));

  async function run(kind) {
    const target = identify(location.href);
    if (!target || location.href !== href) return refresh();
    const initial = href;
    const current = () => initial === location.href && enabled;
    const buttons = menu.querySelectorAll('button:not(#close)');
    buttons.forEach(button => { button.disabled = true; });
    try {
      const prefs = await storage.get(['license','licenseTestMode','thinking']);
      if (!current()) return;
      const state = getEntitlementState({ license: prefs.license, licenseTestMode: prefs.licenseTestMode });
      const format = kind === 'notion' ? 'copy' : kind;
      const preset = kind === 'notion' ? 'notion' : 'standard';
      if (!canUse(EXPORT_FEATURES[format], state) || (kind === 'notion' && !canUse(PRESET_FEATURES.notion, state))) {
        output.textContent = '请在扩展弹窗中点击「升级 Pro」以使用该功能。';
        return;
      }
      const includeThinking = prefs.thinking === true && canUse('include_thinking', state);
      const job = await chrome.runtime.sendMessage({
        type: 'threadpick-dock-export', target, format, requestId: crypto.randomUUID(),
        options: { includeThinking, preset },
      });
      if (!current()) return;
      if (!job || job.error) throw Error(job?.error || '无法启动导出，请刷新会话页面。');
      output.textContent = '';
      expand(false);
    } catch (error) {
      if (current()) output.textContent = error.message;
    } finally {
      buttons.forEach(button => { button.disabled = false; });
    }
  }
  for (const kind of ['md','html','copy','pdf','zip','notion']) el(kind).addEventListener('click', () => run(kind));

  // Only the extension popup can enumerate or read other open conversations.
  chrome.runtime.onMessage.addListener((msg, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return;
    if (msg.type === 'threadpick-run-task' && msg.job?.target?.url === identify(location.href)?.url) {
      import(chrome.runtime.getURL('task.js')).then(module => module.start(msg.job))
        .then(respond, error => respond({ error: error.message }));
      return true;
    }
    if (sender.url !== chrome.runtime.getURL('popup.html')) return;
    const target = identify(location.href);
    if (!target) return;
    if (msg.type === 'threadpick-preview') {
      const { messageNodes, roleOf } = globalThis.threadPickDOM;
      const nodes = messageNodes(document, '[data-message-author-role],[data-turn],user-query,model-response,' +
        'message-content,.user-query,.model-response,.user-message,.assistant-message,[data-role]');
      const users = nodes.filter(node => roleOf(node) === 'user').length;
      respond({ url: target.url, title: document.title, users, assistants: nodes.length - users });
    }
  });
})();
