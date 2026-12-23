// A command that holds its config in memory must not undo what a desktop app
// or another command wrote to config.json meanwhile (#266): a sync used to
// write its whole copy back, key included, over 「重置配置」 or a re-link. The
// upload state works the same way (#307): a sync used to write its old state
// back over a `reset`, and to go on uploading to an account no longer linked.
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
const { bucketKey, clearState, getStatePath, loadState, saveState, stateIdentity } = await import('../src/state.js');
const { readSyncHistory } = await import('../src/sync-history.js');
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

const bucket = model => ({ source: 'config-write-test', model, project: 'project',
  bucketStart: '2026-12-15T00:00:00.000Z', inputTokens: 1, outputTokens: 0, cachedInputTokens: 0,
  reasoningOutputTokens: 0, totalTokens: 1 });

/**
 * Our server on loopback: every request with the key it carried, and a hook
 * per request (`before` what the server does with it, `after` before its answer).
 */
async function standIn(t) {
  const seen = { requests: [], uploaded: [], table: new Set(), models: ['model'], before: () => {}, after: () => {} };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', async () => {
      const path = req.url.split('?')[0].replace('/api/usage/', '');
      const key = req.headers.authorization?.replace('Bearer ', '');
      seen.requests.push(`${req.method} ${path} ${key}`);
      await seen.before(req.method, path);
      const body = Buffer.concat(chunks);
      let ingested = 0;
      if (req.method === 'POST' && path === 'ingest') {
        const { buckets } = JSON.parse(req.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body);
        seen.uploaded.push(...buckets.map(bucket => `${key} ${bucket.model}`));
        ingested = buckets.length;
        for (const bucket of buckets) seen.table.add(`${key} ${bucket.model}`);
      }
      if (req.method === 'DELETE') seen.table.clear();
      await seen.after(req.method, path);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(path === 'settings' ? { uploadProject: true, codexUltrafast: { startAt: null } } : { ingested, deleted: 1 }));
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
  parsers['config-write-test'] = async () => ({ buckets: seen.models.map(bucket), sessions: [] });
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
    h.requests.length = 0;
    const run = runSync({ throws: true, quiet: true, surface: 'daemon' });
    // Another account or none: nothing goes up with the key it started with (#307).
    if (meanwhile?.apiKey === linked.apiKey) await run;
    else {
      await assert.rejects(run, { code: 'CONFIG_CHANGED' }, name);
      assert.deepEqual(h.requests, ['GET settings vbu_old'], name);
    }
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

const daemonSync = () => runSync({ throws: true, quiet: true, surface: 'daemon' });
const state = () => (existsSync(getStatePath()) ? readFileSync(getStatePath(), 'utf8') : null);
const count = (h, line) => h.requests.filter(request => request.startsWith(line)).length;
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
// One uploaded bucket and 101 new ones: the next sync sends two batches.
const HISTORY = ['uploaded', ...Array.from({ length: 101 }, (_, i) => `new-${i}`)];

/** A sync that has loaded its state and waits for the answer to its first batch. */
async function syncInFlight(h, { stored = true, first = false } = {}) {
  h.models = ['uploaded'];
  h.before = h.after = () => {};
  if (!first) await daemonSync();
  h.models = HISTORY;
  h.requests.length = 0;
  h.uploaded.length = 0;
  const reached = deferred();
  const answer = deferred();
  const hold = async (method, path) => {
    if (method !== 'POST' || path !== 'ingest' || count(h, 'POST ingest') > 1) return;
    reached.resolve();
    await answer.promise;
  };
  if (stored) h.after = hold; else h.before = hold;
  const run = daemonSync().then(() => null, err => err);
  await reached.promise;
  return { run, answer: answer.resolve };
}

for (const args of [[], ['--local']]) {
  for (const magpieStartAt of [undefined, 'none']) {
    for (const stored of [true, false]) {
      const name = `${['reset', ...args].join(' ')}${magpieStartAt ? ' with a Magpie cut' : ''}, its batch reaching the server ${stored ? 'before' : 'after'} the delete`;
      test(`a sync running during a reset stops and the history comes back: ${name}`, async t => {
        const h = await standIn(t);
        clearState();
        write({ apiKey: 'vbu_old', apiUrl: h.apiUrl, hostname: 'h', magpieStartAt });
        const { run, answer } = await syncInFlight(h, { stored });
        // Its batch is answered between the reset's clear and the re-upload
        // reading the state, and the re-upload waits until it has ended.
        const holdBatch = stored ? h.after : h.before;
        let left;
        const settings = async (method, path) => {
          if (path !== 'settings') return holdBatch(method, path);
          left = { cleared: state() };
          answer();
          left.error = await run;
          left.state = state();
          left.batches = count(h, 'POST ingest');
        };
        if (stored) h.after = settings; else h.before = settings;
        const { exit, printed } = await reset(t, args);
        assert.equal(exit, null);
        assert.deepEqual([...h.table].sort(), HISTORY.map(model => `vbu_old ${model}`).sort(), 'the server has the whole history again');
        assert.equal(left.state, left.cleared, 'the old state is not written back');
        assert.equal(left.batches, 1, 'no second batch');
        assert.equal(left.error?.code, 'CONFIG_CHANGED');
        assert.match(printed, /部分完成（已上传 100 buckets）: 同步期间上传进度被清空（运行了 reset），已停止上传，历史会重新上传/);
        assert.equal(printed.split('\n').length, 1);
        assert.deepEqual(Object.keys(loadState().buckets).sort(), HISTORY.map(model => bucketKey({ ...bucket(model), hostname: 'h' })).sort());
        h.uploaded.length = 0;
        await daemonSync();
        assert.deepEqual(h.uploaded, []);
      });
    }
  }
}

test('a sync still reading its logs while a whole reset runs neither uploads nor saves', async t => {
  const h = await standIn(t);
  clearState();
  write({ apiKey: 'vbu_old', apiUrl: h.apiUrl, hostname: 'h' });
  await daemonSync();
  const parse = parsers['config-write-test'];
  const reading = deferred();
  const finish = deferred();
  parsers['config-write-test'] = async () => {
    parsers['config-write-test'] = parse;
    reading.resolve();
    await finish.promise;
    return { buckets: ['model', 'late'].map(bucket), sessions: [] };
  };
  const run = daemonSync().then(() => null, err => err);
  await reading.promise;
  const { exit } = await reset(t, []);
  assert.equal(exit, null);
  // state.json is there again, saved by the re-upload.
  const saved = state();
  h.requests.length = 0;
  finish.resolve();
  const error = await run;
  assert.deepEqual(h.requests, []);
  assert.equal(state(), saved);
  assert.equal(error?.code, 'CONFIG_CHANGED');
  const { result, failure } = readSyncHistory().entries.find(entry => entry.result !== 'success');
  assert.deepEqual({ result, failure }, { result: 'failed', failure: { code: 'config_changed' } });
});

test('reset re-uploads although an older CLI writes its old state back', async t => {
  const h = await standIn(t);
  clearState();
  write({ apiKey: 'vbu_old', apiUrl: h.apiUrl, hostname: 'h' });
  h.models = HISTORY;
  await daemonSync();
  const old = state();
  h.before = (method, path) => { if (path === 'settings') writeFileSync(getStatePath(), old); };
  const { exit } = await reset(t, ['--local']);
  assert.equal(exit, null);
  assert.equal(h.table.size, HISTORY.length, 'the server has the whole history again');
});

test('a sync stops when its account is replaced, and leaves the new one its state', async t => {
  const h = await standIn(t);
  const linked = { apiKey: 'vbu_old', apiUrl: h.apiUrl, hostname: 'h' };
  const other = { ...linked, apiKey: 'vbu_new' };
  for (const [name, meanwhile] of [
    ['linked to another account that synced already', other],
    ['another server', { ...linked, apiUrl: 'http://127.0.0.1:1' }],
    ['a reset by a desktop app', { hostname: 'h' }],
    ['config.json deleted', null],
  ]) {
    clearState();
    write(linked);
    const { run, answer } = await syncInFlight(h);
    if (meanwhile) write(meanwhile); else rmSync(FILE);
    if (meanwhile === other) await daemonSync();
    const saved = state();
    h.requests.length = 0;
    const printed = t.mock.method(console, 'error', () => {});
    answer();
    const error = await run;
    assert.deepEqual(h.requests, [], name);
    assert.equal(state(), saved, name);
    assert.equal(error?.code, 'CONFIG_CHANGED', name);
    assert.deepEqual(printed.mock.calls.map(call => call.arguments[0].replace(/\x1b\[\d+m/g, '')),
      ['✗ 部分完成（已上传 100 buckets）: 同步期间配置被重置或换了账号，已停止上传，剩下的由下一次同步上传'], name);
    printed.mock.restore();
    const entry = readSyncHistory().entries.find(({ failure }) => failure);
    assert.deepEqual([entry.result, entry.failure], ['partial', { code: 'config_changed' }], name);
  }
});

test('two syncs saving in turn, a setting saved or a config caught mid-write stop neither', async t => {
  const h = await standIn(t);
  const linked = { apiKey: 'vbu_old', apiUrl: h.apiUrl, hostname: 'h' };
  const settled = { ...linked, lastUploadProject: true, lastUploadProjectApiUrl: h.apiUrl };
  for (const [name, first, before, meanwhile] of [
    ['the first sync ever, no state.json when it starts', true, () => {}, () => {}],
    ['after an earlier reset', false, () => reset(t, []), () => {}],
    ['a setting saved', false, () => {}, () => write({ ...settled, codexExtraHome: '/new' })],
    ['config.json caught mid-write', false, () => {}, () => writeFileSync(FILE, '{ "apiKey": "vbu_o')],
  ]) {
    clearState();
    write(settled);
    await before();
    const { run, answer } = await syncInFlight(h, { first });
    // The other collector loads, uploads and saves everything in between.
    assert.equal(await daemonSync(), first ? 102 : 101, name);
    meanwhile();
    answer();
    assert.equal(await run, null, name);
    // Both sent both batches, as before.
    assert.equal(count(h, 'POST ingest'), 4, name);
    write(settled);
    h.uploaded.length = 0;
    await daemonSync();
    assert.deepEqual(h.uploaded, [], name);
  }
});
