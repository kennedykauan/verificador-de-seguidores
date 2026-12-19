/**
 * Normalizes an Instagram username to lowercase without leading `@` or whitespace.
 * @param {string} raw
 * @returns {string}
 */
export function normalizeUsername(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/^@+/, '').toLowerCase();
}

/**
 * Strips diacritics and lowercases text for accent-insensitive search.
 * @param {string} text
 * @returns {string}
 */
export function normalizeSearchText(text) {
  if (typeof text !== 'string') return '';
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

/**
 * Normalizes a single user record and merges richer metadata when available.
 * @param {object} user
 * @returns {object|null}
 */
export function normalizeUser(user) {
  if (!user || typeof user !== 'object') return null;
  const username = normalizeUsername(user.username || '');
  if (!username) return null;

  const id = user.id != null && String(user.id).trim() !== '' ? String(user.id).trim() : null;
  const fullName = typeof user.fullName === 'string' ? user.fullName.trim() : '';
  const profilePicUrl = typeof user.profilePicUrl === 'string' ? user.profilePicUrl.trim() : '';
  const isVerified = typeof user.isVerified === 'boolean' ? user.isVerified : null;
  const isPrivate = typeof user.isPrivate === 'boolean' ? user.isPrivate : null;
  const followedAt = typeof user.followedAt === 'number' && Number.isFinite(user.followedAt)
    ? user.followedAt
    : null;

  return {
    id,
    username,
    fullName,
    profilePicUrl,
    isVerified,
    isPrivate,
    followedAt
  };
}

function mergeUserRecords(existing, incoming) {
  return {
    id: existing.id || incoming.id || null,
    username: existing.username || incoming.username,
    fullName: existing.fullName || incoming.fullName || '',
    profilePicUrl: existing.profilePicUrl || incoming.profilePicUrl || '',
    isVerified: existing.isVerified !== null ? existing.isVerified : incoming.isVerified,
    isPrivate: existing.isPrivate !== null ? existing.isPrivate : incoming.isPrivate,
    followedAt: existing.followedAt ?? incoming.followedAt ?? null
  };
}

/**
 * Deduplicates an array of user records by normalized username (preserving order).
 * @param {Array<object>} users
 * @returns {Array<object>}
 */
export function dedupeUsers(users) {
  if (!Array.isArray(users)) return [];
  const map = new Map();
  for (const raw of users) {
    const normalized = normalizeUser(raw);
    if (!normalized) continue;
    const prev = map.get(normalized.username);
    if (prev) {
      map.set(normalized.username, mergeUserRecords(prev, normalized));
    } else {
      map.set(normalized.username, normalized);
    }
  }
  return Array.from(map.values());
}

function buildLookupMaps(users) {
  const byUsername = new Map();
  const byId = new Map();
  for (const u of users) {
    byUsername.set(u.username, u);
    if (u.id) {
      byId.set(String(u.id), u);
    }
  }
  return { byUsername, byId };
}

function hasUserMatch(user, maps) {
  if (user.id && maps.byId.has(String(user.id))) {
    return true;
  }
  return maps.byUsername.has(user.username);
}

/**
 * Compares current snapshot lists against each other and optionally against a baseline snapshot.
 * Matches users by Instagram numeric ID first (when present in both) with username fallback.
 * @param {object} currentSnapshot
 * @param {object|null} baselineSnapshot
 * @param {Array<string>} whitelist
 * @returns {object}
 */
export function compareSnapshots(currentSnapshot, baselineSnapshot = null, whitelist = []) {
  const currentFollowers = dedupeUsers(currentSnapshot?.followers || []);
  const currentFollowing = dedupeUsers(currentSnapshot?.following || []);

  const whitelistSet = new Set(
    (Array.isArray(whitelist) ? whitelist : [])
      .map(normalizeUsername)
      .filter(Boolean)
  );

  const curFollowersMaps = buildLookupMaps(currentFollowers);
  const curFollowingMaps = buildLookupMaps(currentFollowing);

  const notFollowingBack = [];
  let whitelistedHiddenCount = 0;
  for (const user of currentFollowing) {
    if (!hasUserMatch(user, curFollowersMaps)) {
      const isWhitelisted = whitelistSet.has(user.username);
      if (isWhitelisted) {
        whitelistedHiddenCount += 1;
      }
      notFollowingBack.push({ ...user, isWhitelisted });
    }
  }

  const youDontFollowBack = [];
  const mutuals = [];
  for (const user of currentFollowers) {
    const isWhitelisted = whitelistSet.has(user.username);
    if (hasUserMatch(user, curFollowingMaps)) {
      mutuals.push({ ...user, isWhitelisted });
    } else {
      youDontFollowBack.push({ ...user, isWhitelisted });
    }
  }

  let unfollowers = [];
  let newFollowers = [];
  let unfollowedByYou = [];
  let followersDelta = null;
  let followingDelta = null;

  if (baselineSnapshot) {
    const baseFollowers = dedupeUsers(baselineSnapshot.followers || []);
    const baseFollowing = dedupeUsers(baselineSnapshot.following || []);
    const baseFollowersMaps = buildLookupMaps(baseFollowers);
    const baseFollowingMaps = buildLookupMaps(baseFollowing);

    unfollowers = baseFollowers
      .filter((u) => !hasUserMatch(u, curFollowersMaps))
      .map((u) => ({ ...u, isWhitelisted: whitelistSet.has(u.username) }));

    newFollowers = currentFollowers
      .filter((u) => !hasUserMatch(u, baseFollowersMaps))
      .map((u) => ({ ...u, isWhitelisted: whitelistSet.has(u.username) }));

    unfollowedByYou = baseFollowing
      .filter((u) => !hasUserMatch(u, curFollowingMaps))
      .map((u) => ({ ...u, isWhitelisted: whitelistSet.has(u.username) }));

    followersDelta = currentFollowers.length - baseFollowers.length;
    followingDelta = currentFollowing.length - baseFollowing.length;
  }

  const whitelistedUsers = Array.from(whitelistSet).map((uname) => {
    const rich = curFollowingMaps.byUsername.get(uname) || curFollowersMaps.byUsername.get(uname);
    return rich ? { ...rich, isWhitelisted: true } : {
      id: null,
      username: uname,
      fullName: '',
      profilePicUrl: '',
      isVerified: null,
      isPrivate: null,
      followedAt: null,
      isWhitelisted: true
    };
  });

  const notFollowingBackVisibleCount = notFollowingBack.length - whitelistedHiddenCount;
  const reciprocityRate = currentFollowing.length > 0
    ? Math.round((mutuals.length / currentFollowing.length) * 100)
    : 0;

  return {
    notFollowingBack,
    youDontFollowBack,
    mutuals,
    unfollowers,
    newFollowers,
    unfollowedByYou,
    whitelistedUsers,
    whitelistSet,
    hasBaseline: Boolean(baselineSnapshot),
    stats: {
      followersCount: currentFollowers.length,
      followingCount: currentFollowing.length,
      mutualsCount: mutuals.length,
      notFollowingBackCount: notFollowingBack.length,
      notFollowingBackVisibleCount,
      whitelistedHiddenCount,
      youDontFollowBackCount: youDontFollowBack.length,
      unfollowersCount: unfollowers.length,
      newFollowersCount: newFollowers.length,
      unfollowedByYouCount: unfollowedByYou.length,
      whitelistedCount: whitelistedUsers.length,
      followersDelta,
      followingDelta,
      reciprocityRate
    }
  };
}

/**
 * Filters and sorts a list of user records for display.
 * @param {Array<object>} users
 * @param {object} options
 * @returns {Array<object>}
 */
export function filterAndSortUsers(users, options = {}) {
  const {
    query = '',
    hideWhitelisted = false,
    verifiedFilter = 'all',
    privacyFilter = 'all',
    sortBy = 'az'
  } = options;

  const q = normalizeSearchText(query);

  const filtered = (Array.isArray(users) ? users : []).filter((user) => {
    if (hideWhitelisted && user.isWhitelisted) {
      return false;
    }
    if (verifiedFilter === 'verified' && user.isVerified !== true) {
      return false;
    }
    if (verifiedFilter === 'unverified' && user.isVerified !== false) {
      return false;
    }
    if (privacyFilter === 'private' && user.isPrivate !== true) {
      return false;
    }
    if (privacyFilter === 'public' && user.isPrivate !== false) {
      return false;
    }
    if (q) {
      const uMatch = normalizeSearchText(user.username).includes(q);
      const nMatch = normalizeSearchText(user.fullName || '').includes(q);
      if (!uMatch && !nMatch) {
        return false;
      }
    }
    return true;
  });

  const sorted = [...filtered];
  if (sortBy === 'az') {
    sorted.sort((a, b) => a.username.localeCompare(b.username));
  } else if (sortBy === 'za') {
    sorted.sort((a, b) => b.username.localeCompare(a.username));
  } else if (sortBy === 'name') {
    sorted.sort((a, b) => {
      const na = (a.fullName || a.username).toLowerCase();
      const nb = (b.fullName || b.username).toLowerCase();
      return na.localeCompare(nb);
    });
  } else if (sortBy === 'recent') {
    sorted.sort((a, b) => {
      const ta = typeof a.followedAt === 'number' ? a.followedAt : -1;
      const tb = typeof b.followedAt === 'number' ? b.followedAt : -1;
      if (tb !== ta) return tb - ta;
      return a.username.localeCompare(b.username);
    });
  }

  return sorted;
}
