/**
 * Escapes a single CSV cell following RFC 4180.
 * @param {unknown} value
 * @returns {string}
 */
export function escapeCsvCell(value) {
  const str = value == null ? '' : String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Serializes a list of user records to UTF-8 CSV with BOM for Excel compatibility.
 * @param {Array<object>} users
 * @param {Set<string>} [whitelistSet]
 * @returns {string}
 */
export function usersToCsv(users, whitelistSet = new Set()) {
  const header = ['username', 'nome', 'perfil_url', 'verificada', 'privada', 'ignorado'];
  const rows = [header.join(',')];

  for (const u of Array.isArray(users) ? users : []) {
    const isWhitelisted = Boolean(u.isWhitelisted || whitelistSet.has(u.username));
    const verifiedLabel = u.isVerified === true ? 'Sim' : (u.isVerified === false ? 'Não' : '');
    const privateLabel = u.isPrivate === true ? 'Sim' : (u.isPrivate === false ? 'Não' : '');
    const cells = [
      u.username || '',
      u.fullName || '',
      `https://www.instagram.com/${u.username}/`,
      verifiedLabel,
      privateLabel,
      isWhitelisted ? 'Sim' : 'Não'
    ].map(escapeCsvCell);
    rows.push(cells.join(','));
  }

  return `\uFEFF${rows.join('\r\n')}`;
}

/**
 * Serializes a filtered user list and metadata to formatted JSON.
 * @param {Array<object>} users
 * @param {object} meta
 * @returns {string}
 */
export function usersToJson(users, meta = {}) {
  const payload = {
    exportedAt: new Date().toISOString(),
    ...meta,
    count: Array.isArray(users) ? users.length : 0,
    users: (Array.isArray(users) ? users : []).map((u) => ({
      id: u.id || null,
      username: u.username,
      fullName: u.fullName || '',
      profileUrl: `https://www.instagram.com/${u.username}/`,
      isVerified: u.isVerified ?? null,
      isPrivate: u.isPrivate ?? null,
      isWhitelisted: Boolean(u.isWhitelisted),
      followedAt: u.followedAt ?? null
    }))
  };
  return JSON.stringify(payload, null, 2);
}

/**
 * Builds a complete backup JSON object of all accounts, snapshots, and preferences.
 * @param {object} data
 * @returns {object}
 */
export function buildBackupJson({ accounts = [], snapshots = [], prefs = {} }) {
  return {
    format: 'ig-follower-checker-backup',
    version: 1,
    exportedAt: new Date().toISOString(),
    prefs,
    accounts,
    snapshots
  };
}

/**
 * Validates an imported backup JSON structure.
 * @param {unknown} obj
 * @returns {{valid: boolean, error?: string}}
 */
export function validateBackupJson(obj) {
  if (!obj || typeof obj !== 'object') {
    return { valid: false, error: 'Backup inválido: objeto JSON esperado.' };
  }
  if (obj.format !== 'ig-follower-checker-backup' || obj.version !== 1) {
    return { valid: false, error: 'Formato ou versão de backup não reconhecido.' };
  }
  if (!Array.isArray(obj.accounts) || !Array.isArray(obj.snapshots)) {
    return { valid: false, error: 'Backup corrompido: listas de contas ou snapshots ausentes.' };
  }
  for (const snap of obj.snapshots) {
    if (!snap || typeof snap.id !== 'string' || typeof snap.accountKey !== 'string') {
      return { valid: false, error: 'Backup contém snapshot com identificador inválido.' };
    }
    if (!Array.isArray(snap.followers) || !Array.isArray(snap.following)) {
      return { valid: false, error: 'Backup contém snapshot sem listas de seguidores/seguindo.' };
    }
  }
  return { valid: true };
}
