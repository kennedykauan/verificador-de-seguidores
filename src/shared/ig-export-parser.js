import { dedupeUsers, normalizeUsername } from './comparator.js';
import { readZipEntries } from './zip-reader.js';

const RESERVED_IG_ROUTES = new Set([
  'p',
  'reel',
  'reels',
  'stories',
  'explore',
  'accounts',
  'direct',
  'tv',
  'about',
  'legal',
  'privacy',
  'developer',
  'directory',
  'lite',
  'nametag'
]);

/**
 * Extracts a normalized Instagram username from Meta export hrefs such as
 * `https://www.instagram.com/_u/johndoe` or `https://www.instagram.com/johndoe/`.
 * @param {string} href
 * @returns {string}
 */
export function extractUsernameFromHref(href) {
  if (typeof href !== 'string' || !href.trim()) return '';
  try {
    const url = new URL(href.trim());
    if (!url.hostname.includes('instagram.com')) return '';
    const segments = url.pathname.split('/').filter(Boolean);
    if (segments.length === 0) return '';
    if (segments[0] === '_u' && segments[1]) {
      return normalizeUsername(segments[1]);
    }
    if (RESERVED_IG_ROUTES.has(segments[0].toLowerCase())) {
      return '';
    }
    return normalizeUsername(segments[0]);
  } catch {
    const match = href.match(/instagram\.com\/(?:_u\/)?([a-zA-Z0-9._]+)/i);
    if (!match) return '';
    const candidate = normalizeUsername(match[1]);
    return RESERVED_IG_ROUTES.has(candidate) ? '' : candidate;
  }
}

function findEntryArray(parsedJson) {
  if (Array.isArray(parsedJson)) return parsedJson;
  if (!parsedJson || typeof parsedJson !== 'object') return [];

  if (Array.isArray(parsedJson.relationships_following)) {
    return parsedJson.relationships_following;
  }
  if (Array.isArray(parsedJson.relationships_followers)) {
    return parsedJson.relationships_followers;
  }

  for (const val of Object.values(parsedJson)) {
    if (Array.isArray(val) && val.length > 0 && typeof val[0] === 'object') {
      return val;
    }
  }
  for (const val of Object.values(parsedJson)) {
    if (Array.isArray(val)) {
      return val;
    }
  }
  return [];
}

function normalizeTimestampMs(ts) {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return null;
  return ts < 1e12 ? ts * 1000 : ts;
}

/**
 * Parses classic and modern (2025/2026) Meta Instagram JSON follower/following lists.
 * @param {unknown} parsedJson
 * @returns {Array<object>}
 */
export function parseInstagramListJson(parsedJson) {
  const entries = findEntryArray(parsedJson);
  const users = [];

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const item = Array.isArray(entry.string_list_data) ? entry.string_list_data[0] : null;
    const username =
      normalizeUsername(item?.value || '') ||
      normalizeUsername(entry.title || '') ||
      extractUsernameFromHref(item?.href || '');

    if (!username) continue;

    users.push({
      id: null,
      username,
      fullName: '',
      profilePicUrl: '',
      isVerified: null,
      isPrivate: null,
      followedAt: normalizeTimestampMs(item?.timestamp)
    });
  }

  return dedupeUsers(users);
}

/**
 * Fallback parser for Meta exports downloaded in HTML format.
 * @param {string} htmlText
 * @returns {Array<object>}
 */
export function parseInstagramHtml(htmlText) {
  if (typeof htmlText !== 'string' || !htmlText.trim()) return [];
  const regex = /https?:\/\/(?:www\.)?instagram\.com\/(?:_u\/)?([a-zA-Z0-9._]+)/gi;
  const users = [];
  let match;
  while ((match = regex.exec(htmlText)) !== null) {
    const username = normalizeUsername(match[1]);
    if (!username || RESERVED_IG_ROUTES.has(username)) continue;
    users.push({
      id: null,
      username,
      fullName: '',
      profilePicUrl: '',
      isVerified: null,
      isPrivate: null,
      followedAt: null
    });
  }
  return dedupeUsers(users);
}

/**
 * Attempts to read the owner's `@username` from Meta's `personal_information.json`.
 * @param {unknown} parsedJson
 * @returns {string}
 */
export function detectAccountUsernameFromPersonalInfo(parsedJson) {
  if (!parsedJson || typeof parsedJson !== 'object') return '';
  const candidates = [];
  if (Array.isArray(parsedJson.profile_user)) {
    candidates.push(...parsedJson.profile_user);
  }
  for (const val of Object.values(parsedJson)) {
    if (Array.isArray(val)) candidates.push(...val);
  }

  for (const entry of candidates) {
    const map = entry?.string_map_data;
    if (!map || typeof map !== 'object') continue;
    for (const [key, field] of Object.entries(map)) {
      const k = key.toLowerCase();
      if (k === 'username' || k === 'nome de usuário' || k === 'nome de usuario') {
        const val = normalizeUsername(field?.value || '');
        if (val) return val;
      }
    }
  }
  return '';
}

function classifyListFilename(pathOrName) {
  const base = pathOrName.split('/').pop().split('\\').pop().toLowerCase();
  if (/^followers(_\d+)?\.(json|html)$/.test(base) || (base.includes('follower') && !base.includes('following'))) {
    return 'followers';
  }
  if (/^following(_\d+)?\.(json|html)$/.test(base) || (base.includes('following') && !base.includes('follower'))) {
    return 'following';
  }
  if (base === 'personal_information.json' || base.endsWith('personal_information.json')) {
    return 'personal_info';
  }
  return 'unknown';
}

function parseJsonSafely(text, filename) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`O arquivo "${filename}" não contém um JSON válido.`);
  }
}

async function readFileAsText(file) {
  if (typeof file.text === 'function') {
    return file.text();
  }
  const buf = await file.arrayBuffer();
  return new TextDecoder('utf-8').decode(buf);
}

async function readFileAsArrayBuffer(file) {
  if (typeof file.arrayBuffer === 'function') {
    return file.arrayBuffer();
  }
  const text = await file.text();
  return new TextEncoder().encode(text).buffer;
}

/**
 * Parses uploaded files from Meta official export (.zip, .json, .html) or an extension backup JSON.
 * @param {Array<{name: string, arrayBuffer?: () => Promise<ArrayBuffer>, text?: () => Promise<string>}>} files
 * @returns {Promise<{kind: 'export', source: 'zip'|'json'|'html', detectedUsername: string, followers: Array<object>, following: Array<object>, warnings: Array<string>}|{kind: 'backup', data: object}>}
 */
export async function parseUploadedFiles(files) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('Nenhum arquivo selecionado para importação.');
  }

  const zipFile = files.find((f) => f.name.toLowerCase().endsWith('.zip'));
  const warnings = [];
  let followers = [];
  let following = [];
  let detectedUsername = '';
  let source = 'json';

  if (zipFile) {
    source = 'zip';
    const buffer = await readFileAsArrayBuffer(zipFile);
    const entries = readZipEntries(buffer);

    let hasJsonFollowers = false;
    let hasJsonFollowing = false;

    for (const entry of entries) {
      const lower = entry.name.toLowerCase();
      const role = classifyListFilename(entry.name);

      if (lower.endsWith('.json')) {
        if (role === 'followers') {
          const parsed = parseJsonSafely(await entry.getText(), entry.name);
          followers.push(...parseInstagramListJson(parsed));
          hasJsonFollowers = true;
        } else if (role === 'following') {
          const parsed = parseJsonSafely(await entry.getText(), entry.name);
          following.push(...parseInstagramListJson(parsed));
          hasJsonFollowing = true;
        } else if (role === 'personal_info' && !detectedUsername) {
          try {
            const parsed = parseJsonSafely(await entry.getText(), entry.name);
            detectedUsername = detectAccountUsernameFromPersonalInfo(parsed);
          } catch {
            // Ignora erro não crítico em personal_information.json
          }
        }
      }
    }

    if (!hasJsonFollowers || !hasJsonFollowing) {
      for (const entry of entries) {
        const lower = entry.name.toLowerCase();
        if (!lower.endsWith('.html')) continue;
        const role = classifyListFilename(entry.name);
        if (role === 'followers' && !hasJsonFollowers) {
          followers.push(...parseInstagramHtml(await entry.getText()));
          source = 'html';
        } else if (role === 'following' && !hasJsonFollowing) {
          following.push(...parseInstagramHtml(await entry.getText()));
          source = 'html';
        }
      }
    }
  } else {
    let sawHtml = false;
    let sawJson = false;

    for (const file of files) {
      const lower = file.name.toLowerCase();
      const role = classifyListFilename(file.name);

      if (lower.endsWith('.json')) {
        sawJson = true;
        const parsed = parseJsonSafely(await readFileAsText(file), file.name);

        if (parsed && typeof parsed === 'object' && parsed.format === 'ig-follower-checker-backup') {
          return { kind: 'backup', data: parsed };
        }

        if (role === 'followers' || (role === 'unknown' && Array.isArray(parsed))) {
          followers.push(...parseInstagramListJson(parsed));
        } else if (
          role === 'following' ||
          (role === 'unknown' && parsed && typeof parsed === 'object' && Array.isArray(parsed.relationships_following))
        ) {
          following.push(...parseInstagramListJson(parsed));
        } else if (role === 'personal_info' && !detectedUsername) {
          detectedUsername = detectAccountUsernameFromPersonalInfo(parsed);
        } else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.relationships_followers)) {
          followers.push(...parseInstagramListJson(parsed));
        }
      } else if (lower.endsWith('.html') || lower.endsWith('.htm')) {
        sawHtml = true;
        const text = await readFileAsText(file);
        if (role === 'followers') {
          followers.push(...parseInstagramHtml(text));
        } else if (role === 'following') {
          following.push(...parseInstagramHtml(text));
        }
      }
    }

    if (sawHtml && !sawJson) {
      source = 'html';
    }
  }

  followers = dedupeUsers(followers);
  following = dedupeUsers(following);

  if (followers.length === 0 && following.length === 0) {
    throw new Error(
      'Não foi possível encontrar arquivos válidos de seguidores (followers_1.json) e seguindo (following.json) nos arquivos enviados.'
    );
  }

  if (followers.length === 0) {
    throw new Error(
      'Lista de seguidores não encontrada ou vazia. Envie também o arquivo followers_1.json (ou o .zip completo da Meta).'
    );
  }

  if (following.length === 0) {
    throw new Error(
      'Lista de seguindo não encontrada ou vazia. Envie também o arquivo following.json (ou o .zip completo da Meta).'
    );
  }

  if (source === 'html') {
    warnings.push('Importado via HTML. Para máxima precisão de datas, recomenda-se baixar no formato JSON.');
  }

  return {
    kind: 'export',
    source,
    detectedUsername,
    followers,
    following,
    warnings
  };
}
