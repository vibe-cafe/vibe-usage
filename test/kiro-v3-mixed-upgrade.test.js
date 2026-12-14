// Synthetic two-sync upgrade against a localhost ingest stub. By default the
// first sync sees only v2; KIRO_REPRO_BASE can point to a separate 0435f2b
// checkout to run it with the actual pre-v3 CLI.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { bucketKey } from '../src/state.js';

const exec = promisify(execFile);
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

async function replay(t, { sharedId = true, promptIds = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'kiro-mixed-upgrade-'));
  const sessions = join(root, 'sessions');
  const archives = join(root, 'archives');
  const config = join(root, 'config');
  for (const dir of [sessions, archives, config]) mkdirSync(dir);
  const id = 'sess_upgraded';
  const windows = 'C:\\fixtures\\classic';
  const rows = [0, 1].flatMap(i => [
    { kind: 'Prompt', data: {
      message_id: promptIds ? 'u' + i : undefined,
      meta: { timestamp: Date.parse(date[i]) / 1000 }, content: [{ kind: 'text', data: input[i] }],
    } },
    { kind: 'AssistantMessage', data: { content: [{ kind: 'thinking', data: { text: output[i], modelId: model } }] } },
  ]);
  writeFileSync(join(sessions, id + '.json'), JSON.stringify({ cwd: windows }));
  writeFileSync(join(sessions, id + '.jsonl'), rows.map(r => JSON.stringify(r)).join('\n'));

  const uploads = [];
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url.split('?')[0] === '/api/usage/settings') return res.end(JSON.stringify({ uploadProject: true }));
    if (req.url === '/api/usage/ingest' && req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { buckets } = JSON.parse(gunzipSync(Buffer.concat(chunks)));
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
  await sync(process.env.KIRO_REPRO_BASE);
  assert.deepEqual(uploads.map(bucketKey), [
    'kiro|claude-sonnet-4.5|C:\\fixtures\\classic|kiro-mixed-fixture|2026-10-30T10:00:00.000Z',
    'kiro|claude-sonnet-4.5|C:\\fixtures\\classic|kiro-mixed-fixture|2026-10-30T10:30:00.000Z',
  ], 'the shipped keys for A and B must not change');
  uploads.length = 0;

  const nativeId = sharedId ? id : 'sess_other';
  const dir = join(sessions, 'wk', nativeId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'session.json'), JSON.stringify({ id: nativeId, workspacePaths: [windows], modelId: model }));
  const v3 = [1, 2].flatMap(i => [
    { id: 'u' + i, timestamp: date[i], payload: { type: 'user', content: input[i] } },
    { id: 'r' + i, timestamp: date[i], payload: {
      type: 'assistant', operationType: 'Reasoning', reasoningModelId: model, executionId: 'call' + i, content: output[i],
    } },
    { id: 'end' + i, timestamp: date[i], payload: { type: 'turn_end', executionId: 'call' + i } },
  ]);
  writeFileSync(join(dir, 'messages.jsonl'), v3.map(r => JSON.stringify(r)).join('\n'));
  await sync();
  const upgrade = uploads.splice(0);
  await sync();
  assert.equal(uploads.length, 0, 'same candidate repeated sync is incremental');
  return upgrade;
}

const b = 'kiro|claude-sonnet-4.5|classic|kiro-mixed-fixture|2026-10-30T10:30:00.000Z';
const c = 'kiro|claude-sonnet-4.5|classic|kiro-mixed-fixture|2026-10-31T11:00:00.000Z';

test('Kiro A,B → B,C with matching session and prompt IDs uploads only C', async t => {
  const upgrade = await replay(t);
  assert.deepEqual(upgrade.map(bucketKey), [c]);
  assert.equal(upgrade[0].cachedInputTokens, 8, 'replay B for context without counting it again');
});

test('Kiro same-ID upgrade without v2 prompt IDs preserves v2 despite identical text and timing', async t => {
  // The original diagnostic had no verifiable identity for B.
  assert.deepEqual(await replay(t, { promptIds: false }), []);
});

test('Kiro different session IDs keep independent B,C despite identical IDs, text and timing', async t => {
  const upgrade = await replay(t, { sharedId: false });
  assert.deepEqual(upgrade.map(bucketKey), [b, c]);
});
