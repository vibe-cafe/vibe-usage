// A command that holds its config in memory must not undo what a desktop app
// or another command wrote to config.json meanwhile (#266): a sync used to
// write its whole copy back, key included, over 「重置配置」 or a re-link.
// Synthetic keys, a temporary directory and a loopback server only.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

const dir = mkdtempSync(join(tmpdir(), 'vibe-usage-config-write-'));
process.env.VIBE_USAGE_STATE_DIR = dir;
process.env.VIBE_USAGE_CONFIG_DIR = dir;
process.env.VIBE_USAGE_CACHE_DIR = join(dir, 'cache');
process.env.VIBE_USAGE_DEV = '0';
// The Magpie ledger of the machine running the tests must not be found.
process.env.XDG_CONFIG_HOME = dir;
delete process.env.VIBE_USAGE_MAGPIE_TEST_FILE;
delete process.env.VIBE_USAGE_API_URL;
test.after(() => rmSync(dir, { recursive: true, force: true }));

const { patchConfig } = await import('../src/config.js');
const { clearState, loadState, saveState, stateIdentity } = await import('../src/state.js');
const { parsers } = await import('../src/parsers/index.js');
const { runReset } = await import('../src/reset.js');
const { runSync } = await import('../src/sync.js');

const FILE = join(dir, 'config.json');
const write = value => writeFileSync(FILE, JSON.stringify(value));
const read = () => (existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : null);

test('patchConfig changes only the named fields, and nothing once the key is gone or another', () => {
  write({ apiKey: 'vbu_old', apiUrl: 'http://127.0.0.1:1', hostname: 'h', lastSync: 1, codexExtraHome: '/new' });
  assert.equal(patchConfig('vbu_old', { lastSync: undefined, lastUploadProject: false }), true);
  assert.deepEqual(read(), { apiKey: 'vbu_old', apiUrl: 'http://127.0.0.1:1', hostname: 'h', codexExtraHome: '/new', lastUploadProject: false });

  for (const now of [{ hostname: 'h' }, { apiKey: 'vbu_new', hostname: 'h' }]) {
    write(now);
    assert.equal(patchConfig('vbu_old', { lastUploadProject: false }), false);
    assert.deepEqual(read(), now);
  }
  rmSync(FILE);
  assert.equal(patchConfig('vbu_old', { lastUploadProject: false }), false);
  assert.equal(existsSync(FILE), false);
  writeFileSync(FILE, '{ "apiKey": "vbu_o');
  assert.equal(patchConfig('vbu_old', { lastUploadProject: false }), false);
  assert.equal(readFileSync(FILE, 'utf8'), '{ "apiKey": "vbu_o');
});

/** Our server on loopback: every request with the key it carried, and a hook per request. */
async function standIn(t) {
  const seen = { requests: [], uploaded: [], before: () => {} };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const path = req.url.split('?')[0].replace('/api/usage/', '');
      const key = req.headers.authorization?.replace('Bearer ', '');
      seen.requests.push(`${req.method} ${path} ${key}`);
      seen.before(req.method, path);
      const body = Buffer.concat(chunks);
      if (req.method === 'POST' && path === 'ingest') {
        const { buckets } = JSON.parse(req.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body);
        seen.uploaded.push(...buckets.map(bucket => `${key} ${bucket.model}`));
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(path === 'settings' ? { uploadProject: true, codexUltrafast: { startAt: null } } : { ingested: 1, deleted: 1 }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  seen.apiUrl = `http://127.0.0.1:${server.address().port}`;
  const saved = { ...parsers };
  t.after(() => {
    delete parsers['config-write-test'];
    Object.assign(parsers, saved);
  });
  for (const source of Object.keys(parsers)) delete parsers[source];
  parsers['config-write-test'] = async () => ({ buckets: [{ source: 'config-write-test', model: 'model', project: 'project',
    bucketStart: '2026-12-15T00:00:00.000Z', inputTokens: 1, outputTokens: 0, cachedInputTokens: 0,
    reasoningOutputTokens: 0, totalTokens: 1 }], sessions: [] });
  return seen;
}

test('a reset, a re-link or a setting saved while a sync runs stays as it was saved', async t => {
  const h = await standIn(t);
  const { apiUrl } = h;
  const linked = { apiKey: 'vbu_old', apiUrl, hostname: 'h' };
  for (const [name, meanwhile, expected] of [
    ['a reset by a desktop app', { hostname: 'h', kikiStartAt: 'none' }, { hostname: 'h', kikiStartAt: 'none' }],
    ['config.json deleted', null, null],
    ['linked again with a new key', { ...linked, apiKey: 'vbu_new' }, { ...linked, apiKey: 'vbu_new' }],
    ['another setting saved', { ...linked, codexExtraHome: '/new' },
      { ...linked, codexExtraHome: '/new', lastUploadProject: true, lastUploadProjectApiUrl: apiUrl }],
  ]) {
    write(linked);
    let ran = 0;
    h.before = (method, path) => {
      if (path !== 'settings') return;
      ran += 1;
      if (meanwhile) write(meanwhile); else rmSync(FILE);
    };
    await runSync({ throws: true, quiet: true, surface: 'daemon' });
    assert.equal(ran, 1, name);
    assert.deepEqual(read(), expected, name);
  }
});

/** `reset` as the command runs it, answering the question; returns what it printed. */
async function reset(t, args, { answer = () => {} } = {}) {
  const printed = [];
  const mocks = [
    t.mock.method(console, 'log', () => {}),
    t.mock.method(console, 'error', line => printed.push(line)),
    t.mock.method(process, 'exit', code => { throw new Error(`exit ${code}`); }),
  ];
  let exit = null;
  try {
    await runReset(args, { prompt: async () => { answer(); return 'y'; } });
  } catch (err) {
    exit = err.message;
  } finally {
    for (const mock of mocks) mock.mock.restore();
  }
  return { exit, printed: printed.join('\n') };
}

test('reset neither deletes nor uploads for an account linked while it was asking', async t => {
  const h = await standIn(t);
  const linked = { apiKey: 'vbu_old', apiUrl: h.apiUrl, hostname: 'h' };
  for (const args of [[], ['--local']]) {
    for (const meanwhile of [{ ...linked, apiKey: 'vbu_new' }, { ...linked, apiUrl: 'http://127.0.0.1:1' }, { hostname: 'h' }]) {
      write(linked);
      const { exit, printed } = await reset(t, args, { answer: () => write(meanwhile) });
      assert.equal(exit, 'exit 1');
      assert.match(printed, /没有删除任何数据/);
      // A plain `reset` after `reset --local` would delete the whole account.
      assert.match(printed, args.length ? /再运行一次刚才的 reset --local 命令/ : /再运行一次刚才的 reset 命令/);
      assert.deepEqual(h.requests, []);
      assert.deepEqual(read(), meanwhile);
    }
  }
});

test('reset stops after the delete when another account was linked meanwhile, and the deleted one is made up later', async t => {
  const h = await standIn(t);
  const linked = { apiKey: 'vbu_old_account', apiUrl: h.apiUrl, hostname: 'h' };
  const other = { ...linked, apiKey: 'vbu_new_account', magpieStartAt: '2026-12-22T09:00:00.000Z' };
  const old = stateIdentity({ apiUrl: h.apiUrl, apiKey: linked.apiKey });
  // What the new account's own sync may have saved before the delete returned.
  const theirs = { buckets: { theirs: 'hash' }, sessions: {} };
  for (const [args, syncedMeanwhile] of [[['--local'], false], [['--local'], true], [[], false]]) {
    clearState();
    write({ ...linked, magpieStartAt: '2026-12-01T09:00:00.000Z' });
    h.before = () => {};
    await runSync({ throws: true, quiet: true });
    h.requests.length = 0;
    h.uploaded.length = 0;
    h.before = method => {
      if (method !== 'DELETE') return;
      write(other);
      if (syncedMeanwhile) saveState(theirs, stateIdentity({ apiUrl: h.apiUrl, apiKey: other.apiKey }));
    };
    const { exit, printed } = await reset(t, args);
    // One delete with the old key, and nothing at all with the new one.
    assert.deepEqual(h.requests, ['DELETE ingest vbu_old_account']);
    assert.equal(exit, 'exit 1');
    assert.match(printed, /没有重新上传/);
    assert.match(printed, args.length
      ? /原账号（API key vbu_old_\.\.\.，http:\/\/127\.0\.0\.1:\d+）在当前机器（h）的云端数据/
      : /原账号（API key vbu_old_\.\.\.，http:\/\/127\.0\.0\.1:\d+）的云端数据/);
    assert.match(printed, /重新链接原账号，下一次同步会从这台电脑的本地日志补传用量/);
    assert.match(printed, args.length ? /在原账号下再运行一次刚才的 reset --local 命令/ : /在原账号下再运行一次刚才的 reset 命令/);
    assert.deepEqual(read(), other);
    if (syncedMeanwhile) {
      assert.deepEqual(loadState(stateIdentity({ apiUrl: h.apiUrl, apiKey: other.apiKey })), theirs);
    } else {
      assert.deepEqual(loadState(old), { buckets: {}, sessions: {}, rebuildMagpie: true });
    }
    // Linked to the old account again: an ordinary sync uploads what was deleted.
    write(linked);
    await runSync({ throws: true, quiet: true });
    assert.deepEqual(h.uploaded, ['vbu_old_account model']);
  }
});

test('reset without a change deletes and uploads with the same key', async t => {
  const h = await standIn(t);
  clearState();
  write({ apiKey: 'vbu_old', apiUrl: h.apiUrl, hostname: 'h' });
  const { exit } = await reset(t, []);
  assert.equal(exit, null);
  assert.equal(h.requests[0], 'DELETE ingest vbu_old');
  assert.ok(h.requests.every(line => line.endsWith(' vbu_old')), h.requests.join('\n'));
  assert.deepEqual(h.uploaded, ['vbu_old model']);
});
