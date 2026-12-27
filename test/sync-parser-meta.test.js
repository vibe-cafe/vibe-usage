// Parser info (state.parserMeta) is committed with the upload, not before it.
// Cursor's events fallback only asks for events newer than the recorded
// `latestTokenAt`; when sync.js recorded the new value before uploading, a
// failed or killed upload made the retry skip the events that never reached
// the server. Real Cursor parser against local stand-ins for cursor.com and the
// ingest endpoint; synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { bucketHash, stateIdentity } from '../src/state.js';
import { roundToHalfHour } from '../src/parsers/aggregate.js';

const execFileAsync = promisify(execFile);
const HOUR = 60 * 60 * 1000;
const jwt = sub => `header.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.sig`;
const TOKEN = jwt('auth0|parser-meta-user');
const CSV_HEADER = 'Date,Model,Input (w/ Cache Write),Input (w/o Cache Write),Cache Read,Output Tokens';

async function writeTokenDb(dbPath, token = TOKEN) {
  const sql = `CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO ItemTable VALUES ('cursorAuth/accessToken', '${token}');`;
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    // Node 20: same sqlite3 CLI fallback as the parser.
  }
  if (DatabaseSync) {
    const db = new DatabaseSync(dbPath);
    try { db.exec(sql); } finally { db.close(); }
  } else {
    execFileSync('sqlite3', [dbPath, sql]);
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      resolve(req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw);
    });
  });
}

const bucketKey = b => `${b.source}|${b.model}|${b.project}|${b.hostname}|${b.bucketStart}`;

/**
 * cursor.com (empty CSV export, events API honoring startDate/endDate) plus
 * the settings/ingest endpoints. `interrupt()` may return 'fail' (HTTP 400,
 * nothing stored) or 'hang' (never answer; `onHang` lets the test kill the client).
 */
async function withBackend(run) {
  // `reply(payload, index)` may answer an ingest itself: { status, json }.
  // `csvRows` (empty = header-only export) and `eventsStatus` (non-200 =
  // events API failure) let a test switch cursor.com between its states.
  const backend = { events: [], csvRows: [], eventsStatus: 200, table: new Map(), interrupt: null, onHang: null, reply: null, ingestCount: 0 };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const body = await readBody(req);
    if (url.pathname === '/api/dashboard/v2/query-billing-items' && backend.billing) {
      const { status = 200, data } = backend.billing(url.searchParams);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data, pagination: {} }));
      return;
    }
    if (url.pathname === '/api/dashboard/export-usage-events-csv') {
      res.writeHead(200, { 'content-type': 'text/csv' });
      res.end([CSV_HEADER, ...backend.csvRows.map(r => `${new Date(r.at).toISOString()},${r.model},0,${r.input},0,1`)].join('\n'));
      return;
    }
    if (url.pathname === '/api/dashboard/get-filtered-usage-events' && backend.eventsStatus !== 200) {
      res.writeHead(backend.eventsStatus, { 'content-type': 'text/plain' });
      res.end('busy');
      return;
    }
    if (url.pathname === '/api/dashboard/get-filtered-usage-events') {
      const { page, pageSize, startDate, endDate } = JSON.parse(body.toString('utf8'));
      const inRange = backend.events.filter(e => e.at >= Number(startDate) && e.at <= Number(endDate));
      const slice = inRange.slice((page - 1) * pageSize, page * pageSize);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        totalUsageEventsCount: inRange.length,
        usageEventsDisplay: slice.map(e => ({
          usageEventId: e.id, timestamp: String(e.at), model: e.model || 'm',
          tokenUsage: { inputTokens: e.input, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 1 },
        })),
      }));
      return;
    }
    if (url.pathname === '/api/usage/settings') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ uploadProject: true, activity: backend.activity }));
      return;
    }
    if (url.pathname === '/api/usage/ingest') {
      const payload = JSON.parse(body.toString('utf8'));
      const custom = backend.reply?.(payload, ++backend.ingestCount);
      if (custom) {
        if (custom.status === 200) for (const b of payload.buckets) backend.table.set(bucketKey(b), b);
        res.writeHead(custom.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(custom.json));
        return;
      }
      const interruption = backend.interrupt?.(payload);
      if (interruption === 'fail') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'forced failure' }));
        return;
      }
      if (interruption === 'hang') {
        backend.onHang?.();
        return;
      }
      for (const b of payload.buckets) backend.table.set(bucketKey(b), b);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ingested: payload.buckets.length, sessions: payload.sessions?.length || 0, activity: payload.activity?.length,
      }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  backend.url = `http://127.0.0.1:${server.address().port}`;
  try {
    return await run(backend);
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
}

for (const scenario of [
  { name: 'previous Cursor account', previousKey: 'vbu_grok_test' },
  { name: 'expired CLI sign-in', expired: true },
  { name: 'app sign-in and the same turn on the Cursor bill', app: true, grok: TOKEN, token: jwt('other') },
  { name: 'SuperGrok in the default home and a 2.x backup', superGrok: true, backup: true, token: TOKEN, grok: TOKEN, readAgent: true },
  { name: 'recent app account overriding the editor', appAccount: 'auth0|pars…user', token: jwt('other'), grok: TOKEN },
  { name: 'recent app account overriding the CLI', appAccount: 'other', cli: true, grok: TOKEN, readAgent: true },
  { name: 'new app sign-in overriding its previous account', appAccount: 'other', app: true, grok: TOKEN },
  { name: 'expired app record', appAccount: 'auth0|pars…user', stale: true, token: jwt('other'), grok: TOKEN, readAgent: true },
  { name: 'encrypted editor token and a 2.x backup', token: 'cursor-safe-storage:v1:fixture', backup: true },
  { name: 'plain editor token and no Grok auth file', token: TOKEN },
  { name: 'broken Grok auth JSON', token: TOKEN, brokenAuth: true },
  { name: 'unreadable Grok token', token: TOKEN, grok: 'opaque' },
  { name: 'encrypted Grok token', token: TOKEN, grok: 'cursor-safe-storage:v1:fixture' },
  { name: 'encrypted editor token without a saved account', token: 'cursor-safe-storage:v1:fixture', grok: TOKEN },
  { name: 'matching editor account', token: TOKEN, grok: TOKEN },
  { name: 'same user with a different sub prefix', token: jwt('auth0|user_x'), grok: jwt('user_x') },
  { name: 'different users with identical masked labels', token: TOKEN, grok: jwt('pars-other-user'), readAgent: true },
  { name: 'CLI login overriding the editor for a backup', cli: true, token: jwt('other'), grok: jwt('other'), backup: true, readAgent: true },
  { name: 'editor overriding a matching saved account', previousKey: 'vbu_grok_test', token: TOKEN, grok: jwt('fixture'), readAgent: true },
  { name: 'different saved account after editor encryption', previousKey: 'vbu_grok_test', token: 'cursor-safe-storage:v1:fixture', grok: TOKEN, readAgent: true },
  { name: 'matching masked account in state', previousKey: 'vbu_grok_test', account: 'auth0|pars…user', grok: jwt('parser-meta-user') },
  { name: 'no Cursor login', readAgent: true },
  { name: 'unreadable editor database', corrupt: true, readAgent: true },
  { name: 'previous account on another upload target', previousKey: 'vbu_other', readAgent: true },
  { name: 'no 2.x directory', legacyOnly: true, token: TOKEN },
]) {
  const { name, readAgent, previousKey, app, token, backup, legacyOnly, superGrok, appAccount } = scenario;
  test(`Grok sync with ${name} keeps 1.x and ${readAgent ? 'counts' : 'omits'} local 2.x tokens`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'vibe-usage-grok-cursor-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const home = join(root, 'grok');
    const db = join(root, 'state.vscdb');
    const legacy = join(home, 'sessions', 'project', 'old');
    mkdirSync(legacy, { recursive: true });
    const start = Date.now() - 3 * HOUR;
    writeFileSync(join(legacy, 'summary.json'), JSON.stringify({
      current_model_id: 'legacy', created_at: start, updated_at: start + 5000,
    }));
    writeFileSync(join(legacy, 'usage.json'), JSON.stringify({ turns: [{ inputTokens: 12 }] }));
    const extra = join(root, 'backup');
    const extraRoots = backup ? { grok: [extra] } : {};
    const auth = join(home, 'auth.json');
    const route = join(home, 'xai-subscription-route.json');
    if (superGrok) writeFileSync(route, 'unreadable as JSON');
    if (scenario.grok) {
      writeFileSync(auth, JSON.stringify({ 'cursor::session': { key: scenario.grok, refresh_token: jwt('private-refresh') } }));
    }
    if (scenario.brokenAuth) writeFileSync(auth, '{"cursor::session":private-broken');
    if (!legacyOnly) {
      const agent = join(backup ? extra : home, 'agent-host', 'sessions', 'new');
      mkdirSync(agent, { recursive: true });
      writeFileSync(join(agent, 'meta.json'), JSON.stringify({ createdAtMs: start }));
      writeFileSync(join(agent, 'usage.json'), JSON.stringify({
        turns: [{ turnId: 'turn', endedAt: start + 9000, primaryModelId: 'unified', inputTokens: 25 }],
      }));
    }

    await withBackend(async backend => {
      const config = { apiKey: 'vbu_grok_test', apiUrl: backend.url, hostname: 'fixture', extraRoots };
      writeFileSync(join(root, 'config.json'), JSON.stringify(config));
      if (previousKey || appAccount) {
        const cursor = { account: scenario.account ?? 'fixture' };
        if (appAccount) cursor.app = {
          account: appAccount, syncedAt: new Date(Date.now() - (scenario.stale ? 7 * 24 * HOUR : HOUR)).toISOString(),
        };
        writeFileSync(join(root, 'state.json'), JSON.stringify({
          identity: stateIdentity({ apiUrl: backend.url, apiKey: previousKey ?? config.apiKey }),
          parserMeta: { cursor },
        }));
      }
      if (scenario.expired) {
        writeFileSync(join(root, 'cursor-login.json'), JSON.stringify({ rejectedAt: new Date().toISOString() }));
      }
      if (scenario.cli) writeFileSync(join(root, 'cursor-login.json'), JSON.stringify({ accessToken: TOKEN }));
      if (token) await writeTokenDb(db, token);
      if (scenario.corrupt) writeFileSync(db, 'invalid sqlite');
      if (app) {
        const eventTime = new Date(start + 9000).toISOString();
        backend.billing = params => ({
          data: params.get('product') === 'cursor' && eventTime >= params.get('startTime') && eventTime <= params.get('endTime')
            ? [{ billingItemId: 'turn', eventTime, product: 'cursor', chargeCategory: 'usage',
              displayExtras: { model: 'unified' }, usage: { 'prompt-text-tokens': 25 } }] : [],
        });
      }

      const sessions = [];
      const uploads = [];
      backend.reply = payload => {
        uploads.push(payload);
        sessions.push(...(payload.sessions ?? []));
      };
      // Only the app case runs both parsers. Isolate Grok's database probes
      // from the editor login that Cursor itself would read on every sync.
      const { stdout, stderr } = await execFileAsync(process.execPath, ['--input-type=module', '-e', `
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        import { parsers } from './src/parsers/index.js';
        import { setProvidedCursorLogin } from './src/cursor-login.js';
        const sources = ${JSON.stringify(app ? ['grok', 'cursor'] : ['grok'])};
        for (const source of Object.keys(parsers)) if (!sources.includes(source)) delete parsers[source];
        if (sources.includes('cursor')) setProvidedCursorLogin(JSON.stringify({ accessToken: '${TOKEN}' }));
        const exists = fs.existsSync;
        fs.existsSync = path => {
          if (path === process.env.CURSOR_STATE_DB_PATH) console.log('editor-db-probe');
          return exists(path);
        };
        const read = fs.readFileSync;
        fs.readFileSync = (path, ...args) => {
          if (path === ${JSON.stringify(auth)}) console.log('grok-auth-read');
          if (path === ${JSON.stringify(route)}) console.log('route-read');
          return read(path, ...args);
        };
        syncBuiltinESMExports();
        const { runSync } = await import('./src/sync.js');
        await runSync({ throws: true, quiet: true });
      `], { env: {
        ...process.env, HOME: root, USERPROFILE: root, GROK_HOME: home, VIBE_USAGE_GROK_SESSIONS: '',
        VIBE_USAGE_CONFIG_DIR: root, VIBE_USAGE_STATE_DIR: root, VIBE_USAGE_CACHE_DIR: join(root, 'cache'),
        VIBE_USAGE_DEV: '0', VIBE_USAGE_SYSTEM_PROXY: '0', CURSOR_STATE_DB_PATH: db,
        CURSOR_WEB_BASE_URL: backend.url, VIBE_USAGE_CURSOR_API_BASE_URL: backend.url,
      } });
      const expected = [['grok', 'legacy', 12]];
      if (readAgent || app) expected.push([app ? 'cursor' : 'grok', 'unified', 25]);
      assert.deepEqual([...backend.table.values()].map(b => [b.source, b.model, b.inputTokens]), expected);
      assert.deepEqual(sessions.map(s => [s.durationSeconds, s.activeSeconds]).sort(), legacyOnly ? [[5, 5]] : [[5, 5], [9, 9]]);
      assert.doesNotMatch(stderr, /grok:|Grok 2\.x/i);
      const connected = previousKey === config.apiKey || app || scenario.expired || scenario.cli || token;
      assert.doesNotMatch(stdout, /route-read/);
      assert.equal(stdout.includes('grok-auth-read'), Boolean(!legacyOnly && !superGrok && connected));
      const meta = JSON.parse(readFileSync(join(root, 'state.json'), 'utf8')).parserMeta;
      const saved = previousKey === config.apiKey || Boolean(appAccount);
      if (saved && !legacyOnly && !readAgent) assert.ok(meta.grok.cursorThroughMs);
      else assert.equal(meta?.grok, undefined);
      const output = stdout + stderr + JSON.stringify(uploads) + readFileSync(join(root, 'state.json'), 'utf8')
        + readFileSync(join(root, 'sync-history.json'), 'utf8');
      assert.doesNotMatch(output, /header\.|private-refresh|private-broken|pars-other-user|parser-meta-user|user_x/);
      if (legacyOnly || superGrok || app || (appAccount && !scenario.stale) || scenario.cli
        || (!scenario.grok && (previousKey === config.apiKey || scenario.expired))) {
        assert.doesNotMatch(stdout, /editor-db-probe/);
      } else {
        assert.match(stdout, /editor-db-probe/);
      }
    });
  });
}

test('Kiro context calibration re-uploads a changed historical bucket at the same key', async t => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-kiro-history-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const configDir = join(root, 'config');
  const stateDir = join(root, 'state');
  const sessionsDir = join(root, 'cli');
  mkdirSync(configDir);
  mkdirSync(sessionsDir);
  const model = 'claude-sonnet-4.5';
  const timestamp = Date.parse('2026-06-29T12:10:00Z') / 1000;
  writeFileSync(join(sessionsDir, 'classic.jsonl'), [
    { kind: 'Prompt', data: { message_id: 'prompt', meta: { timestamp }, content: [{ kind: 'text', data: 'abcdefgh' }] } },
    { kind: 'AssistantMessage', data: { message_id: 'response', content: [{ kind: 'text', data: 'ijklmnop' }] } },
  ].map(row => JSON.stringify(row)).join('\n'));
  const writeMetadata = (turns) => writeFileSync(join(sessionsDir, 'classic.json'), JSON.stringify({
    cwd: '/fixtures/classic',
    session_state: {
      rts_model_state: { model_info: { model_id: model, context_window_tokens: 200_000 } },
      conversation_metadata: { user_turn_metadatas: turns },
    },
  }));
  writeMetadata([]);

  await withBackend(async backend => {
    backend.reply = () => null;
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({ apiKey: 'vbu_kiro_history_test', apiUrl: backend.url, hostname: 'kiro-history-test' }));
    const runSync = () => execFileAsync(process.execPath, ['--input-type=module', '-e', `
      import { parsers } from './src/parsers/index.js';
      for (const source of Object.keys(parsers)) if (source !== 'kiro') delete parsers[source];
      const { runSync } = await import('./src/sync.js');
      await runSync({ throws: true, quiet: true });
    `], { env: {
      ...process.env,
      VIBE_USAGE_DEV: '0',
      VIBE_USAGE_API_URL: backend.url,
      VIBE_USAGE_CONFIG_DIR: configDir,
      VIBE_USAGE_STATE_DIR: stateDir,
      KIRO_CLI_SESSIONS_DIR: sessionsDir,
      KIRO_CLI_DB_PATH: join(root, 'missing.sqlite3'),
      KIRO_SESSIONS_DIR: join(root, 'missing-archives'),
      KIRO_USER_PATH: join(root, 'missing-ide'),
    } });
    await runSync();
    const [key, initial] = [...backend.table.entries()][0];
    assert.equal(initial.inputTokens, 2);
    writeMetadata([{ model, message_ids: ['prompt', 'response'], final_context_usage_percentage: 5 }]);
    await runSync();
    assert.deepEqual([...backend.table.keys()], [key]);
    assert.equal(backend.table.get(key).inputTokens, 10_000);
    assert.equal(backend.table.get(key).outputTokens, 2);
    await runSync();
    assert.equal(backend.ingestCount, 2);
  });
});

for (const [label, mode] of [['fails', 'fail'], ['is killed after the state was saved', 'hang']]) {
  test(`a retry re-sends Cursor fallback events after the upload ${label}`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'vibe-usage-parser-meta-'));
    const configDir = join(root, 'config');
    const stateDir = join(root, 'state');
    mkdirSync(configDir, { recursive: true });
    const dbPath = join(root, 'state.vscdb');
    await writeTokenDb(dbPath);
    try {
      await withBackend(async (backend) => {
        writeFileSync(join(configDir, 'config.json'), JSON.stringify({
          apiKey: 'vbu_parser_meta', apiUrl: backend.url, hostname: 'parser-meta-host',
        }));
        const env = {
          ...process.env,
          HOME: root,
          VIBE_USAGE_DEV: '0',
          VIBE_USAGE_CONFIG_DIR: configDir,
          VIBE_USAGE_STATE_DIR: stateDir,
          CURSOR_STATE_DB_PATH: dbPath,
          CURSOR_WEB_BASE_URL: backend.url,
          VIBE_USAGE_SYSTEM_PROXY: '0',
        };
        const command = `
          import { parsers } from './src/parsers/index.js';
          for (const source of Object.keys(parsers)) if (source !== 'cursor') delete parsers[source];
          const { runSync } = await import('./src/sync.js');
          await runSync({ throws: true, quiet: true });
        `;
        const start = () => {
          const child = execFile(process.execPath, ['--input-type=module', '-e', command], { cwd: process.cwd(), env });
          return { child, done: new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal }))) };
        };
        const state = () => JSON.parse(readFileSync(join(stateDir, 'state.json'), 'utf8'));
        const now = Date.now();

        // Run 1: CSV empty → events fallback, one event three hours ago.
        backend.events = [{ id: 'e1', at: now - 3 * HOUR, input: 10 }];
        assert.equal((await start().done).code, 0);
        const anchor = state().parserMeta.cursor.latestTokenAt;
        assert.equal(anchor, new Date(now - 3 * HOUR).toISOString());

        // Run 2: a newer event; its upload never succeeds.
        backend.events.push({ id: 'e2', at: now - HOUR, input: 20 });
        backend.interrupt = () => mode;
        const run = start();
        if (mode === 'hang') backend.onHang = () => run.child.kill('SIGKILL');
        const outcome = await run.done;
        assert.ok(outcome.code !== 0 || outcome.signal);
        // The anchor did not move past the event the server never got.
        assert.equal(state().parserMeta.cursor.latestTokenAt, anchor);

        // Run 3: recovered → the newer event's window reaches the server.
        backend.interrupt = null;
        backend.onHang = null;
        assert.equal((await start().done).code, 0);
        const inputs = [...backend.table.values()].map(b => b.inputTokens).sort((a, b) => a - b);
        assert.deepEqual(inputs, [10, 20]);
        assert.equal(state().parserMeta.cursor.latestTokenAt, new Date(now - HOUR).toISOString());
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

// Several sources in one pass, each returning parser info. A source's info may
// only reach state.json together with the last of its own hashes -- not in the
// prune save before the upload, and not in another source's batch save.
const HOST = 'meta-host';
const START = '2026-11-01T00:00:00.000Z';
const keyOf = (source, model) => `${source}|${model}|p|${HOST}|${START}`;
const fakeBuckets = (source, count) => `Array.from({ length: ${count} }, (_, i) => ({ source: '${source}', model: 'm' + i,
  project: 'p', bucketStart: '${START}', inputTokens: 1, outputTokens: 1, cachedInputTokens: 0,
  reasoningOutputTokens: 0, totalTokens: 2 }))`;

async function runFakeSources(backend, { parsersCode, initialState }) {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-parser-meta-multi-'));
  const configDir = join(root, 'config');
  const stateDir = join(root, 'state');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ apiKey: 'vbu_meta_multi', apiUrl: backend.url, hostname: HOST }));
  writeFileSync(join(stateDir, 'state.json'), JSON.stringify(initialState));
  const command = `
    import { parsers } from './src/parsers/index.js';
    for (const source of Object.keys(parsers)) delete parsers[source];
    ${parsersCode}
    const { runSync } = await import('./src/sync.js');
    await runSync({ throws: true, quiet: true });
  `;
  try {
    const outcome = await execFileAsync(process.execPath, ['--input-type=module', '-e', command], {
      cwd: process.cwd(),
      env: { ...process.env, HOME: root, VIBE_USAGE_DEV: '0', VIBE_USAGE_CONFIG_DIR: configDir, VIBE_USAGE_STATE_DIR: stateDir },
    }).then(() => ({ code: 0 }), err => ({ code: err.code }));
    return { ...outcome, state: JSON.parse(readFileSync(join(stateDir, 'state.json'), 'utf8')) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('a pending source\'s info stays out of the prune save and of another source\'s batch save', async () => {
  await withBackend(async (backend) => {
    // alpha: 100 buckets = batch 1 (succeeds). beta: 1 bucket = batch 2 (fails).
    backend.reply = (payload, index) => (index === 2 ? { status: 400, json: { error: 'forced' } } : undefined);
    const { code, state } = await runFakeSources(backend, {
      parsersCode: `
        parsers['alpha'] = async () => ({ buckets: ${fakeBuckets('alpha', 100)}, sessions: [], info: { v: 2 } });
        parsers['beta'] = async () => ({ buckets: ${fakeBuckets('beta', 1)}, sessions: [], info: { v: 2 } });
      `,
      // A dead beta key forces the prune save before any upload.
      initialState: { buckets: { [keyOf('beta', 'gone')]: 'x' }, sessions: {}, parserMeta: { alpha: { v: 1 }, beta: { v: 1 } } },
    });
    assert.equal(code, 1);
    assert.equal(state.buckets[keyOf('beta', 'gone')], undefined, 'the prune itself is persisted');
    assert.equal(Object.keys(state.buckets).filter(k => k.startsWith('alpha|')).length, 100);
    assert.equal(state.buckets[keyOf('beta', 'm0')], undefined);
    // alpha's items all committed → its info landed with batch 1. beta's did
    // not: neither the prune save nor alpha's batch save carried beta's new info.
    assert.deepEqual(state.parserMeta, { alpha: { v: 2 }, beta: { v: 1 } });
  });
});

test('info with nothing to send is recorded at once; a source dropped as unknown keeps its old info', async () => {
  await withBackend(async (backend) => {
    // One batch holds beta and gamma; the server accepts it but drops beta as
    // an unknown source, so beta's hash -- and info -- stay uncommitted.
    backend.reply = payload => ({
      status: 200,
      json: { ingested: payload.buckets.length - 1, sessions: 0, dropped: { buckets: 1, unknownSources: ['beta'] } },
    });
    const sameHash = bucketHash({ inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 2 });
    const { code, state } = await runFakeSources(backend, {
      parsersCode: `
        parsers['alpha'] = async () => ({ buckets: ${fakeBuckets('alpha', 1)}, sessions: [], info: { v: 2 } });
        parsers['beta'] = async () => ({ buckets: ${fakeBuckets('beta', 1)}, sessions: [], info: { v: 2 } });
        parsers['gamma'] = async () => ({ buckets: ${fakeBuckets('gamma', 1)}, sessions: [], info: { v: 2 } });
      `,
      initialState: {
        buckets: { [keyOf('alpha', 'm0')]: sameHash },
        sessions: {},
        parserMeta: { alpha: { v: 1 }, beta: { v: 1 }, gamma: { v: 1 } },
      },
    });
    assert.equal(code, 0);
    assert.equal(state.buckets[keyOf('beta', 'm0')], undefined);
    assert.ok(state.buckets[keyOf('gamma', 'm0')]);
    assert.deepEqual(state.parserMeta, { alpha: { v: 2 }, beta: { v: 1 }, gamma: { v: 2 } });
  });
});

test('a server drop of Grok keeps the previous Grok boundary', async () => {
  await withBackend(async backend => {
    backend.reply = () => ({
      status: 200, json: { ingested: 0, sessions: 0, dropped: { buckets: 1, unknownSources: ['grok'] } },
    });
    const { code, state } = await runFakeSources(backend, {
      parsersCode: `
        parsers.grok = async () => ({ buckets: ${fakeBuckets('grok', 1)}, info: { cursorThroughMs: 200 } });
      `,
      initialState: { parserMeta: { grok: { cursorThroughMs: 100 } } },
    });
    assert.equal(code, 0);
    assert.equal(state.parserMeta.grok.cursorThroughMs, 100);
  });
});

test('info with nothing to send survives another source\'s failed upload', async () => {
  await withBackend(async (backend) => {
    backend.reply = () => ({ status: 400, json: { error: 'forced' } });
    const sameHash = bucketHash({ inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 2 });
    const { code, state } = await runFakeSources(backend, {
      parsersCode: `
        parsers['alpha'] = async () => ({ buckets: ${fakeBuckets('alpha', 1)}, sessions: [], info: { v: 2 } });
        parsers['beta'] = async () => ({ buckets: ${fakeBuckets('beta', 1)}, sessions: [], info: { v: 2 } });
      `,
      initialState: { buckets: { [keyOf('alpha', 'm0')]: sameHash }, sessions: {}, parserMeta: { alpha: { v: 1 }, beta: { v: 1 } } },
    });
    assert.equal(code, 1);
    assert.deepEqual(state.parserMeta, { alpha: { v: 2 }, beta: { v: 1 } });
  });
});

// Two events-fallback counterexamples from the #139 review, reproduced on the
// #137 baseline: each must hold end to end, server table included.
async function cursorClient(backend, sources = ['cursor'], token = TOKEN) {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-fallback-'));
  const configDir = join(root, 'config');
  const stateDir = join(root, 'state');
  mkdirSync(configDir, { recursive: true });
  const dbPath = join(root, 'state.vscdb');
  await writeTokenDb(dbPath, token);
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ apiKey: 'vbu_fallback', apiUrl: backend.url, hostname: 'fallback-host' }));
  const env = {
    ...process.env, HOME: root, VIBE_USAGE_DEV: '0', VIBE_USAGE_CONFIG_DIR: configDir, VIBE_USAGE_STATE_DIR: stateDir,
    CURSOR_STATE_DB_PATH: dbPath, CURSOR_WEB_BASE_URL: backend.url, VIBE_USAGE_SYSTEM_PROXY: '0',
    VIBE_USAGE_CURSOR_API_BASE_URL: backend.url,
    GROK_HOME: join(root, 'grok'), VIBE_USAGE_GROK_SESSIONS: '', VIBE_USAGE_CACHE_DIR: join(root, 'cache'),
  };
  const command = `
    import { parsers } from './src/parsers/index.js';
    for (const source of Object.keys(parsers)) if (!${JSON.stringify(sources)}.includes(source)) delete parsers[source];
    const { runSync } = await import('./src/sync.js');
    await runSync({ throws: true, quiet: true });
  `;
  return {
    home: env.GROK_HOME, dbPath, configDir,
    startedMs: () => Date.parse(JSON.parse(readFileSync(join(stateDir, 'sync-history.json'), 'utf8')).entries.at(-1).startedAt),
    sync: () => execFileAsync(process.execPath, ['--input-type=module', '-e', command], { cwd: process.cwd(), env }),
    state: () => JSON.parse(readFileSync(join(stateDir, 'state.json'), 'utf8')),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

const total = table => [...table.values()].reduce((sum, b) => sum + b.inputTokens, 0);

test('Grok recovers all local tokens when the first Cursor sign-in reveals a different account', async t => {
  await withBackend(async backend => {
    const client = await cursorClient(backend, ['grok', 'cursor'], 'cursor-safe-storage:v1:fixture');
    t.after(client.cleanup);
    const dir = join(client.home, 'agent-host', 'sessions', 'same');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(client.home, 'auth.json'), JSON.stringify({ 'cursor::session': { key: jwt('other') } }));
    const old = Date.now() - HOUR;
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ createdAtMs: old - 5000 }));
    const turns = [{ turnId: 'old', endedAt: old, inputTokens: 1000 }];
    const writeTurns = () => writeFileSync(join(dir, 'usage.json'), JSON.stringify({ turns }));
    writeTurns();
    backend.activity = true;
    const uploads = [];
    backend.reply = payload => { uploads.push(payload); };
    await client.sync();
    assert.equal(total(backend.table), 0);
    const initial = client.state().parserMeta;
    assert.equal(initial?.cursor, undefined);
    assert.deepEqual(uploads[0].sessions.map(s => [s.source, s.userMessageCount, s.activeSeconds]), [['grok', 1, 5]]);
    assert.equal(uploads[0].activity.flatMap(a => a.outputSeconds).reduce((a, b) => a + b, 0), 5);

    turns.push({ turnId: 'new', endedAt: client.startedMs() + 1, inputTokens: 20 });
    writeTurns();
    writeFileSync(join(client.configDir, 'cursor-login.json'), JSON.stringify({ accessToken: TOKEN }));
    await client.sync();
    assert.equal(client.state().parserMeta.cursor.account, 'auth0|pars…user');
    assert.equal(total(backend.table), 1020);
    assert.equal(initial?.grok, undefined);
    assert.equal(client.state().parserMeta.grok, undefined);
  });
});

test('Grok keeps the last Cursor start across sign-out and local syncs, until the upload target changes', async t => {
  await withBackend(async backend => {
    const client = await cursorClient(backend, ['grok', 'cursor']);
    t.after(client.cleanup);
    const dir = join(client.home, 'agent-host', 'sessions', 'same');
    mkdirSync(dir, { recursive: true });
    const old = Date.now() - HOUR;
    const turns = [{ turnId: 'old', endedAt: old, inputTokens: 10 }];
    const writeTurns = () => writeFileSync(join(dir, 'usage.json'), JSON.stringify({ turns }));
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ createdAtMs: old - 1000 }));
    writeTurns();
    const through = () => client.state().parserMeta.grok?.cursorThroughMs;
    const uploads = [];
    backend.reply = payload => { uploads.push(payload); };
    backend.csvRows = [{ at: old, model: 'unified', input: 10 }];
    await client.sync();
    assert.equal(through(), undefined);
    assert.equal(client.state().parserMeta.cursor.account, 'auth0|pars…user');
    assert.equal(total(backend.table), 10);

    // Signed out with a saved Cursor account: only the session changes.
    rmSync(client.dbPath);
    turns.push({ turnId: 'signed-out', endedAt: old + 1000, inputTokens: 5 });
    writeTurns();
    await client.sync();
    const cutoff = client.startedMs();
    assert.equal(through(), cutoff);
    assert.equal(backend.ingestCount, 2);
    assert.deepEqual(uploads[1].buckets, []);
    assert.equal(uploads[1].sessions[0].messageCount, 3);
    assert.equal(client.state().parserMeta.cursor.account, 'auth0|pars…user');

    turns.push({ turnId: 'during-sync', endedAt: cutoff + 1, inputTokens: 20 });
    writeTurns();
    const route = join(client.home, 'xai-subscription-route.json');
    writeFileSync(route, '');
    await client.sync();
    // Switching to another Grok account still reads the same local interval.
    rmSync(route);
    const auth = join(client.home, 'auth.json');
    writeFileSync(auth, JSON.stringify({ 'cursor::session': { key: jwt('another-user') } }));
    await client.sync();
    assert.equal(through(), cutoff);
    assert.equal(total(backend.table), 30);
    assert.equal(backend.ingestCount, 3);
    assert.equal(Object.keys(client.state().sessions).length, 1);
    const sessions = client.state().sessions;

    // Grok has nothing to upload. Cursor retries its failed bill independently.
    rmSync(auth);
    await writeTokenDb(client.dbPath);
    backend.csvRows[0].input = 15;
    backend.interrupt = () => 'fail';
    await assert.rejects(client.sync(), /forced failure/);
    assert.equal(through(), client.startedMs());
    assert.deepEqual(client.state().sessions, sessions);
    assert.ok(Object.keys(client.state().buckets).every(key => key.startsWith('cursor|')));
    backend.interrupt = null;
    await client.sync();
    assert.equal(through(), client.startedMs());
    assert.equal(total(backend.table), 35);
    assert.doesNotMatch(JSON.stringify(uploads), /cursorThroughMs/);

    rmSync(client.dbPath);
    const config = join(client.configDir, 'config.json');
    writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config)), apiKey: 'vbu_another' }));
    backend.table.clear();
    await client.sync();
    assert.equal(client.state().parserMeta?.grok, undefined);
    assert.equal(total(backend.table), 35);
  });
});

test('a Cursor half hour retains its first uploaded source through a partial Billing V2 upload and an outage', async t => {
  await withBackend(async backend => {
    const client = await cursorClient(backend);
    t.after(client.cleanup);
    const old = roundToHalfHour(new Date(Date.now() - 5 * HOUR)).getTime();
    const active = old + HOUR;
    const duringOutage = active + HOUR;
    backend.csvRows = [{ at: old, model: 'auto', input: 7 }];
    await client.sync();
    const csvUpload = JSON.stringify([...backend.table.values()]);
    backend.csvRows = [];
    function bill(at, model, count) {
      return { billingItemId: model, eventTime: new Date(at).toISOString(), product: 'cursor', chargeCategory: 'usage',
        displayExtras: { model }, usage: { 'prompt-text-tokens': count }, pricing: { contracted: 0 } };
    }
    const rows = [bill(old, 'renamed', 7), ...Array.from({ length: 101 }, (_, i) => bill(active, 'billing-' + i, 1))];
    let outage = false;
    backend.billing = params => outage ? { status: 503 } : {
      data: rows.filter(r => r.eventTime >= params.get('startTime') && r.eventTime <= params.get('endTime')),
    };
    let batches = 0;
    backend.reply = payload => {
      assert.ok(!JSON.stringify(payload).includes('billingItemId'));
      assert.ok(!JSON.stringify(payload).includes('contracted'));
      if (++batches === 2) return { status: 400, json: { error: 'test interruption' } };
    };
    await assert.rejects(client.sync());
    assert.equal(JSON.stringify([...backend.table.values()].slice(0, 1)), csvUpload);
    assert.equal(total(backend.table), 107);
    assert.equal(client.state().parserMeta.cursor.latestTokenAt, new Date(old).toISOString());
    backend.reply = null;
    // A retry may see another source before the final batch (and its
    // parserMeta) commits. The first batch's windows already have an owner.
    outage = true;
    backend.events = [{ id: 'partial', at: active, model: 'default', input: 100 }];
    await client.sync();
    assert.equal(total(backend.table), 107);
    outage = false;
    await client.sync();
    assert.equal(total(backend.table), 108);

    // Legacy events call the active V2 rows "default". An event arriving a
    // minute later would otherwise reopen and upload the whole window twice.
    backend.events = [{ id: 'overlap', at: active + 60_000, model: 'default', input: 101 },
      { id: 'new', at: duringOutage, model: 'default', input: 3 }];
    outage = true;
    await client.sync();
    assert.equal(total(backend.table), 111);
    assert.deepEqual([...backend.table.values()].filter(b => b.model === 'default').map(b => b.inputTokens), [3]);

    outage = false;
    rows.push(bill(duringOutage, 'another-billing-alias', 3), bill(active + 60_000, 'late-billing', 2));
    await client.sync();
    assert.equal(total(backend.table), 113);
    assert.deepEqual(client.state().parserMeta.cursor.billingAccounts, [client.state().parserMeta.cursor.account]);

    // CSV is usable again during the next V2 outage. Unlock the account, but
    // keep both the V2 window and the events window under their original keys.
    outage = true;
    backend.csvRows = [{ at: active, model: 'csv-alias', input: 103 },
      { at: duringOutage, model: 'also-csv', input: 3 }, { at: duringOutage + HOUR, model: 'auto', input: 5 }];
    await client.sync();
    assert.equal(client.state().parserMeta.cursor.billingAccounts, undefined);
    assert.equal(total(backend.table), 118);
    assert.ok(![...backend.table.values()].some(b => b.model === 'also-csv'));
    assert.ok(![...backend.table.values()].some(b => ['renamed', 'csv-alias', 'another-billing-alias'].includes(b.model)));
  });
});

test('two fallback syncs inside one half hour add up instead of replacing each other', async () => {
  await withBackend(async (backend) => {
    const client = await cursorClient(backend);
    try {
      const window = roundToHalfHour(new Date(Date.now() - 3 * HOUR)).getTime();
      backend.events = [{ id: 'a', at: window + 5 * 60 * 1000, input: 10 }];
      await client.sync();
      backend.events.push({ id: 'b', at: window + 20 * 60 * 1000, input: 20 });
      await client.sync();
      // One key, both events: 30, not the 20 the second upload alone held.
      assert.deepEqual([...backend.table.values()].map(b => b.inputTokens), [30]);
    } finally {
      client.cleanup();
    }
  });
});

test('a soft-skipped fallback run keeps the anchor, so history is not re-reported', async () => {
  await withBackend(async (backend) => {
    const client = await cursorClient(backend);
    try {
      const seenAt = Date.now() - 3 * HOUR;
      // Run 1: a usable CSV names the row `auto`.
      backend.csvRows = [{ at: seenAt, model: 'auto', input: 40 }];
      await client.sync();
      const anchor = client.state().parserMeta.cursor.latestTokenAt;
      assert.equal(anchor, new Date(seenAt).toISOString());

      // Run 2: the export comes back empty and the events API is down.
      backend.csvRows = [];
      backend.eventsStatus = 503;
      await client.sync();
      assert.equal(client.state().parserMeta.cursor.latestTokenAt, anchor);

      // Run 3: the events API is back and labels that same old event `default`.
      backend.eventsStatus = 200;
      backend.events = [{ id: 'same-old-event', at: seenAt, input: 40, model: 'default' }];
      await client.sync();
      // Still one copy of those 40 tokens on the server.
      assert.equal(total(backend.table), 40);
      assert.deepEqual([...backend.table.values()].map(b => b.model), ['auto']);
    } finally {
      client.cleanup();
    }
  });
});
