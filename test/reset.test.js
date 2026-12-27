import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// reset.js's config/state dependencies resolve their dirs at module load —
// redirect both to a throwaway dir before importing anything.
const dir = mkdtempSync(join(tmpdir(), 'vibe-usage-reset-test-'));
process.env.VIBE_USAGE_STATE_DIR = dir;
process.env.VIBE_USAGE_CONFIG_DIR = dir;

const { saveConfig } = await import('../src/config.js');
const { saveState, loadState, getStatePath } = await import('../src/state.js');
const { runReset } = await import('../src/reset.js');

// The runner reads this file's results from the same stdout: printing there now
// and then breaks its parsing ("Unable to deserialize cloned data") on CI.
test.beforeEach((t) => { t.mock.method(console, 'log', () => {}); });

const cursorThroughMs = Date.parse('2026-12-27T10:00:00Z');
function seed() {
  saveConfig({ apiKey: 'vbu_test', hostname: 'persisted-host' });
  saveState({
    buckets: { 'codex|m|p|persisted-host|t': 'hash' },
    sessions: { 'codex|s1': 'hash2' },
    parserMeta: { cursor: { account: 'fixture' }, grok: { cursorThroughMs } },
  });
}

function makeDeps(overrides = {}) {
  const calls = { deleted: [], resynced: 0, stateAtResync: null };
  return {
    calls,
    deps: {
      prompt: async () => 'y',
      deleteAllData: async (apiUrl, apiKey, opts) => {
        calls.deleted.push({ apiUrl, apiKey, opts });
        return { deleted: 3, sessions: 1 };
      },
      runSync: async ({ uploadState }) => {
        calls.resynced++;
        calls.uploadState = uploadState;
        // The whole point of the fix: by the time the re-sync runs, the old
        // upload state must already be gone, or the diff uploads zero bytes.
        calls.stateAtResync = loadState();
      },
      ...overrides,
    },
  };
}

test('reset clears upload hashes and the Grok cutoff both on disk and in the state handed to sync', async () => {
  seed();
  assert.equal(loadState().parserMeta.grok.cursorThroughMs, cursorThroughMs);
  const { calls, deps } = makeDeps();
  await runReset([], deps);

  assert.equal(calls.deleted.length, 1);
  assert.equal(calls.deleted[0].opts, undefined); // full reset: no hostname filter
  assert.equal(calls.resynced, 1);
  assert.deepEqual(calls.stateAtResync, { buckets: {}, sessions: {} });
  assert.deepEqual(calls.uploadState, calls.stateAtResync);
});

test('reset --local deletes using the persisted hostname, not os.hostname()', async () => {
  seed();
  const { calls, deps } = makeDeps();
  await runReset(['--local'], deps);

  assert.equal(calls.deleted.length, 1);
  assert.deepEqual(calls.deleted[0].opts, { hostname: 'persisted-host' });
  assert.equal(calls.resynced, 1);
  assert.deepEqual(calls.uploadState, { buckets: {}, sessions: {} });
});

test('legacy reset --host remains a host-only alias', async () => {
  seed();
  const { calls, deps } = makeDeps();
  await runReset(['--host'], deps);

  assert.equal(calls.deleted.length, 1);
  assert.deepEqual(calls.deleted[0].opts, { hostname: 'persisted-host' });
  assert.equal(calls.resynced, 1);
});

test('reset aborted at the prompt deletes nothing and keeps state intact', async () => {
  seed();
  const { calls, deps } = makeDeps({ prompt: async () => 'n' });
  await runReset([], deps);

  assert.equal(calls.deleted.length, 0);
  assert.equal(calls.resynced, 0);
  assert.equal(Object.keys(loadState().buckets).length, 1);
});

/** Run a reset whose delete fails; returns the exit code and what stderr got. */
async function failedReset(args, deps) {
  const errors = [];
  const realError = console.error;
  const realExit = process.exit;
  let exitCode;
  console.error = message => { errors.push(String(message)); };
  process.exit = (code) => { exitCode = code; throw new Error('exit'); };
  try {
    await assert.rejects(runReset(args, deps), /^Error: exit$/);
  } finally {
    console.error = realError;
    process.exit = realExit;
  }
  return { exitCode, stderr: errors.join('\n') };
}

// #264: the delete may have been carried out although no answer came back.
// state.json still says everything is uploaded, so only another reset brings
// deleted history back: the message must say so.
for (const args of [[], ['--local']]) {
  test(`${['reset', ...args].join(' ')} asks to run again when the server deleted but the answer was lost`, async () => {
    let deletes = 0;
    const server = createServer((req, res) => {
      if (req.method === 'DELETE') deletes++;
      // Received and acted on; the connection goes before any answer.
      res.socket.destroy();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      seed();
      saveConfig({ apiKey: 'vbu_test', hostname: 'persisted-host', apiUrl: `http://127.0.0.1:${server.address().port}` });
      const { calls, deps } = makeDeps();
      delete deps.deleteAllData; // the real request
      const { exitCode, stderr } = await failedReset(args, deps);

      assert.equal(deletes, 1);
      assert.equal(exitCode, 1);
      assert.match(stderr, /云端数据可能已经删除；请再运行一次刚才的 reset 命令/);
      assert.doesNotMatch(stderr, /npx/, 'a copied command would drop VIBE_USAGE_DEV and reset the other account');
      assert.equal(calls.resynced, 0);
      assert.equal(Object.keys(loadState().buckets).length, 1);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
}

test('reset says the outcome is unknown only when it is', async () => {
  const fail = (message, fields = {}) => Object.assign(new Error(message), fields);
  const unknown = [
    fail('Request timed out (60s)'),
    fail('Connection closed before the response was complete', { code: 'ECONNRESET' }),
    fail('HTTP 502: bad gateway', { statusCode: 502 }),
    fail('HTTP 504: gateway timeout', { statusCode: 504 }),
  ];
  const notDeleted = [
    fail('HTTP 403: forbidden', { statusCode: 403 }),
    fail('HTTP 500: error', { statusCode: 500 }),
    fail('HTTP 503: frozen', { statusCode: 503 }),
    fail('getaddrinfo ENOTFOUND example.test', { code: 'ENOTFOUND' }),
    fail('connect ECONNREFUSED 127.0.0.1:1', { code: 'ECONNREFUSED' }),
    fail('没有连接服务器', { code: 'EPROXYUNRESOLVED' }),
  ];
  for (const err of [...unknown, ...notDeleted, fail('UNAUTHORIZED')]) {
    seed();
    const { calls, deps } = makeDeps({ deleteAllData: async () => { throw err; } });
    const { exitCode, stderr } = await failedReset([], deps);
    assert.equal(exitCode, 1);
    assert.equal(calls.resynced, 0);
    assert.equal(stderr.includes('可能已经删除'), unknown.includes(err), `${err.message}: ${stderr}`);
    if (notDeleted.includes(err)) assert.ok(stderr.includes(`删除云端数据失败: ${err.message}`), stderr);
    if (err.message === 'UNAUTHORIZED') assert.match(stderr, /API Key 无效/);
  }
});

test('getStatePath stays inside the redirected test dir', () => {
  assert.ok(getStatePath().startsWith(dir));
});
