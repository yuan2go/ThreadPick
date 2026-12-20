'use strict';
const allowed = u => {
  try {
    const url = new URL(u);
    return /^https:\/\/(?:(?:www\.)?chatgpt\.com|chat\.openai\.com)$/.test(url.origin)
      && /\/(?:c|share|chat|conversation|thread)\/[a-zA-Z0-9_-]+\/?$/.test(url.pathname);
  } catch { return false; }
};
async function badge(tabId, text, title) {
  await chrome.action.setBadgeText({tabId,text});
  await chrome.action.setTitle({tabId,title});
}
chrome.action.onClicked.addListener(async tab => {
  if (!Number.isInteger(tab.id)) return;
  if (!allowed(tab.url)) {
    await badge(tab.id, '?', '请打开有独立链接的 ChatGPT 会话后再点击');
    return chrome.runtime?.openOptionsPage();
  }
  try {
    await badge(tab.id,'','拾谈 · 导出此会话');
    // 执行前核对目标网址，注入仅限当前文档。导航会使旧文档失效。
    const [result] = await chrome.scripting.executeScript({
      target: {tabId:tab.id},
      func: () => location.origin+location.pathname
    });
    const u = new URL(tab.url);
    if (!result?.documentId || result.result !== u.origin+u.pathname) {
      return badge(tab.id, '!', '页面发生变化，请重新点击');
    }
    await chrome.scripting.executeScript({
      target:{tabId:tab.id,documentIds:[result.documentId]}, files:['scan.js']
    });
  } catch {
    await badge(tab.id,'!', '无法启动，请刷新会话并检查扩展权限').catch(()=>{});
  }
});
