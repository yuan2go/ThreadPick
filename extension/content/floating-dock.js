// Run in the extension's isolated world. No history patches or page-world message bridge.
(async () => {
  try {
    await mount();
  } catch {
    console.warn('ThreadPick 悬浮球初始化失败，请刷新页面重试。');
  }

  async function mount() {
    const { identify, PRESET_FEATURES,
      getEntitlementState, canUse, EXPORT_FEATURES, showProBadge } =
      await import(chrome.runtime.getURL('export.js'));
    const storage = chrome.storage.local;
    const host = document.createElement('div');
    const root = host.attachShadow({ mode: 'closed' });
    host.dataset.threadpickDock = '1';
    const style = document.createElement('style');
    style.textContent = `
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
        .pill, aside { background:var(--bg); border:1px solid var(--line); box-shadow:0 5px 20px #0f172a20 }
        .pill { display:flex; align-items:center; border-radius:24px }
        #dismiss { padding:2px 7px; width:auto; opacity:.55; font-size:16px; margin-right:3px; border-radius:50% }
        #dismiss:hover, #dismiss:focus { opacity:1 }
        #toggle { width:auto; padding:6px; border-radius:22px; font-weight:600 }
        aside svg { width:16px; height:16px; fill:none; stroke:currentColor; stroke-width:1.8;
          stroke-linecap:round; stroke-linejoin:round; color:var(--brand) }
        aside small { margin-left:auto; font-size:11px; opacity:.7 }
        #copy { border-top:1px solid var(--line) }
        .pill:hover { border-color:var(--brand) }
        aside { position:absolute; right:0; top:50%; transform:translateY(-50%); width:205px;
          max-height:85vh; overflow:auto; border-radius:14px; padding:7px }
        b { color:#92400e; background:#fef3c7; border-radius:6px; font-size:10px; padding:1px 5px; margin-left:auto }
        strong { padding:5px 8px; display:flex; justify-content:space-between; align-items:center }
        #close { width:auto; padding:0 6px; font-size:18px }
        #hide { border-top:1px solid var(--line); font-size:12px; opacity:.8 }
        output { display:block; font-size:12px; padding:8px; white-space:pre-line; overflow-wrap:anywhere }
        output:empty { display:none }
    `;
    function node(parent, tag, attrs = {}, label = '') {
      const element = tag === 'svg' || parent instanceof SVGElement
        ? document.createElementNS('http://www.w3.org/2000/svg', tag)
        : document.createElement(tag);
      for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
      if (label) element.textContent = label;
      parent.append(element);
      return element;
    }
    root.append(style);
    const section = node(root, 'section');
    const pill = node(section, 'div', { class: 'pill' });
    const toggle = node(pill, 'button', { id: 'toggle', 'aria-expanded': 'false' });
    const logo = node(toggle, 'svg', { width: 24, height: 24, viewBox: '0 0 32 32', 'aria-hidden': true });
    node(logo, 'rect', { width: 32, height: 32, rx: 9, fill: '#0D9488' });
    node(logo, 'path', { fill: 'white', d: 'M10 7h12q4 0 4 4v8q0 4-4 4h-7l-6 4v-4q-3-1-3-4v-8q0-4 4-4Z' });
    node(logo, 'path', { stroke: '#0D9488', 'stroke-width': 2, d: 'M11 13h10m-10 4h6' });
    toggle.append('导出');
    node(pill, 'button', { id: 'dismiss', 'aria-label': '隐藏悬浮球', title: '隐藏悬浮球' }, '×');
    const menu = node(section, 'aside');
    menu.hidden = true;
    node(node(menu, 'strong', {}, 'ThreadPick'), 'button', { id: 'close', 'aria-label': '收起' }, '×');
    const actions = [
      ['pick', '页内勾选消息导出', '', 'M10 4H4v16h16V10M9 10l4 4 8-10'],
      ['md', '导出 Markdown', '.md', 'M5 2h9l5 5v15H5zM14 2v6h5M9 12h6m-6 4h4'],
      ['html', '导出离线网页', '.html', 'M2 12a10 10 0 1 0 20 0a10 10 0 1 0-20 0h20M12 2q-8 10 0 20q8-10 0-20'],
      ['pdf', '导出出版级 PDF', '', 'M6 8V3h12v5m0 9h4V8H2v9h4m0-4h12v8H6zM18 11h1'],
      ['zip', '导出完整归档', '.zip', 'M3 4h18v5H3zM5 9v11h14V9m-9 4h4'],
      ['copy', '复制全文', '标准', 'M8 8h12v13H8zM15 5V3H4v13h1'],
      ['notion', '复制全文到 Notion', '', 'M4 3h16v18H4zM8 16V8l8 8V8'],
    ];
    for (const [id, label, suffix, d] of actions) {
      const button = node(menu, 'button', { id });
      node(node(button, 'svg', { viewBox: '0 0 24 24', 'aria-hidden': true }), 'path', { d });
      button.append(label);
      if (suffix) node(button, 'small', {}, suffix);
      if (showProBadge(EXPORT_FEATURES[id] || PRESET_FEATURES[id])) node(button, 'b', {}, 'PRO');
    }
    const output = node(menu, 'output');
    node(menu, 'button', { id: 'hide' }, '隐藏此悬浮球');
    const el = id => root.getElementById(id);
    function expand(open) {
      menu.hidden = !open;
      pill.hidden = open;
      el('toggle').setAttribute('aria-expanded', String(open));
      (open ? el('md') : el('toggle')).focus({ preventScroll: true });
    }
    let enabled = (await storage.get('dockEnabled')).dockEnabled !== false;
    globalThis.threadPickUnmountDock?.();
    document.querySelectorAll('[data-threadpick-dock]').forEach(element => element.remove());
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
    function changed(changes, area) {
      if (area !== 'local' || !changes.dockEnabled) return;
      enabled = changes.dockEnabled.newValue !== false;
      refresh();
    }
    chrome.storage.onChanged.addListener(changed);
    window.addEventListener('popstate', refresh);
    window.addEventListener('pageshow', refresh);
    window.navigation?.addEventListener('currententrychange', refresh);
    // Isolated scripts cannot observe page-world pushState in browsers without Navigation API.
    const poll = setInterval(() => {
      if (!chrome.runtime.id) unmount();
      else if (href !== location.href) refresh();
    }, 600);

    el('toggle').addEventListener('click', () => {
      refresh();
      if (host.isConnected) expand(true);
    });
    el('close').addEventListener('click', () => expand(false));
    root.addEventListener('keydown', event => { if (event.key === 'Escape') expand(false); });
    function hide() {
      enabled = false;
      refresh();
      storage.set({ dockEnabled: false }).catch(() => console.warn('ThreadPick 未能保存悬浮球偏好。'));
    }
    el('hide').addEventListener('click', hide);
    el('dismiss').addEventListener('click', hide);

    async function run(kind) {
      const target = identify(location.href);
      if (!target || location.href !== href) return refresh();
      const initial = href;
      const current = () => initial === location.href && enabled;
      const buttons = menu.querySelectorAll('button:not(#close)');
      buttons.forEach(button => { button.disabled = true; });
      try {
        if (kind === 'pick') {
          const { openSelection } = await import(chrome.runtime.getURL('content/selection.js'));
          if (current()) {
            expand(false);
            openSelection(target.url);
          }
          return;
        }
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
    for (const [kind] of actions) el(kind).addEventListener('click', () => run(kind));

    // Only the extension popup can enumerate or read other open conversations.
    function receive(msg, sender, respond) {
      if (sender.id !== chrome.runtime.id) return;
      if (msg.type === 'threadpick-run-task' && msg.job?.target?.url === identify(location.href)?.url) {
        import(chrome.runtime.getURL('task.js')).then(module => module.start(msg.job))
          .then(respond, error => respond({ error: error.message }));
        return true;
      }
      if (sender.url !== chrome.runtime.getURL('popup.html')) return;
      if (msg.type === 'threadpick-dock-toggle' && typeof msg.enabled === 'boolean') {
        enabled = msg.enabled;
        refresh();
        respond(true);
        return;
      }
      const target = identify(location.href);
      if (!target) return;
      if (msg.type === 'threadpick-preview') {
        const { messageNodes, roleOf } = globalThis.threadPickDOM;
        const nodes = messageNodes(document, '[data-message-author-role],[data-turn],user-query,model-response,' +
          'message-content,.user-query,.model-response,.user-message,.assistant-message,[data-role]');
        const users = nodes.filter(node => roleOf(node) === 'user').length;
        respond({ url: target.url, title: document.title, users, assistants: nodes.length - users });
      }
    }
    chrome.runtime.onMessage.addListener(receive);
    function unmount() {
      clearInterval(poll);
      host.remove();
      window.removeEventListener('popstate', refresh);
      window.removeEventListener('pageshow', refresh);
      window.navigation?.removeEventListener('currententrychange', refresh);
      if (chrome.runtime.id) {
        chrome.storage.onChanged.removeListener(changed);
        chrome.runtime.onMessage.removeListener(receive);
      }
    }
    globalThis.threadPickUnmountDock = unmount;
  }
})();
