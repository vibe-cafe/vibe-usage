import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const testDir = dirname(fileURLToPath(import.meta.url));
const bin = join(testDir, '..', 'bin', 'vibe-usage.js');

const scratch = mkdtempSync(join(tmpdir(), 'vibe-usage-sources-unit-'));
process.env.VIBE_USAGE_STATE_DIR = join(scratch, 'state');
process.env.VIBE_USAGE_CONFIG_DIR = join(scratch, 'config');
process.env.VIBE_USAGE_DEV = '0';

const { TOOLS } = await import('../src/tools.js');
const { parsers: PARSERS } = await import('../src/parsers/index.js');
const {
  MERGED_SOURCES,
  SOURCE_DISCOVERY_SCHEMA_VERSION,
  discoverUsageSources,
  runSource,
  toolDetected,
} = await import('../src/sources.js');

test.after(() => rmSync(scratch, { recursive: true, force: true }));

function isolatedEnv(root) {
  return {
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: root,
    USERPROFILE: root,
    APPDATA: join(root, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(root, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(root, '.config'),
    XDG_DATA_HOME: join(root, '.local', 'share'),
    XDG_CACHE_HOME: join(root, '.cache'),
    TMPDIR: root,
    VIBE_USAGE_CONFIG_DIR: join(root, 'vu-config'),
    VIBE_USAGE_STATE_DIR: join(root, 'vu-state'),
    VIBE_USAGE_DEV: '0',
  };
}

function runCLI(args, env) {
  return spawnSync(process.execPath, [bin, ...args], {
    env,
    cwd: env.HOME,
    encoding: 'utf8',
    timeout: 15_000,
  });
}

test('discoverUsageSources matches TOOLS registry and parser merged-source contract', () => {
  const result = discoverUsageSources({ config: {} });
  assert.equal(result.schemaVersion, SOURCE_DISCOVERY_SCHEMA_VERSION);
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.sources.length, TOOLS.length);
  assert.deepEqual(result.sources.map(s => s.id), TOOLS.map(t => t.id));
  assert.deepEqual(result.sources.map(s => s.name), TOOLS.map(t => t.name));

  for (const source of result.sources) {
    assert.deepEqual(Object.keys(source).sort(), ['detected', 'id', 'mergedInto', 'name']);
    assert.equal(typeof source.id, 'string');
    assert.ok(source.id.length > 0);
    assert.equal(typeof source.name, 'string');
    assert.ok(source.name.length > 0);
    assert.equal(typeof source.detected, 'boolean');

    if (Object.hasOwn(MERGED_SOURCES, source.id)) {
      assert.deepEqual(source.mergedInto, [...MERGED_SOURCES[source.id]]);
      assert.equal(Object.hasOwn(PARSERS, source.id), false);
      for (const target of source.mergedInto) {
        assert.equal(Object.hasOwn(PARSERS, target), true);
      }
    } else {
      assert.equal(source.mergedInto, null);
      assert.equal(Object.hasOwn(PARSERS, source.id), true);
    }
  }
});

test('toolDetected swallows detector errors instead of crashing discovery', () => {
  const broken = {
    id: 'broken',
    name: 'Broken',
    dataDir: '/nonexistent',
    detectDataDirs: () => {
      throw new Error('bad relative env override');
    },
  };
  assert.equal(toolDetected(broken), false);
});

test('CLI source discover --json detects default and configured extra roots offline', t => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-sources-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = isolatedEnv(root);

  const emptyRun = runCLI(['source', 'discover', '--json'], env);
  assert.equal(emptyRun.status, 0, emptyRun.stderr);
  assert.equal(emptyRun.stderr, '');
  const emptyPayload = JSON.parse(emptyRun.stdout);
  assert.equal(emptyPayload.schemaVersion, 1);
  assert.equal(emptyPayload.sources.length, TOOLS.length);
  for (const item of emptyPayload.sources) {
    assert.equal(item.detected, false, `expected ${item.id} to be false in empty home`);
  }

  // Create default data directories for kilo and mcode, plus configured extra roots for codex and grok.
  mkdirSync(join(root, '.local', 'share', 'kilo'), { recursive: true });
  writeFileSync(join(root, '.local', 'share', 'kilo', 'kilo.db'), '');
  mkdirSync(join(root, '.minimax', 'v2', 'sqlite'), { recursive: true });
  writeFileSync(join(root, '.minimax', 'v2', 'sqlite', 'runtime-state.sqlite'), '');

  const extraCodex = join(root, 'isolated-codex');
  mkdirSync(join(extraCodex, 'sessions'), { recursive: true });
  const extraGrok = join(root, 'isolated-grok');
  mkdirSync(join(extraGrok, 'sessions'), { recursive: true });
  mkdirSync(env.VIBE_USAGE_CONFIG_DIR, { recursive: true });
  writeFileSync(join(env.VIBE_USAGE_CONFIG_DIR, 'config.json'), JSON.stringify({
    codexExtraHome: extraCodex,
    extraRoots: {
      grok: [extraGrok],
    },
  }));

  const populatedRun = runCLI(['source', 'discover', '--json'], env);
  assert.equal(populatedRun.status, 0, populatedRun.stderr);
  const populated = JSON.parse(populatedRun.stdout);
  const byId = new Map(populated.sources.map(item => [item.id, item]));
  assert.equal(byId.get('kilo')?.detected, true);
  assert.equal(byId.get('mcode')?.detected, true);
  assert.equal(byId.get('codex')?.detected, true);
  assert.equal(byId.get('grok')?.detected, true);
  assert.equal(byId.get('claude-code')?.detected, false);
});

test('runSource and CLI reject unknown subcommands and options', async t => {
  await assert.rejects(() => runSource([]), /Unknown source subcommand: \(none\)/);
  await assert.rejects(() => runSource(['list']), /Unknown source subcommand: list/);
  await assert.rejects(() => runSource(['discover', '--bogus']), /Unknown source discover option: --bogus/);

  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-sources-err-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const badSub = runCLI(['source', 'unknown'], isolatedEnv(root));
  assert.equal(badSub.status, 1);
  assert.match(badSub.stderr, /Unknown source subcommand: unknown/);

  const badOpt = runCLI(['source', 'discover', '--unknown'], isolatedEnv(root));
  assert.equal(badOpt.status, 1);
  assert.match(badOpt.stderr, /Unknown source discover option: --unknown/);
});
