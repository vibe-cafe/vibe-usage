// Synthetic upgrades against a localhost ingest stub. KIRO_REPRO_BASE can
// point to a 0435f2b checkout to run the first sync with the pre-v3 CLI.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { bucketKey } from '../src/state.js';

const exec = promisify(execFile);
const bin = fileURLToPath(new URL('../bin/vibe-usage.js', import.meta.url));
const model = 'claude-sonnet-4.5';
const date = ['2026-10-30T10:05:00Z', '2026-10-30T10:35:00Z', '2026-10-31T11:05:00Z'];
const input = ['Toy prompt Alpha', 'Toy prompt Bravo', 'Toy prompt Charlie'];
const output = ['Toy answer Alpha', 'Toy answer Bravo', 'Toy answer Charlie'];
const nodeRunner = `
  import { parsers } from './src/parsers/index.js';
  for (const source of Object.keys(parsers)) if (source !== 'kiro') delete parsers[source];
  const { runSync } = await import('./src/sync.js');
  await runSync({ throws: true, quiet: true });
`;

async function localIngest(t, uploadProject = true) {
  const root = mkdtempSync(join(tmpdir(), 'kiro-mixed-upgrade-'));
  const sessions = join(root, 'sessions');
  const archives = join(root, 'archives');
  const config = join(root, 'config');
  for (const dir of [sessions, archives, config]) mkdirSync(dir);
  const uploads = [];
  const rejected = [];
  let offline = false;
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url.split('?')[0] === '/api/usage/settings') return res.end(JSON.stringify({ uploadProject }));
    if (req.url === '/api/usage/ingest' && req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { buckets } = JSON.parse(gunzipSync(Buffer.concat(chunks)));
      if (offline) {
        rejected.push(buckets.map(bucketKey));
        return res.writeHead(503).end(JSON.stringify({ error: 'unavailable' }));
      }
      uploads.push(...buckets);
      return res.end(JSON.stringify({ ingested: buckets.length, sessions: 0 }));
    }
    res.writeHead(404).end();
  });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  writeFileSync(join(config, 'config.json'), JSON.stringify({
    apiKey: 'vbu_synthetic_mixed_kiro_test',
    apiUrl: 'http://127.0.0.1:' + server.address().port,
    hostname: 'kiro-mixed-fixture',
  }));
  const env = {
    PATH: process.env.PATH, HOME: root, TZ: 'UTC',
    KIRO_CLI_SESSIONS_DIR: sessions, KIRO_SESSIONS_DIR: archives,
    KIRO_USER_PATH: join(root, 'missing-ide'), KIRO_CLI_DB_PATH: join(root, 'missing.sqlite3'),
    VIBE_USAGE_DEV: '0', VIBE_USAGE_CONFIG_DIR: config, VIBE_USAGE_STATE_DIR: join(root, 'state'),
  };
  const sync = cwd => exec(process.execPath, ['--input-type=module', '-e', nodeRunner], { cwd, env });
  return { sessions, archives, env, sync, uploads, rejected, setOffline(value) { offline = value; } };
}

const windows = 'C:\\fixtures\\classic';

function writeNative(sessions, id, turns = [1, 2], promptPrefix = 'u', timestamps = date) {
  const dir = join(sessions, 'wk', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'session.json'), JSON.stringify({ id, workspacePaths: [windows], modelId: model }));
  const v3 = turns.flatMap(i => [
    { id: promptPrefix + i, timestamp: timestamps[i], payload: { type: 'user', content: input[i] } },
    { id: 'r' + i, timestamp: timestamps[i], payload: {
      type: 'assistant', operationType: 'Reasoning', reasoningModelId: model, executionId: 'call' + i, content: output[i],
    } },
    { id: 'end' + i, timestamp: timestamps[i], payload: { type: 'turn_end', executionId: 'call' + i } },
  ]);
  writeFileSync(join(dir, 'messages.jsonl'), v3.map(r => JSON.stringify(r)).join('\n'));
}

async function replay(t, { sharedId = true, promptIds = true, promptPrefix = 'u' } = {}) {
  const context = await localIngest(t);
  const { sessions, sync, uploads } = context;
  const id = 'sess_upgraded';
  const rows = [0, 1].flatMap(i => [
    { kind: 'Prompt', data: {
      message_id: promptIds ? 'u' + i : undefined,
      meta: { timestamp: Date.parse(date[i]) / 1000 }, content: [{ kind: 'text', data: input[i] }],
    } },
    { kind: 'AssistantMessage', data: { content: [{ kind: 'thinking', data: { text: output[i], modelId: model } }] } },
  ]);
  writeFileSync(join(sessions, id + '.json'), JSON.stringify({ cwd: windows }));
  writeFileSync(join(sessions, id + '.jsonl'), rows.map(r => JSON.stringify(r)).join('\n'));

  await sync(process.env.KIRO_REPRO_BASE);
  assert.deepEqual(uploads.map(bucketKey), [
    'kiro|claude-sonnet-4.5|C:\\fixtures\\classic|kiro-mixed-fixture|2026-10-30T10:00:00.000Z',
    'kiro|claude-sonnet-4.5|C:\\fixtures\\classic|kiro-mixed-fixture|2026-10-30T10:30:00.000Z',
  ], 'the shipped keys for A and B must not change');
  uploads.length = 0;

  writeNative(sessions, sharedId ? id : 'sess_other', [1, 2], promptPrefix);
  await sync();
  const upgrade = uploads.splice(0);
  await sync();
  assert.equal(uploads.length, 0, 'same candidate repeated sync is incremental');
  return { ...context, id, upgrade };
}

const b = 'kiro|claude-sonnet-4.5|classic|kiro-mixed-fixture|2026-10-30T10:30:00.000Z';
const c = 'kiro|claude-sonnet-4.5|classic|kiro-mixed-fixture|2026-10-31T11:00:00.000Z';

test('Kiro A,B → B,C with matching session and prompt IDs uploads only C', async t => {
  const { upgrade } = await replay(t);
  assert.deepEqual(upgrade.map(bucketKey), [c]);
  assert.equal(upgrade[0].cachedInputTokens, 8, 'replay B for context without counting it again');
});

test('Kiro same-ID upgrade without v2 prompt IDs preserves v2 despite identical text and timing', async t => {
  // The original diagnostic had no verifiable identity for B.
  assert.deepEqual((await replay(t, { promptIds: false })).upgrade, []);
});

test('a renamed sess_ copy with a v2 prompt ID cannot re-upload its imported history', async t => {
  const { upgrade } = await replay(t, { sharedId: false });
  assert.deepEqual(upgrade, [], 'hold the whole copy, including its unverified tail');
});

test('independent prompt IDs keep B,C despite identical text and timing', async t => {
  const { upgrade } = await replay(t, { sharedId: false, promptPrefix: 'independent-' });
  assert.deepEqual(upgrade.map(bucketKey), [b, c]);
});

test('an unreadable v2 file never re-uploads B or exposes the archive while waiting for recovery', async t => {
  const { sessions, archives, id, sync, uploads, upgrade } = await replay(t);
  assert.deepEqual(upgrade.map(bucketKey), [c]);
  const file = join(sessions, id + '.jsonl');
  renameSync(file, file + '.saved');
  mkdirSync(file); // An actual read error even on Windows or when running as root.
  writeArchive(archives);
  writeNative(sessions, 'sess_new', [0], 'independent-');
  const result = await sync();
  assert.deepEqual(uploads, [], 'skipped alone does not suppress uploads');
  assert.match(result.stderr, /kiro: failed to read the v2 session store/);
  assert.doesNotMatch(result.stderr, /private-archive|classic|sess_upgraded/);
  rmSync(file, { recursive: true });
  renameSync(file + '.saved', file);
  await sync();
  assert.deepEqual(uploads.map(bucketKey), [
    'kiro|claude-sonnet-4.5|classic|kiro-mixed-fixture|2026-10-30T10:00:00.000Z',
  ], 'only the held independent turn is sent once the old store recovers');
});

function conversation() {
  return { history: [{
    user: { text: 'Toy prompt Bravo' },
    request_metadata: { request_start_timestamp_ms: Date.parse(date[1]), model_id: model },
  }] };
}

function writeArchive(archives) {
  writeFileSync(join(archives, 'archive.json'), JSON.stringify({
    conversation_id: 'archive', cwd: '/Users/example/private-archive', value: conversation(),
  }));
}

test('SQLite failure holds both the full-path archive and potentially shipped v3 calls until recovery', async t => {
  const { sessions, env, archives, sync, uploads } = await localIngest(t);
  const dbFile = env.KIRO_CLI_DB_PATH;
  const sql = `
    CREATE TABLE conversations_v2 (conversation_id TEXT, key TEXT, created_at INTEGER, updated_at INTEGER, value TEXT);
    INSERT INTO conversations_v2 VALUES ('sess_db', '/fixtures/classic', 1, 1, '${JSON.stringify(conversation())}');
  `;
  const { DatabaseSync } = await import('node:sqlite').catch(() => ({}));
  if (DatabaseSync) {
    const db = new DatabaseSync(dbFile);
    try { db.exec(sql); } finally { db.close(); }
  } else {
    execFileSync('sqlite3', [dbFile, sql]);
  }
  await sync(process.env.KIRO_REPRO_BASE);
  assert.deepEqual(uploads.splice(0).map(bucketKey), [
    'kiro|claude-sonnet-4.5|/fixtures/classic|kiro-mixed-fixture|2026-10-30T10:30:00.000Z',
  ]);
  writeNative(sessions, 'sess_db');
  writeNative(sessions, 'sess_separate', [0]);
  await sync();
  assert.deepEqual(uploads.splice(0).map(bucketKey), [
    'kiro|claude-sonnet-4.5|classic|kiro-mixed-fixture|2026-10-30T10:00:00.000Z',
  ]);

  const validDb = readFileSync(dbFile);
  writeFileSync(dbFile, 'not a database');
  writeArchive(archives);
  const result = await sync();
  assert.deepEqual(uploads, [], 'neither an archive project nor a second copy of the DB turn may be sent');
  assert.match(result.stderr, /kiro: failed to read the legacy session database/);
  assert.doesNotMatch(result.stderr, /private-archive|classic/);
  rmSync(join(archives, 'archive.json'));
  writeFileSync(dbFile, validDb);
  await sync();
  assert.deepEqual(uploads, [], 'recovering must not resend prior keys');
});

function writeCredits(env, values, timestamps = date) {
  const dir = join(env.KIRO_USER_PATH, '..', 'logs');
  mkdirSync(env.KIRO_USER_PATH, { recursive: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'q-client.log'), values.map((currentUsage, i) => {
    const line = {
      commandName: 'GetUsageLimitsCommand',
      output: { usageBreakdownList: [{ resourceType: 'CREDIT', unit: 'INVOCATIONS', currentUsage }] },
    };
    return timestamps[i].replace('T', ' ').replace('Z', '.000') + ' [info] ' + JSON.stringify(line);
  }).join('\n'));
}

for (const uploadProject of [true, false]) {
  test(`a fractional first IDE sync waits for credits instead of locking in v3 (projects: ${uploadProject})`, async t => {
    const { sessions, env, sync, uploads } = await localIngest(t, uploadProject);
    writeNative(sessions, 'sess_new');
    writeCredits(env, [1.1, 1.2]);
    await sync();
    assert.deepEqual(uploads, [], 'no CLI token key before the first whole credit');
    writeCredits(env, [1.1, 1.2, 6.7]);
    await sync();
    assert.deepEqual(uploads.splice(0).map(b => [bucketKey(b), b.totalTokens]), [
      ['kiro|kiro-credits|unknown|kiro-mixed-fixture|2026-10-31T11:00:00.000Z', 5],
    ]);
    await sync();
    assert.deepEqual(uploads, [], 'an unchanged credit delta is not re-sent');
  });
}

test('a log without any valid credit readings does not suppress v3', async t => {
  const { sessions, env, sync, uploads } = await localIngest(t);
  writeNative(sessions, 'sess_new');
  writeCredits(env, [null, '', -1]);
  await sync();
  assert.deepEqual(uploads.map(bucketKey), [b, c]);
});

test('the first IDE credit wait ends only when a v3 call is over seven days newer', async t => {
  const { sessions, env, sync, uploads } = await localIngest(t);
  // These are historic timestamps; the current wall clock must not expire the
  // wait. Scan the newest call by time, not the first/last directory visited.
  writeNative(sessions, 'sess_new', [0], 'first', ['2026-11-06T10:05:00Z']);
  writeCredits(env, [1.1]);
  const waiting = await sync();
  assert.match(waiting.stderr, /kiro: upload withheld: waiting for the first whole IDE credit/);
  const history = JSON.parse(readFileSync(join(env.VIBE_USAGE_STATE_DIR, 'sync-history.json'), 'utf8'));
  assert.equal(history.entries.at(-1).tools.kiro.warnings.upload_withheld, 1);
  assert.deepEqual(uploads, [], 'an IDE reading exactly seven days older still wins');

  writeNative(sessions, 'sess_new', [0], 'first', ['2026-11-06T10:05:01Z']);
  writeNative(sessions, 'sess_older', [0], 'second', ['2026-10-31T11:05:00Z']);
  const released = await sync();
  assert.doesNotMatch(released.stderr, /kiro: upload withheld/);
  assert.deepEqual(uploads.splice(0).map(bucketKey).sort(), [
    c, 'kiro|claude-sonnet-4.5|classic|kiro-mixed-fixture|2026-11-06T10:00:00.000Z',
  ]);
  writeCredits(env, [1.1, 6.7], ['2026-11-06T10:06:00Z', '2026-11-06T10:07:00Z']);
  await sync();
  assert.deepEqual(uploads, [], 'later IDE use must not add a second unit or resend Kiro');
});

test('pre-upgrade IDE deltas do not lock a new target out of newer v3 usage', async t => {
  const { sessions, env, sync, uploads } = await localIngest(t);
  writeCredits(env, [1, 3]);
  writeNative(sessions, 'sess_new', [0], 'first', ['2026-11-08T10:05:00Z']);
  await sync();
  assert.deepEqual(uploads.map(bucketKey), [
    'kiro|claude-sonnet-4.5|classic|kiro-mixed-fixture|2026-11-08T10:00:00.000Z',
  ]);
});

test('a first-sync log rotation inside the wait window does not lock in v3 tokens', async t => {
  const { sessions, env, sync, uploads } = await localIngest(t);
  // Observe a fractional reading even before the first v3 call exists.
  writeCredits(env, [1.1]);
  await sync();
  writeNative(sessions, 'sess_new');
  const log = join(env.KIRO_USER_PATH, '..', 'logs', 'q-client.log');
  renameSync(log, `${log}.1`);
  writeCredits(env, []);
  const rotated = await sync();
  assert.match(rotated.stderr, /kiro: upload withheld: waiting for the first whole IDE credit/);
  assert.deepEqual(uploads, [], 'a visible rotated log still supplies the latest reading');
  rmSync(`${log}.1`);
  const gap = await sync();
  assert.doesNotMatch(gap.stderr, /kiro:/, 'the same hold is not reported again (#294)');
  assert.deepEqual(uploads, [], 'even with no remaining readings the same-target watermark still applies');

  writeCredits(env, [1.2, 6.7], date.slice(1));
  await sync();
  assert.deepEqual(uploads.map(b => [bucketKey(b), b.totalTokens]), [
    ['kiro|kiro-credits|unknown|kiro-mixed-fixture|2026-10-31T11:00:00.000Z', 5],
  ]);
});

test('an IDE watermark does not carry over when the upload target changes', async t => {
  const { sessions, env, sync, uploads } = await localIngest(t);
  writeNative(sessions, 'sess_new');
  writeCredits(env, [1.1]);
  await sync();
  assert.deepEqual(uploads, []);
  writeCredits(env, []);
  const path = join(env.VIBE_USAGE_CONFIG_DIR, 'config.json');
  const config = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify({ ...config, apiKey: 'vbu_new_synthetic_account' }));
  await sync();
  assert.deepEqual(uploads.map(bucketKey), [b, c]);
});

test('when the last token source disappears, warn and retain the prior keys', async t => {
  const { sessions, sync, uploads } = await localIngest(t);
  writeNative(sessions, 'sess_new');
  await sync();
  assert.deepEqual(uploads.splice(0).map(bucketKey), [b, c]);
  const dir = join(sessions, 'wk', 'sess_new');
  renameSync(dir, join(sessions, 'held'));
  const gap = await sync();
  assert.match(gap.stderr, /kiro: upload withheld: no token history available/);
  renameSync(join(sessions, 'held'), dir);
  await sync();
  assert.deepEqual(uploads, []);
});

test('an existing IDE user keeps shared credits through a v3 upgrade and log rotation', async t => {
  const { sessions, env, sync, uploads } = await localIngest(t);
  writeCredits(env, [1, 3]);
  await sync(process.env.KIRO_REPRO_BASE);
  assert.deepEqual(uploads.splice(0).map(bucketKey), [
    'kiro|kiro-credits|unknown|kiro-mixed-fixture|2026-10-30T10:30:00.000Z',
  ]);
  writeNative(sessions, 'sess_new');
  await sync();
  assert.deepEqual(uploads, []);
  writeCredits(env, []);
  const gap = await sync();
  assert.match(gap.stderr, /kiro: upload withheld: no whole-credit delta available/);
  await sync();
  assert.deepEqual(uploads, [], 'do not fill a gap in credit snapshots with CLI estimates');
  writeCredits(env, [1, 3, 8]);
  await sync();
  assert.deepEqual(uploads.map(bucketKey), [
    'kiro|kiro-credits|unknown|kiro-mixed-fixture|2026-10-31T11:00:00.000Z',
  ]);
  assert.equal(uploads[0].totalTokens, 5);
});

test('sync explains the credit measure and each hold once; status and doctor keep saying it (#294)', async t => {
  const { sessions, env, sync, uploads } = await localIngest(t);
  const history = () => JSON.parse(readFileSync(join(env.VIBE_USAGE_STATE_DIR, 'sync-history.json'), 'utf8'));
  // The local server stands in for the npm registry `doctor` probes, too.
  const { apiUrl } = JSON.parse(readFileSync(join(env.VIBE_USAGE_CONFIG_DIR, 'config.json'), 'utf8'));
  const cliEnv = { ...env, npm_config_registry: apiUrl, VIBE_USAGE_SYSTEM_PROXY: '0' };
  const cli = async (...args) => (await exec(process.execPath, [bin, ...args], { env: cliEnv })).stdout;
  const notice = /按 IDE 积分统计.*Kiro CLI 的 token 没有计入/;
  const waiting = /kiro: upload withheld: waiting for the first whole IDE credit/;
  const gap = /kiro: upload withheld: no whole-credit delta available/;

  writeNative(sessions, 'sess_new');
  writeCredits(env, [1.1]);
  const held = await sync();
  assert.match(held.stderr, waiting);
  assert.doesNotMatch(held.stderr, notice, 'no measure is chosen while waiting');
  const waitingStatus = await cli('status');
  assert.doesNotMatch(waitingStatus, notice);
  assert.match(waitingStatus, waiting, 'status keeps the reason sync says once');
  assert.doesNotMatch(await cli('doctor'), notice);

  writeCredits(env, [1, 3]);
  const first = await sync();
  assert.equal(uploads.splice(0).length, 1);
  assert.equal(first.stderr.match(new RegExp(notice, 'g')).length, 1);
  assert.doesNotMatch(first.stdout, notice, 'the desktop apps show stdout as the result');
  assert.doesNotMatch((await sync()).stderr, /kiro:/);

  writeCredits(env, []);
  assert.match((await sync()).stderr, gap, 'another reason is reported');
  assert.doesNotMatch((await sync()).stderr, /kiro:/);
  assert.equal(history().entries.at(-1).tools.kiro.warnings.upload_withheld, 1, 'every held sync stays in the history');
  assert.match(await cli('status'), notice);
  const doctor = await cli('doctor');
  assert.match(doctor, notice);
  assert.match(doctor, /upload_withheld/);
  assert.doesNotMatch(await cli('doctor', '--json'), notice, 'no undocumented text in the JSON contract');

  writeCredits(env, [1, 3]);
  assert.doesNotMatch((await sync()).stderr, /kiro:/, 'the measure did not change');
  writeCredits(env, []);
  assert.match((await sync()).stderr, gap, 'a hold that comes back is reported again');
  assert.deepEqual(uploads, []);
});

test('a target already on credits before the upgrade is told once (#294)', async t => {
  const { env, sync } = await localIngest(t);
  writeCredits(env, [1, 3]);
  await sync();
  const path = join(env.VIBE_USAGE_STATE_DIR, 'state.json');
  const { parserMeta, ...older } = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(parserMeta.kiro, { measure: 'credits' });
  writeFileSync(path, JSON.stringify(older));
  assert.match((await sync()).stderr, /按 IDE 积分统计/);
  assert.doesNotMatch((await sync()).stderr, /kiro:/);
});

test('a failed upload after complete IDE log rotation cannot reset the confirmed credit basis', async t => {
  const { sessions, env, sync, uploads, rejected, setOffline } = await localIngest(t);
  const prefix = 'kiro|kiro-credits|unknown|kiro-mixed-fixture|';
  const old = prefix + '2026-10-30T10:30:00.000Z';
  const replacement = prefix + '2026-10-31T10:30:00.000Z';
  const stateKeys = () => Object.keys(JSON.parse(readFileSync(join(env.VIBE_USAGE_STATE_DIR, 'state.json'))).buckets);

  writeNative(sessions, 'sess_old', [1]);
  writeCredits(env, [1, 3]);
  await sync();
  assert.deepEqual(uploads.splice(0).map(b => [bucketKey(b), b.totalTokens]), [[old, 2]]);

  writeCredits(env, [10, 13], ['2026-10-31T10:05:00Z', '2026-10-31T10:35:00Z']);
  setOffline(true);
  await assert.rejects(sync(), /503/);
  assert.deepEqual(rejected, [[replacement], [replacement], [replacement]]);
  assert.deepEqual(stateKeys(), [old], 'never replace an acknowledged key with an unacknowledged one');

  writeNative(sessions, 'sess_later', [0], 'later', ['2026-11-10T10:05:00Z']);
  setOffline(false);
  await sync();
  assert.deepEqual(uploads.splice(0).map(b => [bucketKey(b), b.totalTokens]), [[replacement, 3]]);
  assert.deepEqual(stateKeys(), [replacement]);
  await sync();
  assert.deepEqual(uploads, [], 'neither CLI tokens nor already accepted credits are re-sent');
});

test('a v3-only installation never adds a second measure when shared credits appear later', async t => {
  const { sessions, env, sync, uploads } = await localIngest(t);
  writeNative(sessions, 'sess_new');
  await sync();
  assert.deepEqual(uploads.splice(0).map(bucketKey), [b, c]);
  writeCredits(env, [1, 3, 8]);
  await sync();
  assert.deepEqual(uploads, []);
  writeNative(sessions, 'sess_another', [0]);
  await sync();
  assert.deepEqual(uploads.map(bucketKey), [
    'kiro|claude-sonnet-4.5|classic|kiro-mixed-fixture|2026-10-30T10:00:00.000Z',
  ]);
});

test('fresh IDE + v3 installs prefer shared credits; rebinding does not import the old measure', async t => {
  const { sessions, env, sync, uploads } = await localIngest(t);
  writeNative(sessions, 'sess_new');
  writeCredits(env, [1, 3]);
  await sync();
  assert.deepEqual(uploads.splice(0).map(bucketKey), [
    'kiro|kiro-credits|unknown|kiro-mixed-fixture|2026-10-30T10:30:00.000Z',
  ]);
  writeCredits(env, []);
  const path = join(env.VIBE_USAGE_CONFIG_DIR, 'config.json');
  const config = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify({ ...config, apiKey: 'vbu_new_synthetic_account' }));
  await sync();
  assert.deepEqual(uploads.map(bucketKey), [b, c]);
});

test('a zero-byte v2 stream cannot replace prior keys with archive projects', async t => {
  const { sessions, archives, id, sync, uploads } = await replay(t);
  const file = join(sessions, id + '.jsonl');
  const original = readFileSync(file);
  writeFileSync(file, '');
  writeArchive(archives);
  const gap = await sync();
  assert.match(gap.stderr, /kiro: upload withheld: prior token keys cannot be reproduced/);
  assert.deepEqual(uploads, [], 'no full path from the archive while a shipped v2 key is missing');
  writeFileSync(file, original.toString().split('\n')[0]);
  await sync();
  assert.deepEqual(uploads, [], 'a prompt-only stream is not proof of an empty legacy store');
  writeFileSync(file, original);
  await sync();
  assert.deepEqual(uploads, [], 'the old v2 and continuation keys are still acknowledged');
});

test('an unused v2 placeholder does not stop a fresh or already synced v3 workspace', async t => {
  const { sessions, sync, uploads } = await localIngest(t);
  writeFileSync(join(sessions, 'empty.jsonl'), '');
  writeNative(sessions, 'sess_new');
  await sync();
  assert.deepEqual(uploads.splice(0).map(bucketKey), [b, c]);
  rmSync(join(sessions, 'wk', 'sess_new'), { recursive: true });
  writeNative(sessions, 'sess_another', [0]);
  await sync();
  assert.deepEqual(uploads.map(bucketKey), [
    'kiro|claude-sonnet-4.5|classic|kiro-mixed-fixture|2026-10-30T10:00:00.000Z',
  ]);
});
