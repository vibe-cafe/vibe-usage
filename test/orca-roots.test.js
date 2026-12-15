import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  discoverOrcaStores,
  orcaAntigravityConversationDirs,
  orcaConfigDir,
  orcaDevinDbPaths,
} from '../src/orca-roots.js';

function makeHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'vibe-orca-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function touch(dir, name) {
  const path = join(dir, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '');
}

test('orcaConfigDir follows the platform userData convention', () => {
  assert.equal(
    orcaConfigDir('/home/u', {}, 'linux'),
    '/home/u/.config/orca',
  );
  assert.equal(
    orcaConfigDir('/home/u', { XDG_CONFIG_HOME: '/home/u/xdg' }, 'linux'),
    '/home/u/xdg/orca',
  );
  assert.equal(
    orcaConfigDir('/Users/u', {}, 'darwin'),
    '/Users/u/Library/Application Support/orca',
  );
  assert.equal(
    orcaConfigDir('C:\\Users\\u', {}, 'win32'),
    'C:\\Users\\u\\AppData\\Roaming\\orca',
  );
  assert.equal(
    orcaConfigDir('C:\\Users\\u', { APPDATA: 'D:\\AppData' }, 'win32'),
    'D:\\AppData\\orca',
  );
  assert.equal(
    orcaConfigDir('/home/u', { ORCA_CONFIG_DIR: '/tmp/orca' }, 'linux'),
    '/tmp/orca',
  );
});

test('orcaAntigravityConversationDirs reads only isolated stores with cascade DBs', t => {
  const home = makeHome(t);
  const base = join(orcaConfigDir(home, {}, process.platform), 'agy-sessions');
  touch(join(base, 'session-a', 'conversations'), 'cascade.db');
  touch(join(base, 'session-b', 'conversations'), 'other.db');
  mkdirSync(join(base, 'session-empty', 'conversations'), { recursive: true });
  writeFileSync(join(base, 'not-a-session.txt'), '');

  assert.deepEqual(orcaAntigravityConversationDirs(home, {}, process.platform), [
    join(base, 'session-a', 'conversations'),
    join(base, 'session-b', 'conversations'),
  ]);
});

test('orcaAntigravityConversationDirs yields to the fixture override', t => {
  const home = makeHome(t);
  const base = join(orcaConfigDir(home, {}, process.platform), 'agy-sessions');
  touch(join(base, 'session-a', 'conversations'), 'cascade.db');
  assert.deepEqual(
    orcaAntigravityConversationDirs(home, { VIBE_USAGE_ANTIGRAVITY_DIRS: '/tmp/fixture' }, process.platform),
    [],
  );
});

test('orcaDevinDbPaths finds managed accounts and CHISEL_SESSION_DB pointers', t => {
  const home = makeHome(t);
  const managed = join(orcaConfigDir(home, {}, process.platform), 'managed-data-accounts', 'devin');
  const first = join(managed, 'account-1', 'data', 'devin', 'cli');
  touch(first, 'sessions.db');
  const second = join(managed, 'account-2', 'devin', 'cli');
  touch(second, 'sessions.db');
  const explicit = join(home, 'pointer.db');
  touch(home, 'pointer.db');

  const separator = process.platform === 'win32' ? ';' : ':';
  assert.deepEqual(orcaDevinDbPaths(home, {
    CHISEL_SESSION_DB: `${explicit}${separator}/missing.db`,
  }, process.platform), [
    explicit,
    join(first, 'sessions.db'),
    join(second, 'sessions.db'),
  ].sort());
});

test('orcaDevinDbPaths yields to the fixture override', t => {
  const home = makeHome(t);
  const managed = join(orcaConfigDir(home, {}, process.platform), 'managed-data-accounts', 'devin');
  touch(join(managed, 'account-1', 'data', 'devin', 'cli'), 'sessions.db');
  // A synthetic VIBE_USAGE_DEVIN_DB must never also read the developer
  // machine's real Orca accounts (the Antigravity fixture rule, for Devin).
  assert.deepEqual(orcaDevinDbPaths(home, {
    VIBE_USAGE_DEVIN_DB: '/tmp/fixture.db',
    CHISEL_SESSION_DB: '/tmp/pointer.db',
  }, process.platform), []);
});

test('discoverOrcaStores groups every store by source id', t => {
  const home = makeHome(t);
  const orca = orcaConfigDir(home, {}, process.platform);
  touch(join(orca, 'agy-sessions', 'one', 'conversations'), 'c.db');
  touch(join(orca, 'managed-data-accounts', 'devin', 'one', 'data', 'devin', 'cli'), 'sessions.db');

  const found = discoverOrcaStores(home, {}, process.platform);
  assert.equal(found.antigravity.length, 1);
  assert.equal(found.devin.length, 1);
  assert.equal(found.codex, undefined);
});
