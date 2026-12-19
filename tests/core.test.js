import { compareSnapshots, dedupeUsers, filterAndSortUsers, normalizeUsername } from '../src/shared/comparator.js';
import { buildBackupJson, escapeCsvCell, usersToCsv, usersToJson, validateBackupJson } from '../src/shared/exporter.js';
import {
  detectAccountUsernameFromPersonalInfo,
  extractUsernameFromHref,
  parseInstagramHtml,
  parseInstagramListJson,
  parseUploadedFiles
} from '../src/shared/ig-export-parser.js';
import {
  clearAccountSnapshots,
  deleteAccount,
  exportAllData,
  importBackupData,
  listAccounts,
  listSnapshots,
  saveSnapshot,
  toggleWhitelist,
  upsertAccount
} from '../src/shared/storage.js';
import { readZipEntries } from '../src/shared/zip-reader.js';

const tests = [];

function test(name, fn) {
  tests.push({ name, fn });
}

function assert(cond, msg = 'Assertion failed') {
  if (!cond) throw new Error(msg);
}

function assertEqual(actual, expected, msg = '') {
  if (actual !== expected) {
    throw new Error(`${msg ? msg + ': ' : ''}esperado ${JSON.stringify(expected)}, obtido ${JSON.stringify(actual)}`);
  }
}

function assertDeepEqual(actual, expected, msg = '') {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) {
    throw new Error(`${msg ? msg + ': ' : ''}esperado ${b}, obtido ${a}`);
  }
}

async function assertRejects(promiseOrFn, regex) {
  let threw = false;
  try {
    const p = typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn;
    await p;
  } catch (err) {
    threw = true;
    if (regex && !regex.test(String(err?.message || err))) {
      throw new Error(`Mensagem de erro "${err?.message}" não bate com ${regex}`);
    }
  }
  if (!threw) {
    throw new Error('Esperava que a função rejeitasse, mas resolveu sem erro.');
  }
}

// --- Helper para criar ZIP em memória no browser ---
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  crcTable[n] = c >>> 0;
}
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

async function deflateRawBytes(bytes) {
  const cs = new CompressionStream('deflate-raw');
  const writer = cs.writable.getWriter();
  const wp = writer.write(bytes).then(() => writer.close());
  const reader = cs.readable.getReader();
  const chunks = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  await wp;
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function concatArrays(parts) {
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

async function buildZipBuffer(entries) {
  const enc = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.name);
    const rawBytes = typeof entry.content === 'string' ? enc.encode(entry.content) : entry.content;
    const method = entry.method === 0 ? 0 : 8;
    const dataBytes = method === 0 ? rawBytes : await deflateRawBytes(rawBytes);
    const crc = crc32(rawBytes);

    const loc = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(loc.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, dataBytes.length, true);
    lv.setUint32(22, rawBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    loc.set(nameBytes, 30);

    localParts.push(loc, dataBytes);

    const cen = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cen.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(12, method, true);
    // Note: in CEN header compressionMethod is at offset 10
    cv.setUint16(10, method, true);
    cv.setUint16(12, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, dataBytes.length, true);
    cv.setUint32(24, rawBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cen.set(nameBytes, 46);

    centralParts.push(cen);
    offset += loc.length + dataBytes.length;
  }

  const centralDir = concatArrays(centralParts);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralDir.length, true);
  ev.setUint32(16, offset, true);

  return concatArrays([...localParts, centralDir, eocd]).buffer;
}

// =========================================================
// 1. comparator.js tests
// =========================================================
test('comparator: normalização e deduplicação preservando metadados ricos', () => {
  assertEqual(normalizeUsername('  @Joao.Silva '), 'joao.silva');
  const deduped = dedupeUsers([
    { username: '@Alice', fullName: '', isVerified: null },
    { username: 'alice', id: '101', fullName: 'Alice Souza', isVerified: true, isPrivate: false },
    { username: '  ', fullName: 'Inválido' }
  ]);
  assertEqual(deduped.length, 1);
  assertEqual(deduped[0].id, '101');
  assertEqual(deduped[0].fullName, 'Alice Souza');
  assertEqual(deduped[0].isVerified, true);
});

test('comparator: todas as categorias + whitelist + deltas + matching por ID quando troca @username', () => {
  const baseline = {
    followers: [
      { id: '1', username: 'mutual_user', fullName: 'Mutual' },
      { id: '2', username: 'old_handle', fullName: 'Trocou Arroba' },
      { id: '3', username: 'saiu_fora', fullName: 'Deixou de Seguir' }
    ],
    following: [
      { id: '1', username: 'mutual_user' },
      { id: '4', username: 'famoso_ignorado' }
    ]
  };

  const current = {
    followers: [
      { id: '1', username: 'mutual_user', fullName: 'Mutual', isVerified: false, isPrivate: false },
      { id: '2', username: 'new_handle', fullName: 'Trocou Arroba', isVerified: true, isPrivate: true },
      { id: '5', username: 'novo_fa', fullName: 'Novo Seguidor', isVerified: false, isPrivate: false }
    ],
    following: [
      { id: '1', username: 'mutual_user', isVerified: false, isPrivate: false },
      { id: '4', username: 'famoso_ignorado', isVerified: true, isPrivate: false },
      { id: '6', username: 'nao_retribui', isVerified: false, isPrivate: true }
    ]
  };

  const res = compareSnapshots(current, baseline, ['famoso_ignorado']);
  assertDeepEqual(res.notFollowingBack.map((u) => u.username), ['famoso_ignorado', 'nao_retribui']);
  assertEqual(res.stats.notFollowingBackCount, 2);
  assertEqual(res.stats.notFollowingBackVisibleCount, 1);
  assertEqual(res.stats.whitelistedHiddenCount, 1);

  assertDeepEqual(res.youDontFollowBack.map((u) => u.username), ['new_handle', 'novo_fa']);
  assertDeepEqual(res.mutuals.map((u) => u.username), ['mutual_user']);
  // id '2' mudou de @old_handle para @new_handle — NÃO deve ser acusado como unfollower nem novo seguidor!
  assertDeepEqual(res.unfollowers.map((u) => u.username), ['saiu_fora']);
  assertDeepEqual(res.newFollowers.map((u) => u.username), ['novo_fa']);
  assertEqual(res.stats.followersDelta, 0);
  assertEqual(res.stats.followingDelta, 1);
});

test('comparator: comparação mista (coleta direta com IDs vs ZIP sem IDs)', () => {
  const zipBaseline = {
    followers: [{ username: 'ana' }, { username: 'bruno' }],
    following: [{ username: 'ana' }]
  };
  const directCurrent = {
    followers: [{ id: '10', username: 'ana' }, { id: '12', username: 'carla' }],
    following: [{ id: '10', username: 'ana' }]
  };
  const res = compareSnapshots(directCurrent, zipBaseline, []);
  assertDeepEqual(res.unfollowers.map((u) => u.username), ['bruno']);
  assertDeepEqual(res.newFollowers.map((u) => u.username), ['carla']);
});

test('comparator: busca sem acentos, filtros e ordenação', () => {
  const users = [
    { username: 'zeca', fullName: 'José Álvares', isVerified: true, isPrivate: false, followedAt: 100, isWhitelisted: false },
    { username: 'ana', fullName: 'Ana Clara', isVerified: false, isPrivate: true, followedAt: 300, isWhitelisted: true },
    { username: 'bruno', fullName: 'Bruno Dias', isVerified: false, isPrivate: false, followedAt: 200, isWhitelisted: false }
  ];

  const accentSearch = filterAndSortUsers(users, { query: 'alvares' });
  assertDeepEqual(accentSearch.map((u) => u.username), ['zeca']);

  const verifiedOnly = filterAndSortUsers(users, { verifiedFilter: 'verified' });
  assertDeepEqual(verifiedOnly.map((u) => u.username), ['zeca']);

  const privateOnly = filterAndSortUsers(users, { privacyFilter: 'private' });
  assertDeepEqual(privateOnly.map((u) => u.username), ['ana']);

  const hideWlZa = filterAndSortUsers(users, { hideWhitelisted: true, sortBy: 'za' });
  assertDeepEqual(hideWlZa.map((u) => u.username), ['zeca', 'bruno']);

  const recentOrder = filterAndSortUsers(users, { sortBy: 'recent' });
  assertDeepEqual(recentOrder.map((u) => u.username), ['ana', 'bruno', 'zeca']);
});

// =========================================================
// 2. zip-reader.js tests
// =========================================================
test('zip-reader: lê arquivos stored (método 0) e deflate-raw (método 8)', async () => {
  const buf = await buildZipBuffer([
    { name: 'pasta/stored.txt', content: 'olá stored!', method: 0 },
    { name: 'pasta/deflated.json', content: JSON.stringify({ hello: 'deflate', count: 42 }), method: 8 }
  ]);
  const entries = readZipEntries(buf);
  assertEqual(entries.length, 2);
  assertEqual(await entries[0].getText(), 'olá stored!');
  assertDeepEqual(JSON.parse(await entries[1].getText()), { hello: 'deflate', count: 42 });
});

// =========================================================
// 3. ig-export-parser.js tests
// =========================================================
test('ig-export-parser: ZIP oficial com followers_1 + followers_2 + following formato novo 2025/2026 + personal_information', async () => {
  assertEqual(extractUsernameFromHref('https://www.instagram.com/_u/Maria.Dev/'), 'maria.dev');
  assertEqual(extractUsernameFromHref('https://www.instagram.com/explore/'), '');

  const followers1 = [
    { string_list_data: [{ href: 'https://www.instagram.com/joao', value: 'joao', timestamp: 1700000000 }] }
  ];
  const followers2 = [
    { title: 'maria.dev', string_list_data: [{ href: 'https://www.instagram.com/_u/maria.dev', timestamp: 1700000500 }] }
  ];
  const following = {
    relationships_following: [
      { title: 'joao', string_list_data: [{ href: 'https://www.instagram.com/_u/joao', timestamp: 1700000100 }] },
      { title: '', string_list_data: [{ href: 'https://www.instagram.com/_u/sem_titulo', timestamp: 1700000200 }] }
    ]
  };
  const personalInfo = {
    profile_user: [{ string_map_data: { Username: { value: 'MinhaContaIG' } } }]
  };

  assertEqual(detectAccountUsernameFromPersonalInfo(personalInfo), 'minhacontaig');

  const zipBuf = await buildZipBuffer([
    { name: 'connections/followers_and_following/followers_1.json', content: JSON.stringify(followers1), method: 8 },
    { name: 'connections/followers_and_following/followers_2.json', content: JSON.stringify(followers2), method: 8 },
    { name: 'connections/followers_and_following/following.json', content: JSON.stringify(following), method: 8 },
    { name: 'personal_information/personal_information/personal_information.json', content: JSON.stringify(personalInfo), method: 8 }
  ]);

  const parsed = await parseUploadedFiles([
    { name: 'instagram-export.zip', arrayBuffer: async () => zipBuf }
  ]);

  assertEqual(parsed.kind, 'export');
  assertEqual(parsed.source, 'zip');
  assertEqual(parsed.detectedUsername, 'minhacontaig');
  assertDeepEqual(parsed.followers.map((u) => u.username), ['joao', 'maria.dev']);
  assertDeepEqual(parsed.following.map((u) => u.username), ['joao', 'sem_titulo']);
  assertEqual(parsed.followers[0].followedAt, 1700000000 * 1000);
});

test('ig-export-parser: JSONs soltos, fallback HTML e backup da extensão', async () => {
  const looseParsed = await parseUploadedFiles([
    {
      name: 'followers_1.json',
      text: async () => JSON.stringify([{ string_list_data: [{ value: 'user1', timestamp: 1700000000 }] }])
    },
    {
      name: 'following.json',
      text: async () => JSON.stringify({ relationships_following: [{ title: 'user2', string_list_data: [{ href: 'https://www.instagram.com/_u/user2' }] }] })
    }
  ]);
  assertDeepEqual(looseParsed.followers.map((u) => u.username), ['user1']);
  assertDeepEqual(looseParsed.following.map((u) => u.username), ['user2']);

  const htmlParsed = await parseUploadedFiles([
    {
      name: 'followers_1.html',
      text: async () => '<a href="https://www.instagram.com/_u/alice_html">alice</a><a href="https://www.instagram.com/p/123">post</a>'
    },
    {
      name: 'following.html',
      text: async () => '<a href="https://www.instagram.com/bob_html/">bob</a>'
    }
  ]);
  assertEqual(htmlParsed.source, 'html');
  assertDeepEqual(htmlParsed.followers.map((u) => u.username), ['alice_html']);
  assertDeepEqual(htmlParsed.following.map((u) => u.username), ['bob_html']);

  const backupObj = buildBackupJson({ accounts: [], snapshots: [] });
  const backupParsed = await parseUploadedFiles([
    { name: 'backup.json', text: async () => JSON.stringify(backupObj) }
  ]);
  assertEqual(backupParsed.kind, 'backup');
});

test('ig-export-parser: erro amigável quando falta lista de following', async () => {
  const listOnly = parseInstagramListJson([{ string_list_data: [{ value: 'only_one' }] }]);
  assertEqual(listOnly.length, 1);

  await assertRejects(
    parseUploadedFiles([
      { name: 'followers_1.json', text: async () => JSON.stringify([{ string_list_data: [{ value: 'only_one' }] }]) }
    ]),
    /following\.json/i
  );
});

// =========================================================
// 4. exporter.js tests
// =========================================================
test('exporter: CSV com BOM UTF-8, escape RFC 4180 e validação de backup', () => {
  assertEqual(escapeCsvCell('a, "b"\nc'), '"a, ""b""\nc"');
  const csv = usersToCsv(
    [{ username: 'joao', fullName: 'João, "Dev"', isVerified: true, isPrivate: false, isWhitelisted: true }],
    new Set(['joao'])
  );
  assert(csv.startsWith('\uFEFFusername,nome,perfil_url,verificada,privada,ignorado'), 'Faltou BOM ou cabeçalho CSV');
  assert(csv.includes('"João, ""Dev"""'), 'Escape de vírgulas/aspas falhou');

  const jsonStr = usersToJson([{ username: 'joao' }], { account: 'minha' });
  const jsonObj = JSON.parse(jsonStr);
  assertEqual(jsonObj.count, 1);

  const valid = buildBackupJson({
    accounts: [{ accountKey: 'a', username: 'a', whitelist: [] }],
    snapshots: [{ id: 's1', accountKey: 'a', followers: [], following: [] }]
  });
  assertEqual(validateBackupJson(valid).valid, true);
  assertEqual(validateBackupJson({ format: 'outro' }).valid, false);
});

// =========================================================
// 5. storage.js (IndexedDB real no Chrome)
// =========================================================
test('storage: persistência real no IndexedDB, whitelist e restauração sem duplicatas', async () => {
  const key = 'teste_conta_idb';
  await deleteAccount(key);

  await upsertAccount({ accountKey: key, username: key, fullName: 'Conta Teste' });
  await saveSnapshot({
    id: 'snap_test_1',
    accountKey: key,
    source: 'direct',
    createdAt: 1000,
    followers: [{ id: '1', username: 'f1' }],
    following: [{ id: '2', username: 'f2' }]
  });
  await saveSnapshot({
    id: 'snap_test_2',
    accountKey: key,
    source: 'zip',
    createdAt: 2000,
    followers: [{ id: '1', username: 'f1' }, { id: '3', username: 'f3' }],
    following: [{ id: '2', username: 'f2' }]
  });

  const snaps = await listSnapshots(key);
  assertEqual(snaps.length, 2);
  assertEqual(snaps[0].id, 'snap_test_2');

  const wl1 = await toggleWhitelist(key, 'f2');
  assertDeepEqual(wl1, ['f2']);
  const wl2 = await toggleWhitelist(key, 'f2');
  assertDeepEqual(wl2, []);

  const exported = await exportAllData();
  const reimported = await importBackupData(exported);
  assertEqual(reimported.snapshotsImported, 0);

  const accounts = await listAccounts();
  assert(accounts.some((a) => a.accountKey === key), 'Conta não encontrada após upsert');

  await clearAccountSnapshots(key);
  assertEqual((await listSnapshots(key)).length, 0);
  await deleteAccount(key);
});

// =========================================================
// 6. Verificação de sintaxe/carregamento dos demais scripts
// =========================================================
test('scripts: verificação de sintaxe de ig-bridge.js, service-worker.js e app.js', async () => {
  const bridgeText = await (await fetch('../src/content/ig-bridge.js')).text();
  new Function(bridgeText);

  const swText = await (await fetch('../src/background/service-worker.js')).text();
  assert(swText.includes('openPanelOnActionClick'), 'service-worker.js incompleto');
  // Transform ES imports to absolute URLs for syntax-checking via dynamic module import under mock chrome
  globalThis.chrome = {
    sidePanel: { setPanelBehavior: async () => {} },
    runtime: {
      onInstalled: { addListener: () => {} },
      onMessage: { addListener: () => {} },
      sendMessage: () => {},
      getURL: (p) => p,
      lastError: null
    },
    tabs: { query: async () => [], sendMessage: async () => ({}), update: async () => {}, create: async () => {} },
    windows: { update: async () => {} },
    scripting: { executeScript: async () => {} },
    storage: { local: { get: async () => ({}), set: async () => {} } }
  };

  // Validate service-worker.js parses and initializes cleanly as an ES module
  await import('../src/background/service-worker.js');

  const appText = await (await fetch('../src/panel/app.js')).text();
  assert(appText.includes('compareSnapshots'), 'app.js incompleto');
  // Parse app.js syntax without executing DOM init by checking via blob module after stripping init() call
  const appSyntaxCheck = appText.replace(/\binit\(\);\s*$/, '');
  const resolvedApp = appSyntaxCheck.replace(
    /from\s+['"](\.\.?\/[^'"]+)['"]/g,
    (_, rel) => `from '${new URL(rel, new URL('../src/panel/app.js', location.href)).href}'`
  );
  const blobUrl = URL.createObjectURL(new Blob([resolvedApp], { type: 'text/javascript' }));
  try {
    await import(blobUrl);
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
});

test('ig-bridge: detecção de conta logada via PolarisViewer JSON e fallback DOM "Trocar"', async () => {
  const bridgeText = await (await fetch('../src/content/ig-bridge.js')).text();
  const listeners = [];
  const origChrome = globalThis.chrome;
  const origFetch = globalThis.fetch;

  globalThis.chrome = {
    runtime: {
      onMessage: { addListener: (fn) => listeners.push(fn) },
      sendMessage: () => {},
      lastError: null
    }
  };

  document.cookie = 'ds_user_id=99887766; path=/';
  document.cookie = 'csrftoken=tokentest; path=/';

  const jsonScript = document.createElement('script');
  jsonScript.type = 'application/json';
  jsonScript.textContent = JSON.stringify({
    require: [['PolarisViewer', null, { data: { id: '99887766', username: 'Viewer_Json', full_name: 'Viewer Test' } }]]
  });
  document.body.appendChild(jsonScript);

  const domBox = document.createElement('div');
  domBox.innerHTML = '<div><a href="/kennedy_kau/">kennedy_kau</a><button type="button">Trocar</button></div>';

  // Simula endpoints antigos retornando 404
  globalThis.fetch = async () => ({
    ok: false,
    status: 404,
    json: async () => ({ status: 'fail' })
  });

  try {
    delete window.__igFollowerCheckerLoaded;
    new Function(bridgeText)();
    assertEqual(listeners.length, 1, 'Listener do ig-bridge não foi registrado');

    const askLoggedUser = () =>
      new Promise((resolve) => {
        listeners[0]({ type: 'GET_LOGGED_IN_USER' }, {}, resolve);
      });

    // Cenário 1: JSON embutido na página (PolarisViewer / dsUserId)
    const res1 = await askLoggedUser();
    assertEqual(res1.ok, true);
    assertEqual(res1.account.userId, '99887766');
    assertEqual(res1.account.username, 'viewer_json');

    // Cenário 2: Sem script JSON, cai no DOM moderno com botão "Trocar"
    jsonScript.remove();
    document.body.appendChild(domBox);
    const res2 = await askLoggedUser();
    assertEqual(res2.ok, true);
    assertEqual(res2.account.username, 'kennedy_kau');
  } finally {
    jsonScript.remove();
    domBox.remove();
    delete window.__igFollowerCheckerLoaded;
    document.cookie = 'ds_user_id=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
    document.cookie = 'csrftoken=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
    globalThis.fetch = origFetch;
    globalThis.chrome = origChrome;
  }
});

async function runAll() {
  const results = [];
  let passed = 0;
  let failed = 0;

  for (const t of tests) {
    try {
      await t.fn();
      passed += 1;
      results.push({ name: t.name, ok: true });
    } catch (err) {
      failed += 1;
      results.push({ name: t.name, ok: false, error: err?.stack || String(err) });
    }
  }

  const report = { total: tests.length, passed, failed, results };
  const json = JSON.stringify(report, null, 2);
  document.getElementById('test-report').textContent = json;
  document.title = `TESTS_DONE_${failed}`;

  try {
    await fetch('/__test_done__', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: json
    });
  } catch {
    // Ignore when opened manually without test server
  }
}

runAll();
