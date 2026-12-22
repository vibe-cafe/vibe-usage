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

const dir = mkdtempSync(join(tmpdir(), 'vibe-usage-config-write-'));
process.env.VIBE_USAGE_STATE_DIR = dir;
process.env.VIBE_USAGE_CONFIG_DIR = dir;
process.env.VIBE_USAGE_CACHE_DIR = join(dir, 'cache');
process.env.VIBE_USAGE_DEV = '0';
delete process.env.VIBE_USAGE_API_URL;
test.after(() => rmSync(dir, { recursive: true, force: true }));

const { patchConfig } = await import('../src/config.js');
const { loadState } = await import('../src/state.js');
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

test('a reset, a re-link or a setting saved while a sync runs stays as it was saved', async t => {
  let duringSync = () => {};
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const settings = req.url.startsWith('/api/usage/settings');
      if (settings) duringSync();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(settings ? { uploadProject: true } : {}));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const apiUrl = `http://127.0.0.1:${server.address().port}`;
  const saved = { ...parsers };
  t.after(() => Object.assign(parsers, saved));
  for (const source of Object.keys(parsers)) delete parsers[source];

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
    duringSync = () => {
      ran += 1;
      if (meanwhile) write(meanwhile); else rmSync(FILE);
    };
    await runSync({ throws: true, quiet: true, surface: 'daemon' });
    assert.equal(ran, 1, name);
    assert.deepEqual(read(), expected, name);
  }
});

test('reset keeps a key replaced while it was deleting', async () => {
  write({ apiKey: 'vbu_old', hostname: 'h', magpieStartAt: 'none' });
  const replaced = { apiKey: 'vbu_new', hostname: 'h', magpieStartAt: '2026-12-22T09:00:00.000Z' };
  await runReset([], {
    prompt: async () => 'y',
    deleteAllData: async () => { write(replaced); return { deleted: 0, sessions: 0 }; },
    runSync: async () => {},
  });
  assert.deepEqual(read(), replaced);
  assert.deepEqual(loadState().buckets, {});
});
