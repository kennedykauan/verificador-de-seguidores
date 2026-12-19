(() => {
  if (window.__igFollowerCheckerLoaded) return;
  window.__igFollowerCheckerLoaded = true;

  const IG_APP_ID = '936619743392459';
  const GRAPHQL_HASHES = {
    followers: 'c76146de99bb02f6415203be841dd25a',
    following: 'd04b0a864b4b54837c0d870b0e77e076'
  };

  const SPEED_PRESETS = {
    safe: {
      pageDelayMin: 2200,
      pageDelayMax: 3800,
      pauseEveryPages: 10,
      longPauseMin: 7000,
      longPauseMax: 10000
    },
    normal: {
      pageDelayMin: 1100,
      pageDelayMax: 2000,
      pauseEveryPages: 15,
      longPauseMin: 4000,
      longPauseMax: 6000
    }
  };

  const RATE_LIMIT_BACKOFF_SECONDS = [30, 60, 120];

  const scanState = {
    active: false,
    scanId: null,
    status: 'idle', // idle | running | paused | rate_limited | error | cancelled | complete
    speed: 'safe',
    phase: 'followers', // followers | following
    account: null,
    collectedFollowers: 0,
    expectedFollowers: null,
    collectedFollowing: 0,
    expectedFollowing: null,
    retryInSeconds: 0,
    message: '',
    errorCode: null,
    cancelRequested: false,
    pauseRequested: false,
    pauseWaiters: []
  };

  function getCookie(name) {
    const parts = document.cookie ? document.cookie.split('; ') : [];
    for (const part of parts) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      const key = part.slice(0, idx);
      if (key === name) {
        return decodeURIComponent(part.slice(idx + 1));
      }
    }
    return '';
  }

  function randomBetween(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
  }

  function buildHeaders() {
    const csrf = getCookie('csrftoken');
    let wwwClaim = '0';
    try {
      wwwClaim = sessionStorage.getItem('www-claim-v2') || '0';
    } catch {
      wwwClaim = '0';
    }
    const headers = {
      'X-IG-App-ID': IG_APP_ID,
      'X-ASBD-ID': '129477',
      'X-IG-WWW-Claim': wwwClaim,
      'X-Requested-With': 'XMLHttpRequest',
      Accept: '*/*'
    };
    if (csrf) {
      headers['X-CSRFToken'] = csrf;
    }
    return headers;
  }

  function emitScanEvent(event, extra = {}) {
    const payload = {
      event,
      scanId: scanState.scanId,
      status: scanState.status,
      speed: scanState.speed,
      phase: scanState.phase,
      account: scanState.account,
      collectedFollowers: scanState.collectedFollowers,
      expectedFollowers: scanState.expectedFollowers,
      collectedFollowing: scanState.collectedFollowing,
      expectedFollowing: scanState.expectedFollowing,
      retryInSeconds: scanState.retryInSeconds,
      message: scanState.message,
      errorCode: scanState.errorCode,
      ...extra
    };
    try {
      chrome.runtime.sendMessage({ type: 'SCAN_EVENT', payload }, () => {
        void chrome.runtime.lastError;
      });
    } catch {
      // Extension context may be reloading
    }
  }

  async function sleepInterruptible(ms) {
    const step = 250;
    let elapsed = 0;
    while (elapsed < ms) {
      if (scanState.cancelRequested) {
        throw createAbortError('CANCELLED', 'Varredura cancelada pelo usuário.');
      }
      await waitIfPaused();
      const chunk = Math.min(step, ms - elapsed);
      await new Promise((r) => setTimeout(r, chunk));
      elapsed += chunk;
    }
  }

  async function waitIfPaused() {
    while (scanState.pauseRequested && !scanState.cancelRequested) {
      await new Promise((resolve) => {
        scanState.pauseWaiters.push(resolve);
      });
    }
    if (scanState.cancelRequested) {
      throw createAbortError('CANCELLED', 'Varredura cancelada pelo usuário.');
    }
  }

  function flushPauseWaiters() {
    const waiters = scanState.pauseWaiters.splice(0, scanState.pauseWaiters.length);
    for (const resolve of waiters) resolve();
  }

  function createAbortError(code, message) {
    const err = new Error(message);
    err.code = code;
    return err;
  }

  const RESERVED_SLUGS = new Set([
    'explore', 'reels', 'direct', 'accounts', 'stories', 'p', 'reel', 'tv',
    'notifications', 'create', 'about', 'legal', 'privacy', 'meta', 'threads',
    'a', 'api', 'graphql'
  ]);

  function extractProfileSlugFromHref(href) {
    if (typeof href !== 'string') return '';
    const clean = href.split('?')[0].split('#')[0].trim();
    const m = clean.match(/^\/([a-zA-Z0-9._]+)\/?$/);
    if (!m) return '';
    const candidate = m[1].toLowerCase();
    return RESERVED_SLUGS.has(candidate) ? '' : candidate;
  }

  function findViewerObjRecursive(node, dsUserId, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 12) return null;
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = findViewerObjRecursive(item, dsUserId, depth + 1);
        if (found) return found;
      }
      return null;
    }

    if (
      typeof node.username === 'string' &&
      node.username.trim() &&
      ((node.id != null && String(node.id) === String(dsUserId)) ||
        (node.pk != null && String(node.pk) === String(dsUserId)))
    ) {
      return node;
    }

    if (node.PolarisViewer && typeof node.PolarisViewer === 'object') {
      const pv = node.PolarisViewer.data || node.PolarisViewer;
      if (typeof pv?.username === 'string' && pv.username.trim()) {
        return pv;
      }
    }

    for (const val of Object.values(node)) {
      if (val && typeof val === 'object') {
        const found = findViewerObjRecursive(val, dsUserId, depth + 1);
        if (found) return found;
      }
    }
    return null;
  }

  function extractViewerFromPageScripts(dsUserId) {
    const scripts = Array.from(document.querySelectorAll('script[type="application/json"], script:not([src])'));
    const escapedId = String(dsUserId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const reIdFirst = new RegExp(`"(?:id|pk)"\\s*:\\s*"?${escapedId}"?[^}]{0,400}"username"\\s*:\\s*"([a-zA-Z0-9._]+)"`);
    const reUserFirst = new RegExp(`"username"\\s*:\\s*"([a-zA-Z0-9._]+)"[^}]{0,400}"(?:id|pk)"\\s*:\\s*"?${escapedId}"?`);

    for (const script of scripts) {
      const text = script.textContent || '';
      if (!text.includes('PolarisViewer') && !text.includes(String(dsUserId))) continue;

      if (script.type === 'application/json') {
        try {
          const parsed = JSON.parse(text);
          const viewer = findViewerObjRecursive(parsed, dsUserId);
          if (viewer?.username) {
            return {
              username: String(viewer.username).trim().toLowerCase(),
              fullName: typeof viewer.full_name === 'string' ? viewer.full_name : '',
              profilePicUrl: typeof viewer.profile_pic_url === 'string' ? viewer.profile_pic_url : ''
            };
          }
        } catch {
          // Ignore malformed inline JSON and try regex below
        }
      }

      const m = text.match(reIdFirst) || text.match(reUserFirst);
      if (m && m[1]) {
        return {
          username: m[1].trim().toLowerCase(),
          fullName: '',
          profilePicUrl: ''
        };
      }
    }
    return null;
  }

  function extractDomUsernameFallback() {
    // Estratégia 1: bloco "Trocar" / "Switch" no feed direito
    const switchNodes = Array.from(document.querySelectorAll('button, [role="button"], a, span'));
    for (const node of switchNodes) {
      const label = (node.textContent || '').trim().toLowerCase();
      if (label !== 'trocar' && label !== 'switch') continue;
      let parent = node.parentElement;
      for (let i = 0; i < 4 && parent; i++) {
        const links = parent.querySelectorAll('a[href^="/"]');
        for (const a of links) {
          const slug = extractProfileSlugFromHref(a.getAttribute('href') || '');
          if (slug) return slug;
        }
        parent = parent.parentElement;
      }
    }

    // Estratégia 2: barra lateral esquerda / navigation com avatar ou links de perfil
    const allLinks = Array.from(document.querySelectorAll('a[href^="/"]'));
    for (const a of allLinks) {
      const slug = extractProfileSlugFromHref(a.getAttribute('href') || '');
      if (!slug) continue;
      const hasImg = Boolean(a.querySelector('img[alt]'));
      const inNav = Boolean(a.closest('[role="navigation"], nav, header'));
      const rect = typeof a.getBoundingClientRect === 'function' ? a.getBoundingClientRect() : null;
      const inLeftRail = rect ? (rect.left >= 0 && rect.left < 280 && rect.width > 0 && rect.height > 0) : false;
      if ((inLeftRail && hasImg) || (inNav && hasImg)) {
        return slug;
      }
    }
    for (const a of allLinks) {
      if (!a.closest('[role="navigation"], nav, header')) continue;
      const slug = extractProfileSlugFromHref(a.getAttribute('href') || '');
      if (slug) return slug;
    }

    // Estratégia 3: página do próprio perfil (link "Editar perfil")
    if (document.querySelector('a[href^="/accounts/edit"]')) {
      const pathSlug = extractProfileSlugFromHref(window.location.pathname || '');
      if (pathSlug) return pathSlug;
    }

    return '';
  }

  async function enrichAccountWithWebProfileInfo(account, headers) {
    if (!account?.username || account.followerCount !== null) {
      return account;
    }
    try {
      const res = await fetch(
        `https://www.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(account.username)}`,
        { method: 'GET', headers, credentials: 'include' }
      );
      if (res.ok) {
        const data = await res.json();
        const user = data?.data?.user;
        if (user) {
          return {
            userId: user.id ? String(user.id) : account.userId,
            username: account.username,
            fullName: account.fullName || user.full_name || '',
            profilePicUrl: account.profilePicUrl || user.profile_pic_url_hd || user.profile_pic_url || '',
            followerCount: typeof user.edge_followed_by?.count === 'number' ? user.edge_followed_by.count : null,
            followingCount: typeof user.edge_follow?.count === 'number' ? user.edge_follow.count : null
          };
        }
      }
    } catch {
      // Optional enrichment failure is non-fatal
    }
    return account;
  }

  async function fetchLoggedInUser() {
    const dsUserId = getCookie('ds_user_id');
    if (!dsUserId) {
      return {
        ok: false,
        errorCode: 'NOT_LOGGED_IN',
        message: 'Nenhuma sessão do Instagram encontrada. Faça login na sua conta na aba do Instagram.'
      };
    }

    const headers = buildHeaders();
    let detected = null;

    // 1. JSON embutido na página (PolarisViewer / dsUserId)
    const fromScripts = extractViewerFromPageScripts(dsUserId);
    if (fromScripts?.username) {
      detected = {
        userId: String(dsUserId),
        username: fromScripts.username,
        fullName: fromScripts.fullName || '',
        profilePicUrl: fromScripts.profilePicUrl || '',
        followerCount: null,
        followingCount: null
      };
    }

    // 2. Endpoint web oficial: accounts/edit/web_form_data/
    if (!detected) {
      try {
        const res = await fetch('https://www.instagram.com/api/v1/accounts/edit/web_form_data/', {
          method: 'GET',
          headers,
          credentials: 'include'
        });
        if (res.ok) {
          const data = await res.json();
          const uname = data?.form_data?.username;
          if (uname) {
            detected = {
              userId: String(dsUserId),
              username: String(uname).trim().toLowerCase(),
              fullName: data?.form_data?.first_name || '',
              profilePicUrl: '',
              followerCount: null,
              followingCount: null
            };
          }
        }
      } catch {
        // Try next strategy
      }
    }

    // 3. GraphQL viewer query
    if (!detected) {
      try {
        const params = new URLSearchParams({
          query_hash: 'c9100bf9110dd6361671f113dd02e7d6',
          variables: JSON.stringify({ user_id: String(dsUserId), include_reel: true })
        });
        const res = await fetch(`https://www.instagram.com/graphql/query/?${params.toString()}`, {
          method: 'GET',
          headers,
          credentials: 'include'
        });
        if (res.ok) {
          const data = await res.json();
          const u = data?.data?.user?.reel?.user;
          if (u?.username) {
            detected = {
              userId: String(u.id || dsUserId),
              username: String(u.username).trim().toLowerCase(),
              fullName: u.full_name || '',
              profilePicUrl: u.profile_pic_url || '',
              followerCount: null,
              followingCount: null
            };
          }
        }
      } catch {
        // Try next strategy
      }
    }

    // 4. DOM moderno (bloco "Trocar", barra lateral esquerda, página de perfil)
    if (!detected) {
      const domUsername = extractDomUsernameFallback();
      if (domUsername) {
        detected = {
          userId: String(dsUserId),
          username: domUsername,
          fullName: '',
          profilePicUrl: '',
          followerCount: null,
          followingCount: null
        };
      }
    }

    // 5. Fallbacks antigos REST v1
    if (!detected) {
      try {
        const res = await fetch(`https://www.instagram.com/api/v1/users/${encodeURIComponent(dsUserId)}/info/`, {
          method: 'GET',
          headers,
          credentials: 'include'
        });
        if (res.ok) {
          const data = await res.json();
          const user = data?.user;
          if (user?.username) {
            detected = {
              userId: String(user.pk || dsUserId),
              username: String(user.username).toLowerCase(),
              fullName: user.full_name || '',
              profilePicUrl: user.profile_pic_url || '',
              followerCount: typeof user.follower_count === 'number' ? user.follower_count : null,
              followingCount: typeof user.following_count === 'number' ? user.following_count : null
            };
          }
        }
      } catch {
        // Try current_user
      }
    }

    if (!detected) {
      try {
        const res = await fetch('https://www.instagram.com/api/v1/accounts/current_user/?edit=true', {
          method: 'GET',
          headers,
          credentials: 'include'
        });
        if (res.ok) {
          const data = await res.json();
          const user = data?.user;
          if (user?.username) {
            detected = {
              userId: String(user.pk || dsUserId),
              username: String(user.username).toLowerCase(),
              fullName: user.full_name || '',
              profilePicUrl: user.profile_pic_url || '',
              followerCount: null,
              followingCount: null
            };
          }
        }
      } catch {
        // Fallback below
      }
    }

    // Enriquecimento opcional via web_profile_info
    if (detected) {
      const enriched = await enrichAccountWithWebProfileInfo(detected, headers);
      return { ok: true, account: enriched };
    }

    // Fallback final: se ds_user_id existe, nunca bloquear a varredura
    return {
      ok: true,
      account: {
        userId: String(dsUserId),
        username: `conta_${dsUserId}`,
        fullName: '',
        profilePicUrl: '',
        followerCount: null,
        followingCount: null
      }
    };
  }

  function mapRestUser(u) {
    if (!u || !u.username) return null;
    return {
      id: u.pk != null ? String(u.pk) : (u.id != null ? String(u.id) : null),
      username: String(u.username).trim().toLowerCase(),
      fullName: typeof u.full_name === 'string' ? u.full_name : '',
      profilePicUrl: typeof u.profile_pic_url === 'string' ? u.profile_pic_url : '',
      isVerified: typeof u.is_verified === 'boolean' ? u.is_verified : null,
      isPrivate: typeof u.is_private === 'boolean' ? u.is_private : null,
      followedAt: null
    };
  }

  function mapGraphqlNode(node) {
    if (!node || !node.username) return null;
    return {
      id: node.id != null ? String(node.id) : null,
      username: String(node.username).trim().toLowerCase(),
      fullName: typeof node.full_name === 'string' ? node.full_name : '',
      profilePicUrl: typeof node.profile_pic_url === 'string' ? node.profile_pic_url : '',
      isVerified: typeof node.is_verified === 'boolean' ? node.is_verified : null,
      isPrivate: typeof node.is_private === 'boolean' ? node.is_private : null,
      followedAt: null
    };
  }

  function isAuthOrChallengePayload(status, data) {
    if (status === 401) return true;
    const msg = String(data?.message || '').toLowerCase();
    return (
      msg.includes('login_required') ||
      msg.includes('challenge_required') ||
      msg.includes('checkpoint_required') ||
      Boolean(data?.challenge_url)
    );
  }

  function isRateLimitPayload(status, data) {
    if (status === 429) return true;
    if (data?.spam === true) return true;
    const msg = String(data?.message || '').toLowerCase();
    return (
      msg.includes('rate limit') ||
      msg.includes('wait a few minutes') ||
      msg.includes('please wait') ||
      msg.includes('feedback_required')
    );
  }

  async function requestWithRateLimitHandling(fetchFn) {
    let attempt = 0;
    while (true) {
      if (scanState.cancelRequested) {
        throw createAbortError('CANCELLED', 'Varredura cancelada pelo usuário.');
      }
      await waitIfPaused();

      const res = await fetchFn();
      let data = null;
      try {
        data = await res.json();
      } catch {
        data = null;
      }

      if (isAuthOrChallengePayload(res.status, data)) {
        throw createAbortError(
          'AUTH_REQUIRED',
          'O Instagram solicitou verificação ou novo login. Confira a aba do Instagram.'
        );
      }

      if (isRateLimitPayload(res.status, data)) {
        if (attempt >= RATE_LIMIT_BACKOFF_SECONDS.length) {
          // Pause gracefully so user can resume later or import ZIP
          scanState.pauseRequested = true;
          scanState.status = 'paused';
          scanState.retryInSeconds = 0;
          scanState.message =
            'Limite de requisições do Instagram (429) atingido. Aguarde alguns minutos para retomar ou importe o ZIP oficial.';
          emitScanEvent('progress');
          await waitIfPaused();
          attempt = 0;
          scanState.status = 'running';
          scanState.message = 'Retomando varredura...';
          emitScanEvent('progress');
          continue;
        }

        const waitSecs = RATE_LIMIT_BACKOFF_SECONDS[attempt];
        attempt += 1;
        scanState.status = 'rate_limited';
        for (let s = waitSecs; s > 0; s--) {
          if (scanState.cancelRequested) {
            throw createAbortError('CANCELLED', 'Varredura cancelada pelo usuário.');
          }
          await waitIfPaused();
          scanState.retryInSeconds = s;
          scanState.message = `Limite temporário do Instagram (429). Tentando novamente em ${s}s...`;
          emitScanEvent('progress');
          await new Promise((r) => setTimeout(r, 1000));
        }
        scanState.retryInSeconds = 0;
        scanState.status = 'running';
        scanState.message = 'Retomando coleta após pausa de segurança...';
        emitScanEvent('progress');
        continue;
      }

      return { ok: res.ok, status: res.status, data };
    }
  }

  async function fetchListViaRest(kind, userId, preset) {
    const users = [];
    const seenUsernames = new Set();
    const seenCursors = new Set();
    let maxId = '';
    let pageCount = 0;

    while (true) {
      await waitIfPaused();
      if (scanState.cancelRequested) {
        throw createAbortError('CANCELLED', 'Varredura cancelada pelo usuário.');
      }

      const base = `https://www.instagram.com/api/v1/friendships/${encodeURIComponent(userId)}/${kind}/`;
      const params = new URLSearchParams({ count: '50' });
      if (kind === 'followers') {
        params.set('search_surface', 'follow_list_page');
      }
      if (maxId) {
        params.set('max_id', maxId);
      }

      const { ok, status, data } = await requestWithRateLimitHandling(() =>
        fetch(`${base}?${params.toString()}`, {
          method: 'GET',
          headers: buildHeaders(),
          credentials: 'include'
        })
      );

      if (!ok || !data || !Array.isArray(data.users)) {
        const err = new Error(`REST ${kind} indisponível (HTTP ${status}).`);
        err.httpStatus = status;
        err.fallbackToGraphql = status === 404 || status === 403 || status === 400 || !Array.isArray(data?.users);
        throw err;
      }

      for (const raw of data.users) {
        const mapped = mapRestUser(raw);
        if (mapped && !seenUsernames.has(mapped.username)) {
          seenUsernames.add(mapped.username);
          users.push(mapped);
        }
      }

      if (kind === 'followers') {
        scanState.collectedFollowers = users.length;
      } else {
        scanState.collectedFollowing = users.length;
      }
      scanState.message =
        kind === 'followers'
          ? `Coletando seguidores (${users.length})...`
          : `Coletando seguindo (${users.length})...`;
      emitScanEvent('progress');

      const nextMaxId = data.next_max_id ? String(data.next_max_id) : '';
      if (!nextMaxId || seenCursors.has(nextMaxId)) {
        break;
      }
      seenCursors.add(nextMaxId);
      maxId = nextMaxId;
      pageCount += 1;

      const delay = randomBetween(preset.pageDelayMin, preset.pageDelayMax);
      await sleepInterruptible(delay);

      if (pageCount % preset.pauseEveryPages === 0) {
        const pauseMs = randomBetween(preset.longPauseMin, preset.longPauseMax);
        scanState.message = `Pausa de segurança para evitar bloqueio (${Math.round(pauseMs / 1000)}s)...`;
        emitScanEvent('progress');
        await sleepInterruptible(pauseMs);
      }
    }

    return users;
  }

  async function fetchListViaGraphql(kind, userId, preset) {
    const queryHash = GRAPHQL_HASHES[kind];
    const edgeField = kind === 'followers' ? 'edge_followed_by' : 'edge_follow';
    const users = [];
    const seenUsernames = new Set();
    const seenCursors = new Set();
    let after = null;
    let pageCount = 0;

    while (true) {
      await waitIfPaused();
      if (scanState.cancelRequested) {
        throw createAbortError('CANCELLED', 'Varredura cancelada pelo usuário.');
      }

      const variables = {
        id: String(userId),
        include_reel: false,
        fetch_mutual: false,
        first: 50
      };
      if (after) variables.after = after;

      const params = new URLSearchParams({
        query_hash: queryHash,
        variables: JSON.stringify(variables)
      });

      const { ok, status, data } = await requestWithRateLimitHandling(() =>
        fetch(`https://www.instagram.com/graphql/query/?${params.toString()}`, {
          method: 'GET',
          headers: buildHeaders(),
          credentials: 'include'
        })
      );

      const container = data?.data?.user?.[edgeField];
      if (!ok || !container || !Array.isArray(container.edges)) {
        throw createAbortError('API_ERROR', `Falha ao ler ${kind} via GraphQL (HTTP ${status}).`);
      }

      for (const edge of container.edges) {
        const mapped = mapGraphqlNode(edge?.node);
        if (mapped && !seenUsernames.has(mapped.username)) {
          seenUsernames.add(mapped.username);
          users.push(mapped);
        }
      }

      if (kind === 'followers') {
        scanState.collectedFollowers = users.length;
        if (typeof container.count === 'number' && !scanState.expectedFollowers) {
          scanState.expectedFollowers = container.count;
        }
      } else {
        scanState.collectedFollowing = users.length;
        if (typeof container.count === 'number' && !scanState.expectedFollowing) {
          scanState.expectedFollowing = container.count;
        }
      }
      scanState.message =
        kind === 'followers'
          ? `Coletando seguidores (${users.length})...`
          : `Coletando seguindo (${users.length})...`;
      emitScanEvent('progress');

      const pageInfo = container.page_info;
      const nextCursor = pageInfo?.has_next_page && pageInfo?.end_cursor ? String(pageInfo.end_cursor) : '';
      if (!nextCursor || seenCursors.has(nextCursor)) {
        break;
      }
      seenCursors.add(nextCursor);
      after = nextCursor;
      pageCount += 1;

      const delay = randomBetween(preset.pageDelayMin, preset.pageDelayMax);
      await sleepInterruptible(delay);

      if (pageCount % preset.pauseEveryPages === 0) {
        const pauseMs = randomBetween(preset.longPauseMin, preset.longPauseMax);
        scanState.message = `Pausa de segurança para evitar bloqueio (${Math.round(pauseMs / 1000)}s)...`;
        emitScanEvent('progress');
        await sleepInterruptible(pauseMs);
      }
    }

    return users;
  }

  async function fetchListWithFallback(kind, userId, preset) {
    try {
      return await fetchListViaRest(kind, userId, preset);
    } catch (err) {
      if (err?.fallbackToGraphql && !scanState.cancelRequested) {
        try {
          return await fetchListViaGraphql(kind, userId, preset);
        } catch (gqlErr) {
          const restStatus = err?.httpStatus != null ? err.httpStatus : '?';
          throw createAbortError(
            gqlErr?.code || 'API_ERROR',
            `Falha ao coletar ${kind}: REST HTTP ${restStatus}; ${gqlErr?.message || 'GraphQL indisponível'}`
          );
        }
      }
      throw err;
    }
  }

  async function runScan(speed) {
    const preset = SPEED_PRESETS[speed] || SPEED_PRESETS.safe;
    scanState.active = true;
    scanState.scanId = `scan_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    scanState.status = 'running';
    scanState.speed = speed === 'normal' ? 'normal' : 'safe';
    scanState.phase = 'followers';
    scanState.collectedFollowers = 0;
    scanState.expectedFollowers = null;
    scanState.collectedFollowing = 0;
    scanState.expectedFollowing = null;
    scanState.retryInSeconds = 0;
    scanState.errorCode = null;
    scanState.cancelRequested = false;
    scanState.pauseRequested = false;
    scanState.message = 'Identificando conta logada...';
    emitScanEvent('started');

    try {
      const detection = await fetchLoggedInUser();
      if (!detection.ok) {
        throw createAbortError(detection.errorCode || 'NOT_LOGGED_IN', detection.message);
      }

      const account = detection.account;
      scanState.account = account;
      scanState.expectedFollowers = account.followerCount;
      scanState.expectedFollowing = account.followingCount;
      scanState.message = `Iniciando coleta de @${account.username}...`;
      emitScanEvent('progress');

      scanState.phase = 'followers';
      const followers = await fetchListWithFallback('followers', account.userId, preset);

      if (scanState.cancelRequested) {
        throw createAbortError('CANCELLED', 'Varredura cancelada pelo usuário.');
      }

      scanState.phase = 'following';
      scanState.message = 'Iniciando coleta de quem você segue...';
      emitScanEvent('progress');
      await sleepInterruptible(randomBetween(1200, 2200));

      const following = await fetchListWithFallback('following', account.userId, preset);

      if (scanState.cancelRequested) {
        throw createAbortError('CANCELLED', 'Varredura cancelada pelo usuário.');
      }

      scanState.active = false;
      scanState.status = 'complete';
      scanState.message = 'Verificação concluída!';
      emitScanEvent('complete', {
        account,
        followers,
        following
      });
    } catch (err) {
      scanState.active = false;
      const code = err?.code || 'SCAN_ERROR';
      if (code === 'CANCELLED') {
        scanState.status = 'cancelled';
        scanState.message = 'Varredura cancelada.';
        emitScanEvent('cancelled');
      } else {
        scanState.status = 'error';
        scanState.errorCode = code;
        scanState.message = err?.message || 'Erro inesperado durante a varredura.';
        emitScanEvent('error');
      }
    } finally {
      scanState.pauseRequested = false;
      flushPauseWaiters();
    }
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message.type !== 'string') return false;

    if (message.type === 'PING') {
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'GET_LOGGED_IN_USER') {
      fetchLoggedInUser()
        .then((res) => sendResponse(res))
        .catch((err) =>
          sendResponse({
            ok: false,
            errorCode: 'ACCOUNT_DETECT_FAILED',
            message: err?.message || 'Erro ao detectar conta logada.'
          })
        );
      return true;
    }

    if (message.type === 'GET_SCAN_STATE') {
      sendResponse({
        ok: true,
        state: {
          active: scanState.active,
          scanId: scanState.scanId,
          status: scanState.status,
          speed: scanState.speed,
          phase: scanState.phase,
          account: scanState.account,
          collectedFollowers: scanState.collectedFollowers,
          expectedFollowers: scanState.expectedFollowers,
          collectedFollowing: scanState.collectedFollowing,
          expectedFollowing: scanState.expectedFollowing,
          retryInSeconds: scanState.retryInSeconds,
          message: scanState.message,
          errorCode: scanState.errorCode
        }
      });
      return false;
    }

    if (message.type === 'START_SCAN') {
      if (scanState.active) {
        sendResponse({ ok: false, errorCode: 'ALREADY_RUNNING', message: 'Já existe uma varredura em andamento.' });
        return false;
      }
      const speed = message.speed === 'normal' ? 'normal' : 'safe';
      runScan(speed);
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'PAUSE_SCAN') {
      if (!scanState.active) {
        sendResponse({ ok: false });
        return false;
      }
      scanState.pauseRequested = true;
      scanState.status = 'paused';
      scanState.message = 'Varredura pausada.';
      emitScanEvent('progress');
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'RESUME_SCAN') {
      if (!scanState.active) {
        sendResponse({ ok: false });
        return false;
      }
      scanState.pauseRequested = false;
      scanState.status = 'running';
      scanState.message = 'Retomando varredura...';
      flushPauseWaiters();
      emitScanEvent('progress');
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'CANCEL_SCAN') {
      if (!scanState.active) {
        sendResponse({ ok: false });
        return false;
      }
      scanState.cancelRequested = true;
      scanState.pauseRequested = false;
      flushPauseWaiters();
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });
})();
