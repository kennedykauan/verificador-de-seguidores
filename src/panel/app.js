import {
  compareSnapshots,
  filterAndSortUsers,
  normalizeUsername
} from '../shared/comparator.js';
import { usersToCsv, usersToJson } from '../shared/exporter.js';
import { parseUploadedFiles } from '../shared/ig-export-parser.js';
import {
  clearAccountSnapshots,
  deleteSnapshot,
  exportAllData,
  getPrefs,
  importBackupData,
  listAccounts,
  listSnapshots,
  savePrefs,
  saveSnapshot,
  subscribeStorageChanges,
  toggleWhitelist,
  upsertAccount
} from '../shared/storage.js';

const BATCH_SIZE = 100;
const AVATAR_PALETTE = ['#833AB4', '#C13584', '#E1306C', '#F56040', '#F77737', '#3897F0', '#10B981'];

const state = {
  prefs: { theme: 'dark', scanSpeed: 'safe', activeAccountKey: '' },
  accounts: [],
  snapshots: [],
  activeAccountKey: '',
  currentSnapshotId: '',
  baselineSnapshotId: '',
  comparison: null,
  activeTab: 'notFollowingBack',
  searchQuery: '',
  verifiedFilter: 'all',
  privacyFilter: 'all',
  sortBy: 'az',
  hideWhitelisted: true,
  filteredUsers: [],
  renderedCount: 0,
  pendingImport: null,
  igStatus: null,
  scanState: null
};

const el = {};

function cacheElements() {
  const ids = [
    'header-account-status', 'account-select', 'btn-theme', 'btn-expand', 'btn-settings',
    'btn-scan-now', 'speed-select', 'btn-open-import',
    'ig-status-banner', 'ig-status-message', 'btn-open-ig', 'btn-refresh-ig',
    'scan-progress-card', 'scan-phase-badge', 'scan-progress-title', 'scan-progress-counts',
    'scan-progress-bar', 'scan-progress-message', 'btn-pause-resume', 'btn-cancel-scan',
    'empty-welcome', 'btn-welcome-scan', 'btn-welcome-import', 'analysis-container',
    'kpi-followers', 'kpi-followers-delta', 'kpi-following', 'kpi-following-delta',
    'kpi-not-back', 'kpi-reciprocity', 'kpi-unfollowers', 'kpi-unfollowers-hint',
    'current-snapshot-label', 'baseline-select', 'btn-open-history',
    'pill-notFollowingBack', 'pill-youDontFollowBack', 'pill-unfollowers',
    'pill-mutuals', 'pill-newFollowers', 'pill-whitelisted',
    'search-input', 'btn-export-csv', 'btn-export-json',
    'filter-verified', 'filter-privacy', 'sort-select',
    'hide-whitelist-wrap', 'toggle-hide-whitelist',
    'baseline-hint-card', 'results-count-label', 'user-list', 'list-sentinel', 'list-empty-state', 'list-empty-text',
    'toast-container',
    'modal-import', 'drop-zone', 'import-file-input', 'import-preview',
    'import-source-badge', 'import-counts-text', 'import-account-input',
    'import-warning-text', 'import-error-text', 'btn-confirm-import',
    'modal-history', 'history-list',
    'modal-settings', 'btn-backup-export', 'btn-backup-restore', 'backup-file-input',
    'settings-account-info', 'btn-clear-history'
  ];
  for (const id of ids) {
    el[id] = document.getElementById(id);
  }
  el.tabButtons = Array.from(document.querySelectorAll('.tab-btn'));
}

function showToast(message, type = 'info') {
  const toast = document.createElement('div');
  toast.className = `toast ${type === 'success' ? 'toast-success' : type === 'error' ? 'toast-error' : ''}`;
  toast.textContent = message;
  el['toast-container'].appendChild(toast);
  setTimeout(() => {
    toast.remove();
  }, 3600);
}

function formatDateTime(ts) {
  if (!ts) return '—';
  return new Intl.DateTimeFormat('pt-BR', {
    dateStyle: 'short',
    timeStyle: 'short'
  }).format(new Date(ts));
}

function sourceLabel(source) {
  if (source === 'direct') return 'Coleta direta';
  if (source === 'zip') return 'ZIP oficial';
  if (source === 'html') return 'HTML oficial';
  if (source === 'json') return 'JSON oficial';
  if (source === 'backup') return 'Backup';
  return 'Local';
}

function colorForUsername(username) {
  let hash = 0;
  for (let i = 0; i < username.length; i++) {
    hash = (hash * 31 + username.charCodeAt(i)) >>> 0;
  }
  return AVATAR_PALETTE[hash % AVATAR_PALETTE.length];
}

function applyTheme(theme) {
  const normalized = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', normalized);
  state.prefs.theme = normalized;
}

function sendRuntimeMessage(message) {
  return new Promise((resolve) => {
    if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
      resolve({ ok: false, errorCode: 'NO_RUNTIME' });
      return;
    }
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, errorCode: 'RUNTIME_ERROR', message: chrome.runtime.lastError.message });
        return;
      }
      resolve(response || { ok: false });
    });
  });
}

function downloadTextFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function createVerifiedBadgeSvg() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'currentColor');
  svg.setAttribute('class', 'meta-icon meta-icon-verified');
  svg.setAttribute('aria-label', 'Conta verificada');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute(
    'd',
    'M12 2l2.39 1.97 3.06-.42 1.15 2.86 2.75 1.41-.49 3.05L22 13.7l-1.97 2.39.42 3.06-2.86 1.15-1.41 2.75-3.05-.49L12 22l-2.39-1.97-3.06.42-1.15-2.86-2.75-1.41.49-3.05L2 10.3l1.97-2.39-.42-3.06 2.86-1.15 1.41-2.75 3.05.49L12 2zm-1.2 13.4l5.2-5.2-1.4-1.4-3.8 3.79-1.8-1.79-1.4 1.4 3.2 3.2z'
  );
  svg.appendChild(path);
  return svg;
}

function createPrivateBadgeSvg() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('class', 'meta-icon meta-icon-private');
  svg.setAttribute('aria-label', 'Conta privada');
  const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
  rect.setAttribute('x', '5');
  rect.setAttribute('y', '11');
  rect.setAttribute('width', '14');
  rect.setAttribute('height', '10');
  rect.setAttribute('rx', '2');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M8 11V7a4 4 0 0 1 8 0v4');
  svg.appendChild(rect);
  svg.appendChild(path);
  return svg;
}

function buildAvatarElement(user) {
  const makeFallback = () => {
    const div = document.createElement('div');
    div.className = 'user-avatar-fallback';
    div.style.background = colorForUsername(user.username);
    div.textContent = user.username.slice(0, 2).toUpperCase();
    return div;
  };

  if (!user.profilePicUrl) {
    return makeFallback();
  }

  const img = document.createElement('img');
  img.className = 'user-avatar';
  img.src = user.profilePicUrl;
  img.alt = `@${user.username}`;
  img.loading = 'lazy';
  img.referrerPolicy = 'no-referrer';
  img.addEventListener('error', () => {
    img.replaceWith(makeFallback());
  });
  return img;
}

function renderUserItem(user) {
  const li = document.createElement('li');
  li.className = 'user-item';

  const main = document.createElement('div');
  main.className = 'user-main';
  main.appendChild(buildAvatarElement(user));

  const info = document.createElement('div');
  info.className = 'user-info';

  const handleRow = document.createElement('div');
  handleRow.className = 'user-handle-row';

  const handle = document.createElement('span');
  handle.className = 'user-username';
  handle.textContent = `@${user.username}`;
  handleRow.appendChild(handle);

  if (user.isVerified === true) {
    handleRow.appendChild(createVerifiedBadgeSvg());
  }
  if (user.isPrivate === true) {
    handleRow.appendChild(createPrivateBadgeSvg());
  }

  info.appendChild(handleRow);

  if (user.fullName) {
    const fullName = document.createElement('span');
    fullName.className = 'user-fullname';
    fullName.textContent = user.fullName;
    info.appendChild(fullName);
  }

  main.appendChild(info);

  const actions = document.createElement('div');
  actions.className = 'user-actions';

  const btnOpen = document.createElement('button');
  btnOpen.type = 'button';
  btnOpen.className = 'btn btn-sm btn-secondary';
  btnOpen.textContent = 'Abrir perfil';
  btnOpen.addEventListener('click', () => {
    sendRuntimeMessage({ type: 'OPEN_PROFILE', username: user.username });
  });
  actions.appendChild(btnOpen);

  if (state.activeTab === 'notFollowingBack' || state.activeTab === 'whitelisted') {
    const btnWl = document.createElement('button');
    btnWl.type = 'button';
    btnWl.className = 'btn btn-sm btn-ghost';
    btnWl.textContent = user.isWhitelisted ? 'Restaurar' : 'Ignorar';
    btnWl.title = user.isWhitelisted
      ? 'Remover da lista de ignorados'
      : 'Ignorar perfil na aba Não seguem de volta';
    btnWl.addEventListener('click', async () => {
      await handleToggleWhitelist(user.username);
    });
    actions.appendChild(btnWl);
  }

  li.appendChild(main);
  li.appendChild(actions);
  return li;
}

function getUsersForActiveTab() {
  if (!state.comparison) return [];
  switch (state.activeTab) {
    case 'notFollowingBack':
      return state.comparison.notFollowingBack;
    case 'youDontFollowBack':
      return state.comparison.youDontFollowBack;
    case 'unfollowers':
      return state.comparison.unfollowers;
    case 'mutuals':
      return state.comparison.mutuals;
    case 'newFollowers':
      return state.comparison.newFollowers;
    case 'whitelisted':
      return state.comparison.whitelistedUsers;
    default:
      return [];
  }
}

function renderNextBatch() {
  const listEl = el['user-list'];
  const start = state.renderedCount;
  if (start >= state.filteredUsers.length) return;
  const end = Math.min(start + BATCH_SIZE, state.filteredUsers.length);
  const frag = document.createDocumentFragment();
  for (let i = start; i < end; i++) {
    frag.appendChild(renderUserItem(state.filteredUsers[i]));
  }
  listEl.appendChild(frag);
  state.renderedCount = end;
}

function renderList() {
  const sourceList = getUsersForActiveTab();
  const hideWhitelist = state.activeTab === 'notFollowingBack' ? state.hideWhitelisted : false;

  state.filteredUsers = filterAndSortUsers(sourceList, {
    query: state.searchQuery,
    hideWhitelisted: hideWhitelist,
    verifiedFilter: state.verifiedFilter,
    privacyFilter: state.privacyFilter,
    sortBy: state.sortBy
  });

  el['user-list'].textContent = '';
  state.renderedCount = 0;

  const total = state.filteredUsers.length;
  el['results-count-label'].textContent = `${total} ${total === 1 ? 'perfil' : 'perfis'}`;

  const needsBaselineHint =
    !state.comparison?.hasBaseline &&
    (state.activeTab === 'unfollowers' || state.activeTab === 'newFollowers');
  el['baseline-hint-card'].classList.toggle('hidden', !needsBaselineHint);

  el['hide-whitelist-wrap'].classList.toggle('hidden', state.activeTab !== 'notFollowingBack');

  if (total === 0) {
    el['list-empty-state'].classList.remove('hidden');
    if (needsBaselineHint) {
      el['list-empty-text'].textContent = 'Faça uma 2ª verificação ou importe um arquivo anterior para ver mudanças.';
    } else if (state.activeTab === 'unfollowers' && state.comparison?.hasBaseline) {
      el['list-empty-text'].textContent = 'Ninguém deixou de te seguir desde a verificação base.';
    } else if (state.activeTab === 'whitelisted') {
      el['list-empty-text'].textContent = 'Nenhum perfil na lista de ignorados.';
    } else {
      el['list-empty-text'].textContent = 'Nenhum perfil encontrado para os filtros atuais.';
    }
    return;
  }

  el['list-empty-state'].classList.add('hidden');
  renderNextBatch();
}

function updateDeltaBadge(elm, delta) {
  if (delta === null || delta === undefined) {
    elm.classList.add('hidden');
    return;
  }
  elm.classList.remove('hidden', 'up', 'down', 'flat');
  if (delta > 0) {
    elm.classList.add('up');
    elm.textContent = `+${delta}`;
  } else if (delta < 0) {
    elm.classList.add('down');
    elm.textContent = `${delta}`;
  } else {
    elm.classList.add('flat');
    elm.textContent = '0';
  }
}

function renderDashboard() {
  const hasSnapshots = state.snapshots.length > 0;
  el['empty-welcome'].classList.toggle('hidden', hasSnapshots);
  el['analysis-container'].classList.toggle('hidden', !hasSnapshots);

  if (!hasSnapshots) {
    state.comparison = null;
    el['settings-account-info'].textContent = state.activeAccountKey
      ? `Conta selecionada: @${state.activeAccountKey} (sem verificações salvas)`
      : 'Nenhuma conta selecionada.';
    return;
  }

  const current =
    state.snapshots.find((s) => s.id === state.currentSnapshotId) || state.snapshots[0];
  state.currentSnapshotId = current.id;

  // Pick default baseline (previous snapshot) if unset or invalid
  if (
    state.baselineSnapshotId &&
    !state.snapshots.some((s) => s.id === state.baselineSnapshotId && s.id !== current.id)
  ) {
    state.baselineSnapshotId = '';
  }
  if (!state.baselineSnapshotId && state.snapshots.length > 1) {
    const idx = state.snapshots.findIndex((s) => s.id === current.id);
    const nextOlder = state.snapshots[idx + 1] || state.snapshots.find((s) => s.id !== current.id);
    if (nextOlder) state.baselineSnapshotId = nextOlder.id;
  }

  const baseline = state.snapshots.find((s) => s.id === state.baselineSnapshotId) || null;
  const activeAccount = state.accounts.find((a) => a.accountKey === state.activeAccountKey);
  const whitelist = activeAccount?.whitelist || [];

  state.comparison = compareSnapshots(current, baseline, whitelist);
  const { stats } = state.comparison;

  el['kpi-followers'].textContent = String(stats.followersCount);
  el['kpi-following'].textContent = String(stats.followingCount);
  el['kpi-not-back'].textContent = String(stats.notFollowingBackVisibleCount);
  el['kpi-reciprocity'].textContent = `${stats.reciprocityRate}% mútuos`;
  el['kpi-unfollowers'].textContent = baseline ? String(stats.unfollowersCount) : '—';
  el['kpi-unfollowers-hint'].textContent = baseline ? 'desde a base' : '1ª verificação';

  updateDeltaBadge(el['kpi-followers-delta'], stats.followersDelta);
  updateDeltaBadge(el['kpi-following-delta'], stats.followingDelta);

  el['current-snapshot-label'].textContent = `${formatDateTime(current.createdAt)} (${sourceLabel(current.source)})`;

  // Populate baseline select
  const baselineSel = el['baseline-select'];
  baselineSel.textContent = '';
  const noneOpt = document.createElement('option');
  noneOpt.value = '';
  noneOpt.textContent = state.snapshots.length > 1 ? 'Sem comparação' : 'Apenas 1 verificação';
  baselineSel.appendChild(noneOpt);

  for (const snap of state.snapshots) {
    if (snap.id === current.id) continue;
    const opt = document.createElement('option');
    opt.value = snap.id;
    opt.textContent = `${formatDateTime(snap.createdAt)} (${snap.followers.length} seg.)`;
    baselineSel.appendChild(opt);
  }
  baselineSel.value = baseline ? baseline.id : '';

  // Update tab pills
  el['pill-notFollowingBack'].textContent = String(stats.notFollowingBackVisibleCount);
  el['pill-youDontFollowBack'].textContent = String(stats.youDontFollowBackCount);
  el['pill-unfollowers'].textContent = baseline ? String(stats.unfollowersCount) : '—';
  el['pill-mutuals'].textContent = String(stats.mutualsCount);
  el['pill-newFollowers'].textContent = baseline ? String(stats.newFollowersCount) : '—';
  el['pill-whitelisted'].textContent = String(stats.whitelistedCount);

  el['settings-account-info'].textContent =
    `Conta: @${state.activeAccountKey} • ${state.snapshots.length} verificações salvas`;

  renderList();
}

function renderAccountSelector() {
  const select = el['account-select'];
  select.textContent = '';

  if (state.accounts.length === 0) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = 'Sem conta salva';
    select.appendChild(opt);
    return;
  }

  for (const acc of state.accounts) {
    const opt = document.createElement('option');
    opt.value = acc.accountKey;
    opt.textContent = `@${acc.username}`;
    select.appendChild(opt);
  }

  if (state.activeAccountKey && state.accounts.some((a) => a.accountKey === state.activeAccountKey)) {
    select.value = state.activeAccountKey;
  } else {
    state.activeAccountKey = state.accounts[0].accountKey;
    select.value = state.activeAccountKey;
  }
}

async function loadAccountData(accountKey) {
  state.activeAccountKey = accountKey || '';
  state.currentSnapshotId = '';
  state.baselineSnapshotId = '';
  state.snapshots = state.activeAccountKey ? await listSnapshots(state.activeAccountKey) : [];
  renderAccountSelector();
  renderDashboard();
}

async function reloadAllData(preferredAccountKey = null) {
  state.accounts = await listAccounts();
  const candidate =
    preferredAccountKey ||
    state.activeAccountKey ||
    state.prefs.activeAccountKey ||
    (state.accounts[0]?.accountKey || '');

  const exists = state.accounts.some((a) => a.accountKey === candidate);
  const nextKey = exists ? candidate : (state.accounts[0]?.accountKey || '');
  await loadAccountData(nextKey);
}

async function handleToggleWhitelist(username) {
  if (!state.activeAccountKey) return;
  const updated = await toggleWhitelist(state.activeAccountKey, username);
  const idx = state.accounts.findIndex((a) => a.accountKey === state.activeAccountKey);
  if (idx >= 0) {
    state.accounts[idx] = { ...state.accounts[idx], whitelist: updated };
  }
  renderDashboard();
}

function updateScanProgressUi(scan) {
  state.scanState = scan;
  const active = Boolean(scan && (scan.active || scan.status === 'running' || scan.status === 'paused' || scan.status === 'rate_limited'));
  el['scan-progress-card'].classList.toggle('hidden', !active);
  el['btn-scan-now'].disabled = active;
  el['btn-welcome-scan'].disabled = active;

  if (!active) return;

  const isFollowingPhase = scan.phase === 'following';
  el['scan-phase-badge'].textContent = isFollowingPhase ? 'Seguindo' : 'Seguidores';
  el['scan-progress-title'].textContent = scan.account?.username
    ? `Analisando @${scan.account.username}`
    : 'Coletando listas...';

  const collected = isFollowingPhase ? scan.collectedFollowing : scan.collectedFollowers;
  const expected = isFollowingPhase ? scan.expectedFollowing : scan.expectedFollowers;
  el['scan-progress-counts'].textContent = expected ? `${collected} / ${expected}` : `${collected}`;

  let pct = 0;
  if (expected && expected > 0) {
    const phasePct = Math.min(100, Math.round((collected / expected) * 100));
    pct = isFollowingPhase ? 50 + Math.round(phasePct / 2) : Math.round(phasePct / 2);
  } else {
    pct = isFollowingPhase ? 68 : 28;
  }
  el['scan-progress-bar'].style.width = `${Math.max(6, Math.min(98, pct))}%`;
  el['scan-progress-message'].textContent = scan.message || 'Coletando dados...';

  const isPaused = scan.status === 'paused';
  el['btn-pause-resume'].textContent = isPaused ? 'Retomar' : 'Pausar';
}

async function refreshInstagramStatus() {
  const res = await sendRuntimeMessage({ type: 'GET_IG_STATUS' });
  state.igStatus = res;

  if (res?.ok && res.account) {
    el['ig-status-banner'].classList.add('hidden');
    el['header-account-status'].textContent = `Logado como @${res.account.username}`;
  } else {
    el['header-account-status'].textContent = '100% local no navegador';
    if (res?.errorCode && res.errorCode !== 'NO_RUNTIME') {
      el['ig-status-banner'].classList.remove('hidden');
      el['ig-status-message'].textContent =
        res.message || 'Abra o Instagram e faça login para usar a coleta automática.';
    }
  }
}

async function handleStartScan() {
  const speed = el['speed-select'].value === 'normal' ? 'normal' : 'safe';
  await savePrefs({ scanSpeed: speed });
  const res = await sendRuntimeMessage({ type: 'START_SCAN', speed });
  if (!res?.ok) {
    showToast(res?.message || 'Não foi possível iniciar a varredura.', 'error');
    await refreshInstagramStatus();
  }
}

function resetImportModal() {
  state.pendingImport = null;
  el['import-file-input'].value = '';
  el['import-preview'].classList.add('hidden');
  el['import-error-text'].classList.add('hidden');
  el['import-warning-text'].classList.add('hidden');
  el['btn-confirm-import'].disabled = true;
}

async function handleImportFiles(fileList) {
  const files = Array.from(fileList || []);
  if (files.length === 0) return;

  el['import-error-text'].classList.add('hidden');
  el['import-warning-text'].classList.add('hidden');

  try {
    const parsed = await parseUploadedFiles(files);
    if (parsed.kind === 'backup') {
      const summary = await importBackupData(parsed.data);
      el['modal-import'].close();
      await reloadAllData();
      showToast(
        `Backup restaurado: ${summary.accountsImported} conta(s), ${summary.snapshotsImported} verificação(ões).`,
        'success'
      );
      return;
    }

    state.pendingImport = parsed;
    el['import-preview'].classList.remove('hidden');
    el['import-source-badge'].textContent = parsed.source.toUpperCase();
    el['import-counts-text'].textContent =
      `${parsed.followers.length} seguidores • ${parsed.following.length} seguindo`;

    const suggestedAccount =
      parsed.detectedUsername ||
      state.igStatus?.account?.username ||
      state.activeAccountKey ||
      '';
    el['import-account-input'].value = suggestedAccount;
    el['btn-confirm-import'].disabled = false;

    if (parsed.warnings.length > 0) {
      el['import-warning-text'].textContent = parsed.warnings.join(' ');
      el['import-warning-text'].classList.remove('hidden');
    }
  } catch (err) {
    state.pendingImport = null;
    el['import-preview'].classList.add('hidden');
    el['btn-confirm-import'].disabled = true;
    el['import-error-text'].textContent = err?.message || 'Falha ao ler os arquivos selecionados.';
    el['import-error-text'].classList.remove('hidden');
  }
}

async function handleConfirmImport() {
  if (!state.pendingImport) return;
  const accountName = normalizeUsername(el['import-account-input'].value);
  if (!accountName) {
    el['import-error-text'].textContent = 'Informe o @usuario da conta para salvar no histórico.';
    el['import-error-text'].classList.remove('hidden');
    return;
  }

  await upsertAccount({
    accountKey: accountName,
    username: accountName
  });

  await saveSnapshot({
    accountKey: accountName,
    username: accountName,
    source: state.pendingImport.source,
    createdAt: Date.now(),
    followers: state.pendingImport.followers,
    following: state.pendingImport.following
  });

  await savePrefs({ activeAccountKey: accountName });
  el['modal-import'].close();
  resetImportModal();
  await reloadAllData(accountName);
  showToast(`Importação salva para @${accountName}!`, 'success');
}

function renderHistoryModal() {
  const container = el['history-list'];
  container.textContent = '';

  if (state.snapshots.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'modal-desc';
    empty.textContent = 'Nenhuma verificação registrada ainda para esta conta.';
    container.appendChild(empty);
    return;
  }

  for (const snap of state.snapshots) {
    const row = document.createElement('div');
    row.className = 'history-row';

    const meta = document.createElement('div');
    meta.className = 'history-meta';

    const dateEl = document.createElement('span');
    dateEl.className = 'history-date';
    const isCurrent = snap.id === state.currentSnapshotId;
    const isBaseline = snap.id === state.baselineSnapshotId;
    const suffix = isCurrent ? ' • Atual' : (isBaseline ? ' • Base de comparação' : '');
    dateEl.textContent = `${formatDateTime(snap.createdAt)} (${sourceLabel(snap.source)})${suffix}`;

    const countsEl = document.createElement('span');
    countsEl.className = 'history-counts';
    countsEl.textContent = `${snap.followers.length} seguidores • ${snap.following.length} seguindo`;

    meta.appendChild(dateEl);
    meta.appendChild(countsEl);

    const actions = document.createElement('div');
    actions.className = 'history-actions';

    if (!isCurrent) {
      const btnCompare = document.createElement('button');
      btnCompare.type = 'button';
      btnCompare.className = 'btn btn-sm btn-secondary';
      btnCompare.textContent = 'Comparar com esta';
      btnCompare.addEventListener('click', () => {
        state.baselineSnapshotId = snap.id;
        renderDashboard();
        el['modal-history'].close();
      });
      actions.appendChild(btnCompare);
    }

    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'btn btn-sm btn-danger';
    btnDel.textContent = 'Excluir';
    btnDel.addEventListener('click', async () => {
      await deleteSnapshot(snap.id);
      await loadAccountData(state.activeAccountKey);
      renderHistoryModal();
      showToast('Verificação removida.', 'success');
    });
    actions.appendChild(btnDel);

    row.appendChild(meta);
    row.appendChild(actions);
    container.appendChild(row);
  }
}

function bindEvents() {
  el['btn-theme'].addEventListener('click', async () => {
    const next = state.prefs.theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    await savePrefs({ theme: next });
  });

  el['btn-expand'].addEventListener('click', () => {
    sendRuntimeMessage({ type: 'OPEN_DASHBOARD' });
  });

  el['account-select'].addEventListener('change', async (e) => {
    const nextKey = e.target.value;
    await savePrefs({ activeAccountKey: nextKey });
    await loadAccountData(nextKey);
  });

  el['speed-select'].addEventListener('change', async (e) => {
    await savePrefs({ scanSpeed: e.target.value === 'normal' ? 'normal' : 'safe' });
  });

  el['btn-scan-now'].addEventListener('click', handleStartScan);
  el['btn-welcome-scan'].addEventListener('click', handleStartScan);

  el['btn-open-ig'].addEventListener('click', () => {
    sendRuntimeMessage({ type: 'OPEN_INSTAGRAM' });
  });
  el['btn-refresh-ig'].addEventListener('click', refreshInstagramStatus);

  el['btn-pause-resume'].addEventListener('click', async () => {
    const isPaused = state.scanState?.status === 'paused';
    await sendRuntimeMessage({ type: isPaused ? 'RESUME_SCAN' : 'PAUSE_SCAN' });
  });
  el['btn-cancel-scan'].addEventListener('click', async () => {
    await sendRuntimeMessage({ type: 'CANCEL_SCAN' });
  });

  // Tabs
  for (const btn of el.tabButtons) {
    btn.addEventListener('click', () => {
      for (const b of el.tabButtons) b.classList.remove('active');
      btn.classList.add('active');
      state.activeTab = btn.dataset.tab;
      renderList();
    });
  }

  // Filters & search
  el['search-input'].addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    renderList();
  });
  el['filter-verified'].addEventListener('change', (e) => {
    state.verifiedFilter = e.target.value;
    renderList();
  });
  el['filter-privacy'].addEventListener('change', (e) => {
    state.privacyFilter = e.target.value;
    renderList();
  });
  el['sort-select'].addEventListener('change', (e) => {
    state.sortBy = e.target.value;
    renderList();
  });
  el['toggle-hide-whitelist'].addEventListener('change', (e) => {
    state.hideWhitelisted = e.target.checked;
    renderList();
  });

  el['baseline-select'].addEventListener('change', (e) => {
    state.baselineSnapshotId = e.target.value;
    renderDashboard();
  });

  // Export current filtered tab
  el['btn-export-csv'].addEventListener('click', () => {
    const csv = usersToCsv(state.filteredUsers, state.comparison?.whitelistSet || new Set());
    const name = `${state.activeAccountKey || 'instagram'}_${state.activeTab}.csv`;
    downloadTextFile(name, csv, 'text/csv;charset=utf-8');
  });
  el['btn-export-json'].addEventListener('click', () => {
    const json = usersToJson(state.filteredUsers, {
      account: state.activeAccountKey,
      category: state.activeTab
    });
    const name = `${state.activeAccountKey || 'instagram'}_${state.activeTab}.json`;
    downloadTextFile(name, json, 'application/json;charset=utf-8');
  });

  // Modals close buttons
  for (const closeBtn of document.querySelectorAll('[data-close-modal]')) {
    closeBtn.addEventListener('click', () => {
      const targetId = closeBtn.getAttribute('data-close-modal');
      document.getElementById(targetId)?.close();
    });
  }

  // Import modal
  const openImport = () => {
    resetImportModal();
    el['modal-import'].showModal();
  };
  el['btn-open-import'].addEventListener('click', openImport);
  el['btn-welcome-import'].addEventListener('click', openImport);

  const dropZone = el['drop-zone'];
  dropZone.addEventListener('click', () => el['import-file-input'].click());
  dropZone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      el['import-file-input'].click();
    }
  });
  dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropZone.classList.add('drag-over');
  });
  dropZone.addEventListener('dragleave', () => {
    dropZone.classList.remove('drag-over');
  });
  dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('drag-over');
    handleImportFiles(e.dataTransfer?.files);
  });
  el['import-file-input'].addEventListener('change', (e) => {
    handleImportFiles(e.target.files);
  });
  el['btn-confirm-import'].addEventListener('click', handleConfirmImport);

  // History modal
  el['btn-open-history'].addEventListener('click', () => {
    renderHistoryModal();
    el['modal-history'].showModal();
  });

  // Settings & Backup modal
  el['btn-settings'].addEventListener('click', () => {
    el['modal-settings'].showModal();
  });
  el['btn-backup-export'].addEventListener('click', async () => {
    const backup = await exportAllData();
    const dateSlug = new Date().toISOString().slice(0, 10);
    downloadTextFile(
      `verificador-ig-backup-${dateSlug}.json`,
      JSON.stringify(backup, null, 2),
      'application/json;charset=utf-8'
    );
    showToast('Backup exportado!', 'success');
  });
  el['btn-backup-restore'].addEventListener('click', () => {
    el['backup-file-input'].click();
  });
  el['backup-file-input'].addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const res = await importBackupData(parsed);
      await reloadAllData();
      showToast(
        `Backup restaurado: ${res.accountsImported} conta(s), ${res.snapshotsImported} verificação(ões).`,
        'success'
      );
    } catch (err) {
      showToast(err?.message || 'Arquivo de backup inválido.', 'error');
    } finally {
      el['backup-file-input'].value = '';
    }
  });
  el['btn-clear-history'].addEventListener('click', async () => {
    if (!state.activeAccountKey) return;
    await clearAccountSnapshots(state.activeAccountKey);
    await loadAccountData(state.activeAccountKey);
    el['modal-settings'].close();
    showToast(`Histórico de @${state.activeAccountKey} limpo.`, 'success');
  });

  // Infinite scroll sentinel
  if (typeof IntersectionObserver !== 'undefined') {
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          renderNextBatch();
        }
      },
      { rootMargin: '180px' }
    );
    observer.observe(el['list-sentinel']);
  }

  // Runtime messages from background / content script
  if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (!msg || typeof msg.type !== 'string') return;
      if (msg.type === 'SCAN_EVENT') {
        updateScanProgressUi(msg.payload);
        if (msg.payload?.status === 'error') {
          showToast(msg.payload.message || 'Erro durante a varredura.', 'error');
        } else if (msg.payload?.status === 'cancelled') {
          showToast('Varredura cancelada.', 'info');
        }
      } else if (msg.type === 'SCAN_SAVED') {
        const accountKey = msg.payload?.account?.accountKey;
        updateScanProgressUi({ active: false, status: 'idle' });
        reloadAllData(accountKey).then(() => {
          showToast(`Verificação de @${accountKey} concluída e salva!`, 'success');
        });
      } else if (msg.type === 'SCAN_SAVE_ERROR') {
        updateScanProgressUi({ active: false, status: 'idle' });
        showToast(msg.payload?.message || 'Falha ao salvar resultado.', 'error');
      }
    });
  }

  // Sync across Side Panel <-> Dashboard
  subscribeStorageChanges((event) => {
    if (event.reason === 'prefs') {
      getPrefs().then((prefs) => {
        applyTheme(prefs.theme);
        el['speed-select'].value = prefs.scanSpeed === 'normal' ? 'normal' : 'safe';
      });
    } else {
      reloadAllData();
    }
  });
}

async function init() {
  cacheElements();

  const params = new URLSearchParams(window.location.search);
  if (params.get('mode') === 'dashboard') {
    document.body.classList.add('dashboard-mode');
    el['btn-expand'].classList.add('hidden');
  }

  state.prefs = await getPrefs();
  applyTheme(state.prefs.theme);
  el['speed-select'].value = state.prefs.scanSpeed === 'normal' ? 'normal' : 'safe';

  bindEvents();
  await reloadAllData();
  await refreshInstagramStatus();

  const scanRes = await sendRuntimeMessage({ type: 'GET_SCAN_STATE' });
  if (scanRes?.ok && scanRes.state) {
    updateScanProgressUi(scanRes.state);
  }
}

init();
