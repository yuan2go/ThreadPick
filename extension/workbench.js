export function mountWorkbench() {
  const all = selector => document.querySelectorAll(selector);
  const scheme = window.matchMedia('(prefers-color-scheme: dark)');
  const storage = globalThis.chrome?.storage;
  const root = document.documentElement;
  let preference;
  function theme(value) {
    preference = value;
    root.dataset.theme = value || (scheme.matches ? 'dark' : 'light');
    document.getElementById('theme').setAttribute('aria-pressed', String(root.dataset.theme === 'dark'));
  }
  theme();
  storage?.local.get('theme').then(prefs => theme(prefs.theme));
  storage?.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.theme) theme(changes.theme.newValue);
  });
  scheme.addEventListener('change', () => theme(preference));
  document.getElementById('theme').onclick = () => {
    theme(root.dataset.theme === 'dark' ? 'light' : 'dark');
    storage?.local.set({ theme: preference });
  };

  function show(hash) {
    const name = hash.split('=')[0];
    const tab = Array.from(all('[data-tab]')).find(b => b.dataset.tab === name);
    const page = tab ? 'backup' : Array.from(all('[data-page]')).find(b => b.dataset.page === name)?.dataset.page || 'live';
    for (const panel of all('[data-panel]')) panel.hidden = panel.id !== page;
    for (const b of all('[data-page]')) b.setAttribute('aria-pressed', String(b.dataset.page === page));
    if (tab || page === 'backup') {
      const id = tab?.dataset.tab || 'recover';
      for (const view of all('[data-view]')) view.hidden = view.id !== id;
      for (const b of all('[data-tab]')) b.setAttribute('aria-pressed', String(b.dataset.tab === id));
    }
  }
  function navigate(name) {
    history.replaceState(null, '', '#' + name);
    show(name);
  }
  for (const b of all('[data-page]')) b.onclick = () => navigate(b.dataset.page);
  for (const b of all('[data-tab]')) b.onclick = () => navigate(b.dataset.tab);
  window.addEventListener('hashchange', () => show(location.hash.slice(1)));
  show(location.hash.slice(1));

  for (const input of all('input[type=file]')) {
    const zone = input.closest('.drop');
    const hint = document.createElement('span');
    zone.append(hint);
    function describe() {
      const files = input.files;
      hint.textContent = files.length > 1 ? '已选择 ' + files.length + ' 个文件' :
        files[0]?.name || (input.multiple ? '点击或拖入文件，可多选' : '点击或拖入单个文件');
    }
    describe();
    input.addEventListener('change', describe);
    input.addEventListener('reset-hint', describe);
    zone.ondragover = event => {
      event.preventDefault();
      zone.classList.add('over');
    };
    zone.ondragleave = () => zone.classList.remove('over');
    zone.ondrop = event => {
      event.preventDefault();
      zone.classList.remove('over');
      const files = event.dataTransfer.files;
      if (!files.length) return;
      if (!input.multiple && files.length > 1) {
        hint.textContent = '一次只能拖入一个文件，请重新选择';
        return;
      }
      input.files = files;
      for (const type of ['input', 'change']) input.dispatchEvent(new Event(type, { bubbles: true }));
    };
  }
  // Dropping outside the target must not navigate away from an unsaved draft.
  for (const type of ['dragover', 'drop']) document.addEventListener(type, event => {
    if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
  });
}
