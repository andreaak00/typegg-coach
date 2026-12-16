// TypeGG Coach — service worker: opens (or focuses) the dashboard.
const DASH = chrome.runtime.getURL('dashboard.html');

async function openDashboard(hash) {
  const url = DASH + (hash ? '#' + hash : '');
  try {
    const tabs = await chrome.tabs.query({ url: DASH + '*' });
    if (tabs.length) {
      await chrome.tabs.update(tabs[0].id, { active: true, url });
      await chrome.windows.update(tabs[0].windowId, { focused: true });
      return;
    }
  } catch (e) { /* fall through */ }
  await chrome.tabs.create({ url });
}

chrome.action.onClicked.addListener(() => openDashboard());

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === 'tgc-open-dashboard') {
    openDashboard(msg.hash).then(() => sendResponse({ ok: true }));
    return true;
  }
  return false;
});
