import { activate } from './license.js';
import { ENTITLEMENT_CONFIG, EXPORT_FEATURES, canUse, getEntitlementState,
  shouldShowUpgradePrompt, showProBadge } from './entitlements.js';
import { identify, validate, capture, toHTML, toMarkdown, download, openOutput,
  report, selectMessages, roundCount } from './export.js';

const el = id => document.getElementById(id);
const on = (id, fn, event = 'click') => el(id).addEventListener(event, fn);
const formats = { md: '一键导出 Markdown', html: '一键导出离线网页', pdf: '打印 / 另存为 PDF', notes: '导出到 Obsidian' };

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

function feedback(text, state = 'busy') {
  el('feedback').hidden = !text;
  el('feedback').className = state;
  el('feedback').querySelector('progress').hidden = state !== 'busy';
  el('status').textContent = text;
}

function counts(users, assistants, preview = false) {
  const n = users + assistants;
  el('count').textContent = (preview ? '已载入 ' : '') + n + ' 条消息';
  el('stats').textContent = '用户 ' + users + ' 条 · 助手 ' + assistants + ' 条';
}

function busy(value) {
  for (const control of document.querySelectorAll('header button, #conversation :is(button,input,select), footer button')) {
    control.disabled = value;
  }
  if (value) feedback('正在读取当前会话…');
}

async function assertActive(tab) {
  const [now] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (now?.id !== tab.id || now.url !== tab.url || now.pendingUrl) {
    throw Error('会话已切换，请重新打开扩展。');
  }
}

async function readTab(tab, target, includeThinking, status, options) {
  const tabId = tab.id;
  const files = ['adapters/dom.js'];
  if (target.platform === 'chatgpt') files.push('adapters/tree.js', 'adapters/upstream.js');
  files.push('adapters/' + target.platform + '.js');
  const [frame] = await chrome.scripting.executeScript({ target: { tabId }, world: 'ISOLATED', files })
    .catch(() => { throw Error('无法访问此标签页，请刷新会话并检查扩展权限。'); });
  if (!frame?.documentId) throw Error('无法定位会话，请刷新后重试。');
  const requestId = crypto.randomUUID();
  function progress(msg, sender, respond) {
    if (msg?.type !== 'threadpick-progress' || msg.requestId !== requestId ||
        sender.id !== chrome.runtime.id || sender.tab?.id !== tabId ||
        sender.documentId !== frame.documentId || sender.frameId !== 0) return;
    status(msg.text);
    respond(true);
  }
  chrome.runtime.onMessage.addListener(progress);
  try {
    const [reply] = await chrome.scripting.executeScript({
      target: { tabId, documentIds: [frame.documentId] }, world: 'ISOLATED',
      func: capture, args: [target, includeThinking, requestId, null, options],
    }).catch(() => { throw Error('页面已变化或读取中断，请重新打开扩展。'); });
    if (reply?.result?.error) throw Error(reply.result.error);
    await assertActive(tab);
    return options.inspectOnly ? reply?.result : validate(reply?.result);
  } finally {
    chrome.runtime.onMessage.removeListener(progress);
  }
}

async function start() {
  const [[tab], prefs] = await Promise.all([
    chrome.tabs.query({ active: true, currentWindow: true }),
    chrome.storage.local.get(['theme','dockEnabled','license','licenseTestMode','format','thinking','assistant','destination']),
  ]);
  const target = identify(tab?.url);
  let state, format, rounds, pendingCopy;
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
    document.documentElement.dataset.theme = prefs.theme || (scheme?.matches ? 'dark' : 'light');
  }
  function save(values) {
    Object.assign(prefs, values);
    chrome.storage.local.set(values).catch(() => toast('无法保存设置'));
  }
  theme();
  scheme?.addEventListener('change', theme);
  on('theme', () => {
    save({ theme: document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark' });
    theme();
  });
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
  el('dock').checked = prefs.dockEnabled !== false;
  on('dock', () => save({ dockEnabled: el('dock').checked }), 'change');
  for (const [id, feature] of Object.entries(toggles)) {
    on(id, () => {
      if (el(id).checked && !allowed(feature)) el(id).checked = false;
      else save({ [id]: el(id).checked });
    }, 'change');
  }
  if (prefs.destination === 'notion') el('destination').value = 'notion';
  function choose(id) {
    if (!allowed(EXPORT_FEATURES[id])) return;
    format = id;
    for (const name of Object.keys(formats)) el(name).setAttribute('aria-pressed', String(id === name));
    el('destination').hidden = id !== 'notes';
    el('action').textContent = id === 'notes' && el('destination').value === 'notion' ?
      '复制 Notion 块' : formats[id];
    pendingCopy = null;
    feedback('');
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
    if (changes.dockEnabled) el('dock').checked = changes.dockEnabled.newValue !== false;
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

  function resetBranch() {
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
      const info = await readTab(tab, target, false, feedback, { inspectOnly: true });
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

  async function read() {
    await assertActive(tab);
    const selected = mode.value.startsWith('leaf:');
    const options = api ? {
      branchMode: selected ? 'selected' : mode.value,
      branchLeafId: selected ? mode.value.slice(5) : '',
      traceUpstream: trace.checked,
    } : {};
    const conv = await readTab(tab, target, el('thinking').checked, feedback, options);
    const users = conv.messages.filter(m => m.role === 'user').length;
    counts(users, conv.messages.length - users);
    el('title').textContent = conv.title;
    if (chat) el('engine').textContent = conv.source === 'api' ? 'API 直取 · 防漏导' : 'DOM 降级';
    rounds = roundCount(conv.messages);
    el('start').max = el('end').max = String(rounds);
    el('limit').textContent = '共 ' + rounds + ' 轮';
    return conv;
  }

  on('range', async () => {
    if (el('range').checked && !allowed('range_filter')) {
      el('range').checked = false;
    } else if (el('range').checked) {
      try {
        if (!rounds) {
          busy(true);
          const conv = await read();
          feedback(conv.warnings.join('\n'), 'warn');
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
    if (!allowed(EXPORT_FEATURES[kind], branchFeature(), trace.checked && 'upstream_trace',
        el('range').checked && 'range_filter', el('thinking').checked && 'include_thinking',
        el('assistant').checked && 'assistant_filter')) return;
    if (!checkRange()) return;
    const copying = kind === 'copy' || (kind === 'notes' && el('destination').value === 'notion');
    if (!copying || pendingCopy?.kind !== kind) pendingCopy = null;
    busy(true);
    try {
      let result = pendingCopy;
      if (result) {
        try { await assertActive(tab); }
        catch (error) { pendingCopy = null; throw error; }
      } else {
        const conv = await read();
        const selected = selectMessages(conv, {
          assistant: el('assistant').checked,
          ...(el('range').checked && { start: el('start').valueAsNumber, end: el('end').valueAsNumber }),
        });
        const includeThinking = el('thinking').checked;
        result = { kind, text: report(conv, selected.messages.length), warn: conv.partial || conv.warnings.length };
        if (kind === 'pdf' || (kind === 'notes' && !copying)) await openOutput(selected, includeThinking, kind === 'notes');
        else if (kind === 'html') download(selected, 'html', toHTML(selected, { includeThinking }));
        else if (kind === 'notes' && copying) {
          const html = new DOMParser().parseFromString(toHTML(selected, { includeThinking }), 'text/html');
          html.querySelector('nav').remove();
          html.querySelectorAll('details').forEach(detail => { detail.open = true; });
          const blocks = html.body.innerHTML;
          const md = toMarkdown(selected, { includeThinking });
          result.copy = () => navigator.clipboard.write([new ClipboardItem({
            'text/html': new Blob([blocks], { type: 'text/html' }),
            'text/plain': new Blob([md], { type: 'text/plain' }),
          })]);
        } else {
          const md = toMarkdown(selected, { includeThinking, indexed: kind === 'md' });
          if (copying) result.copy = () => navigator.clipboard.writeText(md);
          else download(selected, 'md', md);
        }
      }
      if (copying) {
        pendingCopy = result;
        await result.copy();
        pendingCopy = null;
        toast(kind === 'copy' ? '已复制 Markdown' : '已复制 Notion 块');
      }
      feedback(result.text, result.warn ? 'warn' : 'done');
    } catch (error) {
      feedback(pendingCopy ? '复制受限，请再次点击复制，或下载 Markdown。' : error.message, 'warn');
    } finally {
      busy(false);
      checkRange();
    }
  }
  on('copy', () => run('copy'));
  on('export', () => run(format));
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
  const requestId = crypto.randomUUID();
  let current;
  function progress(msg, sender, respond) {
    if (msg?.type !== 'threadpick-progress' || msg.requestId !== requestId ||
        sender.id !== chrome.runtime.id || sender.tab?.id !== current || sender.frameId !== 0) return;
    status.textContent = (results.length + 1) + ' / ' + boxes.length + ' · ' + msg.text;
    respond(true);
  }
  const results = [];
  chrome.runtime.onMessage.addListener(progress);
  el('confirm').disabled = el('cancel').disabled = true;
  for (const box of boxes) {
    status.textContent = '正在导出 ' + (results.length + 1) + ' / ' + boxes.length;
    try {
      const url = box.dataset.url;
      current = Number(box.value);
      const result = await chrome.tabs.sendMessage(current, { type: 'threadpick-batch', url, includeThinking, requestId });
      if (result?.url !== url) throw Error(result?.error || '会话已切换');
      const conv = validate(result);
      download(conv, 'md', toMarkdown(conv, { includeThinking, indexed: true }));
      results.push(conv.title + ' · ' + report(conv, conv.messages.length));
    } catch (error) { results.push(box.parentElement.textContent + ' · ' + error.message); }
  }
  chrome.runtime.onMessage.removeListener(progress);
  status.textContent = results.join('\n');
  el('confirm').disabled = el('cancel').disabled = false;
}

await start().catch(error => toast(error.message));
