import { dedupeUsers, normalizeUsername } from './comparator.js';
import { buildBackupJson, validateBackupJson } from './exporter.js';

const DB_NAME = 'ig_follower_checker_db';
const DB_VERSION = 1;
const STORE_ACCOUNTS = 'accounts';
const STORE_SNAPSHOTS = 'snapshots';
const PREFS_KEY = 'ig_checker_prefs';
const SYNC_CHANNEL_NAME = 'ig-checker-sync';

const DEFAULT_PREFS = {
  theme: 'dark',
  scanSpeed: 'safe',
  activeAccountKey: ''
};

let memoryPrefsFallback = { ...DEFAULT_PREFS };
let dbPromise = null;
let syncChannel = null;

function getSyncChannel() {
  if (syncChannel) return syncChannel;
  if (typeof BroadcastChannel !== 'undefined') {
    syncChannel = new BroadcastChannel(SYNC_CHANNEL_NAME);
  }
  return syncChannel;
}

/**
 * Broadcasts a local state update to other open views of the extension.
 * @param {string} reason
 * @param {object} [detail]
 */
export function notifyStorageChange(reason, detail = {}) {
  const ch = getSyncChannel();
  if (ch) {
    try {
      ch.postMessage({ type: 'STORAGE_CHANGED', reason, detail, timestamp: Date.now() });
    } catch {
      // Ignore closed channel errors
    }
  }
}

/**
 * Subscribes to storage change broadcasts from other views (Side Panel <-> Dashboard <-> SW).
 * @param {(msg: object) => void} handler
 * @returns {() => void}
 */
export function subscribeStorageChanges(handler) {
  const ch = getSyncChannel();
  if (!ch) return () => {};
  const listener = (event) => {
    if (event?.data?.type === 'STORAGE_CHANGED') {
      handler(event.data);
    }
  };
  ch.addEventListener('message', listener);
  return () => ch.removeEventListener('message', listener);
}

function openDatabase() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_ACCOUNTS)) {
        db.createObjectStore(STORE_ACCOUNTS, { keyPath: 'accountKey' });
      }
      if (!db.objectStoreNames.contains(STORE_SNAPSHOTS)) {
        const snapStore = db.createObjectStore(STORE_SNAPSHOTS, { keyPath: 'id' });
        snapStore.createIndex('by_account', 'accountKey', { unique: false });
        snapStore.createIndex('by_date', 'createdAt', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error || new Error('Falha ao abrir banco IndexedDB.'));
    };
  });
  return dbPromise;
}

function idbRequest(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Erro na operação IndexedDB.'));
  });
}

function waitTransaction(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Transação IndexedDB falhou.'));
    tx.onabort = () => reject(tx.error || new Error('Transação IndexedDB abortada.'));
  });
}

/**
 * Loads user preferences from chrome.storage.local (or in-memory fallback).
 * @returns {Promise<{theme: 'dark'|'light', scanSpeed: 'safe'|'normal', activeAccountKey: string}>}
 */
export async function getPrefs() {
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    const res = await chrome.storage.local.get(PREFS_KEY);
    return { ...DEFAULT_PREFS, ...(res?.[PREFS_KEY] || {}) };
  }
  return { ...memoryPrefsFallback };
}

/**
 * Persists partial user preferences.
 * @param {Partial<{theme: string, scanSpeed: string, activeAccountKey: string}>} partial
 * @returns {Promise<object>}
 */
export async function savePrefs(partial) {
  const current = await getPrefs();
  const next = { ...current, ...partial };
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    await chrome.storage.local.set({ [PREFS_KEY]: next });
  } else {
    memoryPrefsFallback = next;
  }
  notifyStorageChange('prefs', { keys: Object.keys(partial || {}) });
  return next;
}

/**
 * Lists all saved Instagram accounts sorted by last update.
 * @returns {Promise<Array<object>>}
 */
export async function listAccounts() {
  const db = await openDatabase();
  const tx = db.transaction(STORE_ACCOUNTS, 'readonly');
  const items = await idbRequest(tx.objectStore(STORE_ACCOUNTS).getAll());
  return (items || []).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

/**
 * Gets a single account record by its accountKey.
 * @param {string} accountKey
 * @returns {Promise<object|null>}
 */
export async function getAccount(accountKey) {
  if (!accountKey) return null;
  const db = await openDatabase();
  const tx = db.transaction(STORE_ACCOUNTS, 'readonly');
  const item = await idbRequest(tx.objectStore(STORE_ACCOUNTS).get(accountKey));
  return item || null;
}

/**
 * Creates or updates an Instagram account profile + whitelist record.
 * @param {object} accountData
 * @returns {Promise<object>}
 */
export async function upsertAccount(accountData) {
  const username = normalizeUsername(accountData.username || accountData.accountKey || '');
  const accountKey = normalizeUsername(accountData.accountKey || username);
  if (!accountKey) {
    throw new Error('Identificador da conta (@username) é obrigatório.');
  }

  const db = await openDatabase();
  const tx = db.transaction(STORE_ACCOUNTS, 'readwrite');
  const store = tx.objectStore(STORE_ACCOUNTS);
  const existing = await idbRequest(store.get(accountKey));

  const mergedWhitelist = Array.from(
    new Set([
      ...(Array.isArray(existing?.whitelist) ? existing.whitelist : []),
      ...(Array.isArray(accountData.whitelist) ? accountData.whitelist : [])
    ].map(normalizeUsername).filter(Boolean))
  );

  const record = {
    accountKey,
    userId: accountData.userId || existing?.userId || null,
    username: username || existing?.username || accountKey,
    fullName: accountData.fullName ?? existing?.fullName ?? '',
    profilePicUrl: accountData.profilePicUrl ?? existing?.profilePicUrl ?? '',
    whitelist: mergedWhitelist,
    updatedAt: Date.now()
  };

  store.put(record);
  await waitTransaction(tx);
  notifyStorageChange('account_upserted', { accountKey });
  return record;
}

/**
 * Lists all snapshots for a given accountKey sorted newest first.
 * @param {string} accountKey
 * @returns {Promise<Array<object>>}
 */
export async function listSnapshots(accountKey) {
  if (!accountKey) return [];
  const db = await openDatabase();
  const tx = db.transaction(STORE_SNAPSHOTS, 'readonly');
  const index = tx.objectStore(STORE_SNAPSHOTS).index('by_account');
  const items = await idbRequest(index.getAll(normalizeUsername(accountKey)));
  return (items || []).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

/**
 * Saves a snapshot and ensures its associated account exists.
 * @param {object} snapshot
 * @returns {Promise<object>}
 */
export async function saveSnapshot(snapshot) {
  const accountKey = normalizeUsername(snapshot.accountKey || snapshot.username || '');
  if (!accountKey) {
    throw new Error('Snapshot sem accountKey válido.');
  }

  const record = {
    id: snapshot.id || `${accountKey}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    accountKey,
    username: normalizeUsername(snapshot.username || accountKey),
    source: snapshot.source || 'direct',
    createdAt: typeof snapshot.createdAt === 'number' ? snapshot.createdAt : Date.now(),
    followers: dedupeUsers(snapshot.followers || []),
    following: dedupeUsers(snapshot.following || [])
  };

  const db = await openDatabase();
  const tx = db.transaction(STORE_SNAPSHOTS, 'readwrite');
  tx.objectStore(STORE_SNAPSHOTS).put(record);
  await waitTransaction(tx);

  notifyStorageChange('snapshot_saved', { accountKey, snapshotId: record.id });
  return record;
}

/**
 * Deletes a single snapshot by id.
 * @param {string} snapshotId
 */
export async function deleteSnapshot(snapshotId) {
  const db = await openDatabase();
  const tx = db.transaction(STORE_SNAPSHOTS, 'readwrite');
  tx.objectStore(STORE_SNAPSHOTS).delete(snapshotId);
  await waitTransaction(tx);
  notifyStorageChange('snapshot_deleted', { snapshotId });
}

/**
 * Deletes an account and all of its snapshots.
 * @param {string} accountKey
 */
export async function deleteAccount(accountKey) {
  const key = normalizeUsername(accountKey);
  const snapshots = await listSnapshots(key);
  const db = await openDatabase();
  const tx = db.transaction([STORE_ACCOUNTS, STORE_SNAPSHOTS], 'readwrite');
  tx.objectStore(STORE_ACCOUNTS).delete(key);
  const snapStore = tx.objectStore(STORE_SNAPSHOTS);
  for (const s of snapshots) {
    snapStore.delete(s.id);
  }
  await waitTransaction(tx);
  notifyStorageChange('account_deleted', { accountKey: key });
}

/**
 * Clears all snapshots for an account while keeping its whitelist profile.
 * @param {string} accountKey
 */
export async function clearAccountSnapshots(accountKey) {
  const key = normalizeUsername(accountKey);
  const snapshots = await listSnapshots(key);
  const db = await openDatabase();
  const tx = db.transaction(STORE_SNAPSHOTS, 'readwrite');
  const snapStore = tx.objectStore(STORE_SNAPSHOTS);
  for (const s of snapshots) {
    snapStore.delete(s.id);
  }
  await waitTransaction(tx);
  notifyStorageChange('snapshots_cleared', { accountKey: key });
}

/**
 * Toggles a username in the account's whitelist.
 * @param {string} accountKey
 * @param {string} username
 * @returns {Promise<Array<string>>}
 */
export async function toggleWhitelist(accountKey, username) {
  const key = normalizeUsername(accountKey);
  const target = normalizeUsername(username);
  if (!key || !target) return [];

  const db = await openDatabase();
  const tx = db.transaction(STORE_ACCOUNTS, 'readwrite');
  const store = tx.objectStore(STORE_ACCOUNTS);
  const existing = await idbRequest(store.get(key));

  const currentList = Array.isArray(existing?.whitelist) ? existing.whitelist.map(normalizeUsername) : [];
  const set = new Set(currentList.filter(Boolean));
  if (set.has(target)) {
    set.delete(target);
  } else {
    set.add(target);
  }

  const nextWhitelist = Array.from(set).sort();
  const nextAccount = {
    accountKey: key,
    userId: existing?.userId || null,
    username: existing?.username || key,
    fullName: existing?.fullName || '',
    profilePicUrl: existing?.profilePicUrl || '',
    whitelist: nextWhitelist,
    updatedAt: Date.now()
  };

  store.put(nextAccount);
  await waitTransaction(tx);
  notifyStorageChange('whitelist_updated', { accountKey: key });
  return nextWhitelist;
}

/**
 * Exports all accounts, snapshots, and preferences as a backup JSON object.
 * @returns {Promise<object>}
 */
export async function exportAllData() {
  const db = await openDatabase();
  const tx = db.transaction([STORE_ACCOUNTS, STORE_SNAPSHOTS], 'readonly');
  const accounts = await idbRequest(tx.objectStore(STORE_ACCOUNTS).getAll());
  const snapshots = await idbRequest(tx.objectStore(STORE_SNAPSHOTS).getAll());
  const prefs = await getPrefs();
  return buildBackupJson({ accounts, snapshots, prefs });
}

/**
 * Restores accounts and snapshots from a backup JSON payload without duplicating snapshot IDs.
 * @param {object} backupPayload
 * @returns {Promise<{accountsImported: number, snapshotsImported: number}>}
 */
export async function importBackupData(backupPayload) {
  const validation = validateBackupJson(backupPayload);
  if (!validation.valid) {
    throw new Error(validation.error);
  }

  let accountsImported = 0;
  for (const acc of backupPayload.accounts) {
    if (!acc || (!acc.accountKey && !acc.username)) continue;
    await upsertAccount(acc);
    accountsImported += 1;
  }

  const db = await openDatabase();
  const tx = db.transaction(STORE_SNAPSHOTS, 'readwrite');
  const snapStore = tx.objectStore(STORE_SNAPSHOTS);
  const existingKeys = new Set(await idbRequest(snapStore.getAllKeys()));

  let snapshotsImported = 0;
  for (const snap of backupPayload.snapshots) {
    if (existingKeys.has(snap.id)) continue;
    const accountKey = normalizeUsername(snap.accountKey || snap.username);
    if (!accountKey) continue;
    snapStore.put({
      id: snap.id,
      accountKey,
      username: normalizeUsername(snap.username || accountKey),
      source: snap.source || 'backup',
      createdAt: typeof snap.createdAt === 'number' ? snap.createdAt : Date.now(),
      followers: dedupeUsers(snap.followers || []),
      following: dedupeUsers(snap.following || [])
    });
    snapshotsImported += 1;
  }

  await waitTransaction(tx);
  notifyStorageChange('backup_imported', { accountsImported, snapshotsImported });
  return { accountsImported, snapshotsImported };
}
