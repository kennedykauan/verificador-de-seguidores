import { savePrefs, saveSnapshot, upsertAccount } from '../shared/storage.js';

let activeScanState = {
  active: false,
  scanId: null,
  status: 'idle',
  speed: 'safe',
  phase: 'followers',
  account: null,
  collectedFollowers: 0,
  expectedFollowers: null,
  collectedFollowing: 0,
  expectedFollowing: null,
  retryInSeconds: 0,
  message: '',
  errorCode: null
};

const savedScanIds = new Set();

function configureSidePanel() {
  if (chrome.sidePanel?.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  }
}

configureSidePanel();
chrome.runtime.onInstalled.addListener(() => {
  configureSidePanel();
});

function isInstagramUrl(url) {
  return typeof url === 'string' && /^https:\/\/(www\.)?instagram\.com\//i.test(url);
}

async function findInstagramTab() {
  const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
  if (activeTabs[0] && isInstagramUrl(activeTabs[0].url)) {
    return activeTabs[0];
  }
  const currentWindowTabs = await chrome.tabs.query({
    currentWindow: true,
    url: ['https://www.instagram.com/*', 'https://instagram.com/*']
  });
  if (currentWindowTabs[0]) return currentWindowTabs[0];

  const anyTabs = await chrome.tabs.query({
    url: ['https://www.instagram.com/*', 'https://instagram.com/*']
  });
  return anyTabs[0] || null;
}

async function sendToInstagramTab(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (err) {
    const msg = String(err?.message || '');
    if (msg.includes('Receiving end does not exist') || msg.includes('Could not establish connection')) {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['src/content/ig-bridge.js']
      });
      return await chrome.tabs.sendMessage(tabId, message);
    }
    throw err;
  }
}

function broadcastToViews(message) {
  try {
    chrome.runtime.sendMessage(message, () => {
      void chrome.runtime.lastError;
    });
  } catch {
    // No open views
  }
}

async function handleCompleteScanEvent(payload) {
  const scanId = payload.scanId || `scan_${Date.now()}`;
  if (savedScanIds.has(scanId)) return;
  savedScanIds.add(scanId);

  const rawAccount = payload.account || {};
  const accountKey = String(rawAccount.username || '').trim().toLowerCase();
  if (!accountKey) return;

  const account = await upsertAccount({
    accountKey,
    userId: rawAccount.userId || null,
    username: accountKey,
    fullName: rawAccount.fullName || '',
    profilePicUrl: rawAccount.profilePicUrl || ''
  });

  const snapshot = await saveSnapshot({
    id: scanId,
    accountKey,
    username: accountKey,
    source: 'direct',
    createdAt: Date.now(),
    followers: payload.followers || [],
    following: payload.following || []
  });

  await savePrefs({ activeAccountKey: accountKey });

  broadcastToViews({
    type: 'SCAN_SAVED',
    payload: { account, snapshot }
  });
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return false;

  if (message.type === 'SCAN_EVENT') {
    const payload = message.payload || {};
    const { followers: _f, following: _g, ...lightweightState } = payload;
    activeScanState = {
      ...activeScanState,
      ...lightweightState,
      active: payload.status === 'running' || payload.status === 'paused' || payload.status === 'rate_limited'
    };
    broadcastToViews({ type: 'SCAN_EVENT', payload: activeScanState });

    if (payload.event === 'complete' && Array.isArray(payload.followers) && Array.isArray(payload.following)) {
      handleCompleteScanEvent(payload).catch((err) => {
        broadcastToViews({
          type: 'SCAN_SAVE_ERROR',
          payload: { message: err?.message || 'Erro ao salvar snapshot no banco local.' }
        });
      });
    }
    return false;
  }

  if (message.type === 'GET_SCAN_STATE') {
    (async () => {
      try {
        const tab = await findInstagramTab();
        if (tab) {
          const res = await sendToInstagramTab(tab.id, { type: 'GET_SCAN_STATE' });
          if (res?.ok && res.state) {
            activeScanState = res.state;
          }
        }
      } catch {
        // Keep cached activeScanState
      }
      sendResponse({ ok: true, state: activeScanState });
    })();
    return true;
  }

  if (message.type === 'GET_IG_STATUS') {
    (async () => {
      try {
        const tab = await findInstagramTab();
        if (!tab) {
          sendResponse({
            ok: false,
            errorCode: 'NO_IG_TAB',
            message: 'Abra o Instagram em uma aba para detectar sua conta logada.'
          });
          return;
        }
        const res = await sendToInstagramTab(tab.id, { type: 'GET_LOGGED_IN_USER' });
        sendResponse({ ...res, tabId: tab.id });
      } catch (err) {
        sendResponse({
          ok: false,
          errorCode: 'BRIDGE_ERROR',
          message: err?.message || 'Não foi possível comunicar com a aba do Instagram.'
        });
      }
    })();
    return true;
  }

  if (
    message.type === 'START_SCAN' ||
    message.type === 'PAUSE_SCAN' ||
    message.type === 'RESUME_SCAN' ||
    message.type === 'CANCEL_SCAN'
  ) {
    (async () => {
      try {
        const tab = await findInstagramTab();
        if (!tab) {
          sendResponse({
            ok: false,
            errorCode: 'NO_IG_TAB',
            message: 'Nenhuma aba do Instagram aberta. Abra instagram.com e tente novamente.'
          });
          return;
        }
        const res = await sendToInstagramTab(tab.id, message);
        sendResponse(res || { ok: true });
      } catch (err) {
        sendResponse({
          ok: false,
          errorCode: 'BRIDGE_ERROR',
          message: err?.message || 'Erro ao enviar comando para a aba do Instagram.'
        });
      }
    })();
    return true;
  }

  if (message.type === 'OPEN_PROFILE') {
    (async () => {
      const username = String(message.username || '').trim().replace(/^@+/, '');
      if (!username) {
        sendResponse({ ok: false });
        return;
      }
      const targetUrl = `https://www.instagram.com/${encodeURIComponent(username)}/`;
      const tab = await findInstagramTab();
      if (tab) {
        await chrome.tabs.update(tab.id, { url: targetUrl, active: true });
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      } else {
        await chrome.tabs.create({ url: targetUrl, active: true });
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message.type === 'OPEN_INSTAGRAM') {
    (async () => {
      const tab = await findInstagramTab();
      if (tab) {
        await chrome.tabs.update(tab.id, { active: true });
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      } else {
        await chrome.tabs.create({ url: 'https://www.instagram.com/', active: true });
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message.type === 'OPEN_DASHBOARD') {
    (async () => {
      const dashUrl = chrome.runtime.getURL('src/panel/index.html?mode=dashboard');
      const existing = await chrome.tabs.query({ url: dashUrl });
      if (existing[0]) {
        await chrome.tabs.update(existing[0].id, { active: true });
        await chrome.windows.update(existing[0].windowId, { focused: true }).catch(() => {});
      } else {
        await chrome.tabs.create({ url: dashUrl, active: true });
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  return false;
});
