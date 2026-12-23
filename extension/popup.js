import { activate } from './license.js';
import { ENTITLEMENT_CONFIG, EXPORT_FEATURES, PRESET_FEATURES, canUse, getEntitlementState,
  shouldShowUpgradePrompt, showProBadge } from './entitlements.js';
import { identify, writeClipboard } from './export.js';

const el = id => document.getElementById(id);
const on = (id, fn, event = 'click') => el(id).addEventListener(event, fn);
const formats = { md: '一键导出 Markdown', zip: '一键导出完整归档', html: '一键导出离线网页', pdf: '一键导出出版级 PDF', notes: '保存到 Obsidian Vault' };

function showSheet(id) {
  const sheet = el(id);
  if (sheet.showModal) sheet.showModal();
  else sheet.open = true;
}

function closeSheet(id) {
  const sheet = el(id);
  if (sheet.close) sheet.close();
  else sheet.open = false;
}

let timer;
function toast(message) {
  const element = el('toast');
  element.textContent = message;
  element.hidden = false;
  clearTimeout(timer);
  timer = setTimeout(() => { element.hidden = true; }, 2200);
}

function feedback(text, state = 'busy', notes = []) {
  el('feedback').hidden = !text && !notes.length;
  el('feedback').className = state;
  el('feedback').querySelector('progress').hidden = state !== 'busy';
  el('status').textContent = text;
  if (notes.length) {
    const info = document.createElement('small');
    info.textContent = '说明 · ' + notes.join('\n');
    el('status').append(info);
  }
  if (text && el('feedback').getBoundingClientRect().bottom > document.defaultView.innerHeight - 52) {
    el('feedback').scrollIntoView({ block: 'center' });
  }
}

function counts(users, assistants, preview = false) {
  const n = users + assistants;
  el('count').textContent = (preview ? '已载入 ' : '') + n + ' 条消息';
  el('stats').textContent = '用户 ' + users + ' 条 · 助手 ' + assistants + ' 条';
}

function busy(value) {
  for (const control of document.querySelectorAll('header button, #conversation :is(button,input,select), footer button')) {
    if (control.id !== 'stop') control.disabled = value;
  }
  if (value) feedback('正在读取当前会话…');
}

async function assertActive(tab) {
  const [now] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (now?.id !== tab.id || now.url !== tab.url || now.pendingUrl) {
    throw Error('会话已切换，请重新打开扩展。');
  }
}

const send = (tabId, target, type, requestId, extra) =>
  chrome.runtime.sendMessage({ type, tabId, target, requestId, ...extra });

async function follow(tabId, target, status, progress) {
  const requestId = status?.requestId;
  while (status?.running) {
    progress(status);
    await new Promise(resolve => setTimeout(resolve, 300));
    status = await send(tabId, target, 'threadpick-export-status', requestId);
  }
  if (status?.error) throw Error(status.error);
  if (!status || status.requestId !== requestId) throw Error('会话已切换或任务已关闭。');
  return status;
}

async function start() {
  const [[tab], prefs] = await Promise.all([
    chrome.tabs.query({ active: true, currentWindow: true }),
    chrome.storage.local.get(['theme','dockEnabled','license','licenseTestMode','format','preset','thinking','assistant','destination']),
  ]);
  const target = identify(tab?.url);
  let state, format, preset, rounds, pendingCopy;
  const mode = el('branch-mode'), trace = el('trace-upstream');
  const toggles = { thinking: 'include_thinking', assistant: 'assistant_filter' };
  const branchFeature = () => mode.value === 'all' ? 'branch_all_export' :
    mode.value.startsWith('leaf:') ? 'branch_select' : null;
  function allowed(...keys) {
    if (!keys.some(key => key && shouldShowUpgradePrompt(key, state))) return true;
    showSheet('sheet');
    return false;
  }
  const scheme = document.defaultView.matchMedia?.('(prefers-color-scheme: dark)');
  function theme() {
    el('system-theme').checked = !prefs.theme;
    document.documentElement.dataset.theme = prefs.theme || (scheme?.matches ? 'dark' : 'light');
  }
  function save(values) {
    Object.assign(prefs, values);
    chrome.storage.local.set(values).catch(() => toast('无法保存设置'));
  }
  theme();
  scheme?.addEventListener('change', theme);
  on('system-theme', () => {
    save({ theme: el('system-theme').checked ? null : document.documentElement.dataset.theme });
    theme();
  }, 'change');
  on('theme', () => {
    save({ theme: document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark' });
    theme();
  });
  const version = chrome.runtime.getManifest?.().version;
  if (version) el('build-version').textContent = 'ThreadPick ' + version;
  function settings(open) {
    el('conversation').hidden = open || !target;
    el('unsupported').hidden = open || !!target;
    el('preferences').hidden = !open;
    document.querySelector('footer').hidden = open;
    el('settings').setAttribute('aria-pressed', String(open));
  }
  on('settings', () => settings(el('preferences').hidden));
  on('back', () => settings(false));
  on('upgrade', () => { if (!el('upgrade').hidden) showSheet('sheet'); });
  on('close', () => closeSheet('sheet'));
  on('enterKey', () => {
    closeSheet('sheet');
    settings(true);
    el('key').focus();
  });
  on('advanced', () => chrome.runtime.openOptionsPage());
  function showDock(enabled) {
    el('dock').checked = el('settings-dock').checked = enabled;
  }
  showDock(prefs.dockEnabled !== false);
  for (const key of ['dock', 'settings-dock']) on(key, () => {
    showDock(el(key).checked);
    const enabled = el(key).checked;
    save({ dockEnabled: enabled });
    if (target) chrome.tabs.sendMessage(tab.id, { type: 'threadpick-dock-toggle', enabled }).catch(() => {});
  }, 'change');
  for (const [id, feature] of Object.entries(toggles)) {
    on(id, () => {
      if (el(id).checked && !allowed(feature)) el(id).checked = false;
      else save({ [id]: el(id).checked });
    }, 'change');
  }
  if (prefs.destination === 'notion') el('destination').value = 'notion';
  function updatePreset(value) {
    preset = value;
    for (const key of Object.keys(PRESET_FEATURES)) el(key).setAttribute('aria-pressed', String(key === preset));
    el('copy').title = '复制 ' + el(preset).textContent;
    pendingCopy = null;
    feedback('');
  }
  for (const key of Object.keys(PRESET_FEATURES)) on(key, () => {
    if (!allowed(PRESET_FEATURES[key])) return;
    updatePreset(key);
    save({ preset: key });
  });
  function choose(id) {
    if (!allowed(EXPORT_FEATURES[id], id === 'notes' && el('destination').value === 'vault' && 'export_obsidian')) return;
    format = id;
    for (const name of Object.keys(formats)) el(name).setAttribute('aria-pressed', String(id === name));
    el('destination').hidden = id !== 'notes';
    document.querySelector('.presets').hidden = id !== 'md';
    el('action').textContent = id === 'notes' && el('destination').value === 'notion' ?
      '复制 Notion 块' : formats[id];
    updatePreset(id === 'notes' ? (el('destination').value === 'vault' ? 'obsidian' : 'notion') :
      id === 'md' && Object.hasOwn(PRESET_FEATURES, prefs.preset) && canUse(PRESET_FEATURES[prefs.preset], state)
        ? prefs.preset : 'standard');
  }
  for (const id of Object.keys(formats)) on(id, () => {
    choose(id);
    if (id === format) save({ format });
  });
  on('destination', () => {
    save({ destination: el('destination').value });
    choose('notes');
  }, 'change');

  function entitlement() {
    state = getEntitlementState({ license: prefs.license, licenseTestMode: prefs.licenseTestMode });
    const { unlockAll, plan, licenseActive } = state;
    el('plan').hidden = unlockAll && !ENTITLEMENT_CONFIG.showProBadgesWhenUnlocked;
    el('beta').hidden = !el('plan').hidden;
    el('plan').textContent = plan.toUpperCase();
    el('plan').className = plan === 'free' ? 'free' : '';
    el('upgrade').hidden = unlockAll || licenseActive;
    el('license').hidden = unlockAll;
    el('keyRow').hidden = el('key').disabled = unlockAll || licenseActive;
    el('deactivate').hidden = !licenseActive;
    el('licenseStatus').textContent = licenseActive ? 'Pro 已激活 · •••• ' + prefs.license.suffix +
      (prefs.license.mode === 'test' ? '（本地测试）' : '') : '当前为 Free 版';
    for (const badge of document.querySelectorAll('[data-feature]')) {
      badge.hidden = !showProBadge(badge.dataset.feature, state);
    }
    mode.options[1].textContent = '导出全部分支（完整树）' + (showProBadge('branch_all_export', state) ? ' · PRO' : '');
    for (const [id, feature] of Object.entries(toggles)) {
      el(id).checked = prefs[id] === true && canUse(feature, state);
    }
    if (!canUse('branch_select', state)) mode.length = 2;
    if (!mode.value || (branchFeature() && !canUse(branchFeature(), state))) mode.value = 'current';
    if (!canUse('upstream_trace', state)) trace.checked = false;
    showScope();
    if (!canUse('range_filter', state)) {
      el('range').checked = false;
      el('bounds').hidden = true;
      checkRange();
    }
    const id = prefs.format;
    const available = name => canUse(EXPORT_FEATURES[name], state);
    const initial = Object.hasOwn(formats, id) && available(id) ? id : Object.keys(formats).find(available);
    if (initial) choose(initial);
    else { format = 'md'; pendingCopy = null; }
  }
  on('license', async event => {
    event.preventDefault();
    el('activate').disabled = true;
    try {
      prefs.license = await activate(el('key').value);
      el('key').value = '';
      entitlement();
    } catch (error) {
      el('licenseStatus').textContent = error.message;
    } finally {
      el('activate').disabled = false;
    }
  }, 'submit');
  on('deactivate', async () => {
    await chrome.storage.local.remove('license');
    delete prefs.license;
    entitlement();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.dockEnabled) showDock(changes.dockEnabled.newValue !== false);
    if (changes.license || changes.licenseTestMode) {
      for (const key of ['license','licenseTestMode']) if (changes[key]) prefs[key] = changes[key].newValue;
      entitlement();
    }
  });
  function checkRange() {
    const bad = el('range').checked && (!rounds || !el('start').value || !el('end').value ||
      !el('start').validity.valid || !el('end').validity.valid || el('start').valueAsNumber > el('end').valueAsNumber);
    el('invalid').textContent = bad ? '请输入 1 至 ' + rounds + ' 的整数，开始轮次不能大于结束轮次。' : '';
    el('export').disabled = el('copy').disabled = bad;
    return !bad;
  }
  settings(false);
  entitlement();
  on('batch', () => { if (allowed('batch_export', EXPORT_FEATURES.md)) return listTabs(); });
  on('batchSheet', event => { if (el('cancel').disabled) event.preventDefault(); }, 'cancel');
  on('cancel', () => closeSheet('batchSheet'));
  on('confirm', () => {
    if (allowed('batch_export', EXPORT_FEATURES.md, el('thinking').checked && 'include_thinking')) {
      return batch(el('thinking').checked);
    }
  });
  if (!target) return;
  const chat = target.platform === 'chatgpt';
  const api = chat && target.api;
  el('branches').hidden = !api;
  el('platform').className = target.platform;
  el('platform').textContent = chat ? 'ChatGPT' : 'Gemini';
  el('engine').textContent = !chat ? '智能滚顶 · 完整加载' : target.api ? 'API 直取 · 防漏导' : 'DOM 降级';
  el('title').textContent = tab.title || target.id;
  el('legacy').hidden = !chat;
  on('pick', async () => {
    try {
      await assertActive(tab);
      // activeTab also covers pages opened before installation or without the dock.
      const [frame] = await chrome.scripting.executeScript({
        target: { tabId: tab.id }, files: target.platform === 'chatgpt' ?
          ['adapters/dom.js', 'adapters/tree.js', 'adapters/upstream.js', 'adapters/chatgpt.js'] : ['adapters/dom.js'],
      });
      const [reply] = await chrome.scripting.executeScript({
        target: { tabId: tab.id, documentIds: [frame.documentId] },
        func: async url => (await import(chrome.runtime.getURL('content/selection.js'))).openSelection(url),
        args: [target.url],
      });
      if (reply?.result) window.close();
      else toast('会话已切换，请重新打开扩展。');
    } catch { toast('无法开启勾选，请刷新会话页后重试。'); }
  });
  on('legacy', async () => {
    const ok = await chrome.runtime.sendMessage({ type: 'threadpick-panel', tabId: tab.id, url: target.url }).catch(() => false);
    if (ok) window.close();
    else toast('无法打开扫描面板，请刷新会话后重试。');
  });
  chrome.tabs.onUpdated?.addListener((id, info) => {
    if (id === tab.id && (info.url || info.status === 'loading')) pendingCopy = null;
  });
  el('conversation').addEventListener('input', () => {
    pendingCopy = null;
    feedback('');
    checkRange();
  });
  chrome.tabs.sendMessage(tab.id, { type: 'threadpick-preview' }).then(preview => {
    if (!rounds && preview?.url === target.url && preview.users + preview.assistants) {
      counts(preview.users, preview.assistants, true);
    }
  }).catch(() => {}); // A tab opened before installation may have no dock yet.

  function showScope() {
    el('scope').textContent = (mode.value === 'all' ? '全部分支' : mode.value === 'current' ?
      '当前分支' : '分支 ' + (mode.selectedIndex - 1)) + (trace.checked ? ' + 上游' : '');
  }
  function resetBranch() {
    showScope();
    pendingCopy = null;
    rounds = undefined;
    el('range').checked = false;
    el('bounds').hidden = true;
    el('count').textContent = '导出时统计';
    el('stats').textContent = '待统计';
    checkRange();
    feedback('');
  }
  on('branch-mode', () => {
    if (!allowed(branchFeature())) mode.value = 'current';
    resetBranch();
  }, 'change');
  on('trace-upstream', () => {
    if (trace.checked && !allowed('upstream_trace')) trace.checked = false;
    resetBranch();
  }, 'change');
  on('inspect', async () => {
    if (!api || !allowed('branch_select')) return;
    pendingCopy = null;
    busy(true);
    try {
      await assertActive(tab);
      const { info } = await launch('inspect', {});
      const previous = mode.value;
      mode.length = 2;
      for (const b of info.branches) {
        const item = document.createElement('option');
        item.value = 'leaf:' + b.leafId;
        item.textContent = '分支 ' + b.index + (b.isCurrent ? '（当前）' : '（第 ' + b.forkIndex + ' 条分叉）') +
          ' · ' + b.messageCount + ' 条';
        item.title = b.label;
        mode.append(item);
      }
      mode.value = [...mode.options].some(o => o.value === previous) ? previous : 'current';
      if (mode.value !== previous) resetBranch();
      feedback('已读取 ' + info.branches.length + ' 条分支。' + (info.hasUpstreamHint ? '检测到父会话线索。' : ''), 'done');
    } catch (error) {
      feedback(error.message, 'warn');
    } finally {
      busy(false);
      checkRange();
    }
  });

  function choices() {
    const selected = mode.value.startsWith('leaf:');
    return api ? {
      branchMode: selected ? 'selected' : mode.value,
      branchLeafId: selected ? mode.value.slice(5) : '',
      traceUpstream: trace.checked,
    } : {};
  }
  function statistics(stats) {
    if (!stats) return;
    counts(stats.users, stats.assistants);
    el('title').textContent = stats.title;
    if (chat) el('engine').textContent = stats.source === 'api' ? 'API 直取 · 防漏导' : 'DOM 降级';
    rounds = stats.rounds;
    el('start').max = el('end').max = String(rounds);
    el('limit').textContent = '共 ' + rounds + ' 轮';
  }
  let running;
  on('stop', async () => {
    if (!running) return;
    try { await send(tab.id, target, 'threadpick-export-stop', running); }
    catch { feedback('无法停止，请使用页内停止按钮。', 'warn'); }
  });
  async function watch(status) {
    try {
      const result = await follow(tab.id, target, status, job => {
        running = job.requestId;
        el('stop').hidden = false;
        feedback(job.text);
      });
      statistics(result.stats);
      return result;
    } finally {
      running = null;
      el('stop').hidden = true;
    }
  }
  function launch(format, options) {
    return send(tab.id, target, 'threadpick-start-export', crypto.randomUUID(), { format, options }).then(watch);
  }

  on('range', async () => {
    if (el('range').checked && !allowed('range_filter')) {
      el('range').checked = false;
    } else if (el('range').checked) {
      try {
        if (!rounds) {
          busy(true);
          await assertActive(tab);
          const result = await launch('range', choices());
          feedback(result.text, result.warn ? 'warn' : 'done', result.notes);
        }
        el('start').value = '1';
        el('end').value = String(rounds);
      } catch (error) {
        el('range').checked = false;
        feedback(error.message, 'warn');
      } finally {
        busy(false);
      }
    }
    el('bounds').hidden = !el('range').checked;
    checkRange();
  }, 'change');

  async function run(kind) {
    const usePreset = ['md', 'copy', 'notes'].includes(kind) ? preset : 'standard';
    if (!allowed(EXPORT_FEATURES[kind], branchFeature(), trace.checked && 'upstream_trace',
        usePreset !== 'standard' && PRESET_FEATURES[usePreset],
        el('range').checked && 'range_filter', el('thinking').checked && 'include_thinking',
        el('assistant').checked && 'assistant_filter')) return;
    if (!checkRange()) return;
    const copying = kind === 'copy' || (kind === 'notes' && el('destination').value === 'notion');
    if (!copying || pendingCopy?.kind !== kind) pendingCopy = null;
    busy(true);
    try {
      const retry = pendingCopy;
      pendingCopy = null;
      if (retry) await assertActive(tab);
      const result = retry ? await send(tab.id, target, 'threadpick-export-status', retry.requestId) :
        await launch(kind, {
          ...choices(), preset: usePreset, assistant: el('assistant').checked, destination: el('destination').value,
          includeThinking: el('thinking').checked,
          ...(el('range').checked && { start: el('start').valueAsNumber, end: el('end').valueAsNumber }),
        });
      if (copying) {
        if (!result?.payload || (retry && result.requestId !== retry.requestId)) throw Error('会话已切换或复制结果已失效。');
        await assertActive(tab);
        pendingCopy = { kind, requestId: result.requestId };
        await writeClipboard(result.payload);
        pendingCopy = null;
        await send(tab.id, target, 'threadpick-export-copied', result.requestId);
        toast(kind === 'copy' ? '已复制 Markdown' : '已复制 Notion 块');
      }
      feedback(result.text, result.warn ? 'warn' : 'done', result.notes);
    } catch (error) {
      feedback(pendingCopy ? '复制受限，请再次点击复制，或下载 Markdown。' : error.message, 'warn');
    } finally {
      busy(false);
      checkRange();
    }
  }
  on('copy', () => run('copy'));
  on('export', () => run(format));
  busy(true);
  try {
    const task = await send(tab.id, target, 'threadpick-export-status');
    if (task?.running || task?.ready) {
      const result = await watch(task);
      feedback(result.ready ? '请点击会话页右下角的「一键复制」。' : result.text, result.warn ? 'warn' : 'done', result.notes);
    } else feedback('');
  } catch (error) {
    feedback(error.message, 'warn');
  } finally {
    busy(false);
    checkRange();
  }
}

async function listTabs() {
  const tabs = el('tabs');
  tabs.replaceChildren();
  el('confirm').disabled = true;
  el('batchStatus').textContent = '正在列出会话…';
  showSheet('batchSheet');
  const candidates = await chrome.tabs.query({ currentWindow: true });
  for (const tab of candidates) {
    const info = await chrome.tabs.sendMessage(tab.id, { type: 'threadpick-preview' }).catch(() => null);
    if (!identify(info?.url)) continue;
    const label = document.createElement('label');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = tab.id;
    box.dataset.url = info.url;
    label.append(info.title || info.url, box);
    tabs.append(label);
  }
  el('batchStatus').textContent = tabs.childElementCount ? '' : '未找到会话，请刷新会话页。';
  el('confirm').disabled = !tabs.childElementCount;
}

async function batch(includeThinking) {
  const boxes = [...el('tabs').querySelectorAll(':checked')];
  const status = el('batchStatus');
  if (!boxes.length) { status.textContent = '请至少选择一个会话。'; return; }
  el('confirm').disabled = el('cancel').disabled = true;
  const results = await Promise.all(boxes.map(async box => {
    const target = identify(box.dataset.url);
    const id = Number(box.value);
    try {
      const job = await send(id, target, 'threadpick-start-export', crypto.randomUUID(), {
        format: 'md', options: { batch: true, includeThinking },
      });
      const result = await follow(id, target, job, update => { status.textContent = update.text; });
      return result.stats.title + ' · ' + result.text + (result.notes?.length ? '\n说明 · ' + result.notes.join('\n') : '');
    } catch (error) { return box.parentElement.textContent + ' · ' + error.message; }
  }));
  status.textContent = results.join('\n');
  el('confirm').disabled = el('cancel').disabled = false;
}

await start().catch(error => toast(error.message));
