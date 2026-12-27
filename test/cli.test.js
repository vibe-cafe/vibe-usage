import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';

const execFileAsync = promisify(execFile);

const testDir = dirname(fileURLToPath(import.meta.url));
const bin = join(testDir, '..', 'bin', 'vibe-usage.js');

function run(...args) {
  return spawnSync(process.execPath, [bin, ...args], { encoding: 'utf-8' });
}

function runWithEnv(args, env) {
  return spawnSync(process.execPath, [bin, ...args], {
    encoding: 'utf-8',
    // `status` asks the configured server for the account: never by this machine's own system proxy (#261).
    env: { ...process.env, VIBE_USAGE_SYSTEM_PROXY: '0', ...env },
  });
}

test('unknown top-level command fails instead of falling through to init or sync', () => {
  const result = run('definitely-not-a-command');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unknown command: definitely-not-a-command/);
});

test('--version and -v print the installed package version without side effects', () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-cli-version-'));
  const configPath = join(root, 'config.json');
  const expected = JSON.parse(
    readFileSync(join(testDir, '..', 'package.json'), 'utf8'),
  ).version;

  try {
    for (const flag of ['--version', '-v']) {
      const result = runWithEnv([flag], { VIBE_USAGE_CONFIG_DIR: root });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, '');
      assert.equal(result.stdout, `${expected}\n`);
      assert.equal(existsSync(configPath), false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('quota discover prints a versioned JSON-only contract', () => {
  const result = run('quota', 'discover', '--json');
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.schemaVersion, 1);
  assert.deepEqual(payload.products.map(product => product.id), [
    'kimi-code', 'zcode', 'grok', 'opencode-go', 'cursor', 'antigravity',
  ]);
});

test('quota fetch rejects unsupported products as a contract error', () => {
  const result = run('quota', 'fetch', '--product', 'unknown-product', '--json');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Unsupported quota product: unknown-product/);
});

test('unknown daemon subcommand fails instead of starting the foreground loop', () => {
  const result = run('daemon', 'stauts');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /daemon.*stauts/);
});

test('legacy --daemon alias uses the same safe subcommand validation', () => {
  const result = run('--daemon', 'stauts');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /daemon.*stauts/);
});

test('legacy --key and canonical --manual-key remain accepted global options', () => {
  for (const flag of ['--key', '--manual-key']) {
    const result = run(flag, 'vbu_compat_test', '--help');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /vibe-usage - Vibe Usage Tracker/);
  }
});

test('--extra-codex-home validates a directory without persisting it', () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-cli-extra-codex-'));
  const configDir = join(root, 'config');
  const extraHome = join(root, 'nested', '..', 'extra-codex');
  mkdirSync(join(resolve(extraHome), 'sessions'), { recursive: true });
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ hostname: 'existing-host' }));
  try {
    const result = runWithEnv(
      ['--extra-codex-home', extraHome, '--help'],
      { VIBE_USAGE_CONFIG_DIR: configDir }
    );
    assert.equal(result.status, 0, result.stderr);
    const config = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8'));
    assert.deepEqual(config, { hostname: 'existing-host' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('--extra-codex-home rejects an invalid directory without replacing config', () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-cli-invalid-codex-'));
  const configDir = join(root, 'config');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ codexExtraHome: '/previous/home' }));
  try {
    const result = runWithEnv(
      ['--extra-codex-home', join(root, 'missing'), '--help'],
      { VIBE_USAGE_CONFIG_DIR: configDir }
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /额外 Codex Home/);
    const config = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8'));
    assert.equal(config.codexExtraHome, '/previous/home');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('config set accepts codexExtraHome and can clear it', () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-cli-config-codex-'));
  const env = { VIBE_USAGE_CONFIG_DIR: root };
  const extraHome = join(root, 'nested', '..', 'extra-codex');
  mkdirSync(join(resolve(extraHome), 'archived_sessions'), { recursive: true });
  try {
    const set = runWithEnv(['config', 'set', 'codexExtraHome', extraHome], env);
    assert.equal(set.status, 0, set.stderr);
    let config = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8'));
    assert.equal(config.codexExtraHome, resolve(extraHome));
    const clear = runWithEnv(['config', 'set', 'codexExtraHome', ''], env);
    assert.equal(clear.status, 0, clear.stderr);
    config = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8'));
    assert.equal(config.codexExtraHome, '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('config set rejects an invalid non-empty codexExtraHome', () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-cli-config-invalid-codex-'));
  try {
    const result = runWithEnv(
      ['config', 'set', 'codexExtraHome', join(root, 'missing')],
      { VIBE_USAGE_CONFIG_DIR: root }
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /额外 Codex Home/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('daemon service commands require manual persistence instead of ignoring a temporary home', () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-cli-daemon-codex-'));
  const extraHome = join(root, 'extra-codex');
  mkdirSync(join(extraHome, 'sessions'), { recursive: true });
  try {
    const result = runWithEnv(
      ['daemon', 'status', '--extra-codex-home', extraHome],
      { VIBE_USAGE_CONFIG_DIR: join(root, 'config') }
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /config set codexExtraHome/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('help --all documents the extra Codex home option', () => {
  const result = run('help', '--all');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--extra-codex-home <path>/);
  assert.match(result.stdout, /--no-daemon/);
  assert.match(result.stdout, /config add-root <tool> <path>.*Kiki/);
});

test('default help advertises the bare command and hides the command matrix', () => {
  const result = run('--help');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /npx @vibe-cafe\/vibe-usage\n/);
  assert.match(result.stdout, /help --all/);
  assert.doesNotMatch(result.stdout, /daemon restart/);
  assert.doesNotMatch(result.stdout, /--extra-codex-home/);
});

test('--no-daemon is accepted as a global flag', () => {
  const result = run('--no-daemon', '--help');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /vibe-usage - Vibe Usage Tracker/);
});

test('legacy --key prints a rename hint only when a human is watching', () => {
  // spawnSync pipes stdout, exactly how the desktop apps run the CLI: no hint.
  const piped = run('--key', 'vbu_compat_test', '--help');
  assert.equal(piped.status, 0, piped.stderr);
  assert.doesNotMatch(piped.stdout, /提示:/);

  const forced = runWithEnv(['--key', 'vbu_compat_test', '--help'], { VIBE_USAGE_FORCE_HINTS: '1' });
  assert.equal(forced.status, 0, forced.stderr);
  assert.match(forced.stdout, /提示: --key 已改名 --manual-key/);
});

test('unconfigured sync points at the bare command, not init', () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-cli-unconfigured-'));
  try {
    const result = runWithEnv(['sync'], { VIBE_USAGE_CONFIG_DIR: root });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /请先运行 `npx @vibe-cafe\/vibe-usage`。/);
    assert.doesNotMatch(result.stderr, /vibe-usage init/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('status displays the persisted extra Codex home and detects Codex there', () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-cli-status-codex-'));
  const configDir = join(root, 'config');
  const primary = join(root, 'missing-primary');
  const extra = join(root, 'extra');
  mkdirSync(join(extra, 'sessions'), { recursive: true });
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({
    apiKey: 'vbu_test',
    // A closed loopback port: `status` asks the server for the account, never the production one.
    apiUrl: 'http://127.0.0.1:1',
    codexExtraHome: extra,
  }));
  try {
    const result = runWithEnv(['status'], {
      HOME: root,
      CODEX_HOME: primary,
      VIBE_USAGE_CONFIG_DIR: configDir,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`Extra Codex Home: ${extra.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(result.stdout, /Detected tools:[\s\S]*Codex CLI/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('status separates "detected but never uploaded" from a syncing tool', () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-cli-status-uploaded-'));
  const configDir = join(root, 'config');
  const stateDir = join(root, 'state');
  const home = join(root, 'home');
  mkdirSync(join(home, '.kimi-code', 'sessions'), { recursive: true });
  mkdirSync(join(home, '.cola', 'sessions'), { recursive: true });
  mkdirSync(configDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ apiKey: 'vbu_test', apiUrl: 'http://127.0.0.1:1' }));
  // One uploaded kimi-code bucket, nothing for the other detected tools.
  writeFileSync(join(stateDir, 'state.json'), JSON.stringify({
    buckets: { 'kimi-code|k3|proj|device|2026-09-17T00:00:00.000Z': 'hash' },
    sessions: { 'kimi-code|abc': 'hash' },
  }));
  try {
    const result = runWithEnv(['status'], {
      HOME: home,
      // os.homedir() ignores HOME on Windows and reads USERPROFILE instead;
      // without this the child keeps resolving the real runner home and
      // never sees the .kimi-code/.cola dirs written under `home` above.
      USERPROFILE: home,
      XDG_DATA_HOME: join(home, 'data'),
      APPDATA: join(home, 'appdata'),
      VIBE_USAGE_KIKI_DIR: join(home, '.kiki'),
      VIBE_USAGE_CONFIG_DIR: configDir,
      VIBE_USAGE_STATE_DIR: stateDir,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Kimi Code {2}· {2}已上传 1 buckets \/ 1 sessions/);
    assert.match(result.stdout, /Cola {2}· {2}尚未上传过数据/);
    assert.match(result.stdout, /本机检测到数据，但本地没有这条工具的上传记录/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Issue #144: once Cursor encrypts its token, sync skips Cursor and the
// recorded newest event goes stale. `status` used to blame the signed-in
// account for that; with an encrypted token it now says what #145 says.
// Synthetic token database only, at the default path under a temporary home.
test('status explains a stale Cursor by its encrypted token instead of the account', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-cli-status-cursor-'));
  const home = join(root, 'home');
  const configDir = join(root, 'config');
  const stateDir = join(root, 'state');
  const env = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'appdata'),
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_DATA_HOME: join(home, 'data'),
    VIBE_USAGE_KIKI_DIR: join(home, '.kiki'),
    VIBE_USAGE_CONFIG_DIR: configDir,
    VIBE_USAGE_STATE_DIR: stateDir,
  };
  const cursorDir = process.platform === 'darwin'
    ? join(home, 'Library', 'Application Support', 'Cursor')
    : join(process.platform === 'win32' ? env.APPDATA : env.XDG_CONFIG_HOME, 'Cursor');
  const dbPath = join(cursorDir, 'User', 'globalStorage', 'state.vscdb');
  // The parser follows this override first; pin it so it reads the fixture.
  env.CURSOR_STATE_DB_PATH = dbPath;
  mkdirSync(dirname(dbPath), { recursive: true });
  mkdirSync(configDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ apiKey: 'vbu_test', apiUrl: 'http://127.0.0.1:1' }));
  writeFileSync(join(stateDir, 'state.json'), JSON.stringify({
    buckets: { 'cursor|auto|unknown|cursor|2026-11-01T00:00:00.000Z': 'hash' },
    sessions: {},
    parserMeta: { cursor: { account: 'github|user…A1B2', latestEventAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString() } },
  }));
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    // Node 20: same sqlite3 CLI fallback as the parser.
  }
  const writeToken = (token) => {
    const sql = `CREATE TABLE IF NOT EXISTS ItemTable (key TEXT PRIMARY KEY, value TEXT);
      INSERT OR REPLACE INTO ItemTable VALUES ('cursorAuth/accessToken', '${token}');`;
    if (DatabaseSync) {
      const db = new DatabaseSync(dbPath);
      try { db.exec(sql); } finally { db.close(); }
    } else {
      spawnSync('sqlite3', [dbPath, sql]);
    }
  };
  const cipher = Buffer.from('synthetic-not-a-real-ciphertext').toString('base64');
  try {
    writeToken(`cursor-safe-storage:v1:${cipher}`);
    const encrypted = runWithEnv(['status'], env);
    assert.equal(encrypted.status, 0, encrypted.stderr);
    assert.match(encrypted.stdout, /Cursor {2}· {2}已上传 1 buckets/);
    assert.match(encrypted.stdout, /新版 Cursor 已加密保存登录凭证，Cursor 用量暂停同步/);
    assert.match(encrypted.stdout, /运行 vibe-usage login cursor（或在 App 设置里登录 Cursor）即可恢复/);
    assert.doesNotMatch(encrypted.stdout, /请确认 Cursor 登录的是这个账号/);
    assert.ok(!`${encrypted.stdout}${encrypted.stderr}`.includes(cipher));
    assert.doesNotMatch(`${encrypted.stdout}${encrypted.stderr}`, /cursor-safe-storage/);

    // A readable token keeps the old advice: then the account is the suspect.
    writeToken(`header.${Buffer.from('{"sub":"auth0|status-user"}').toString('base64url')}.sig`);
    const readable = runWithEnv(['status'], env);
    assert.equal(readable.status, 0, readable.stderr);
    assert.match(readable.stdout, /已超过 48 小时没有新的 Cursor 事件；如最近用过 Cursor，请确认 Cursor 登录的是这个账号/);
    assert.doesNotMatch(readable.stdout, /已加密/);

    // #218: the newest sync that ran Cursor paused it for the proxy (a PAC
    // system proxy in the terminal): the proxy is the reason, not the account.
    const entry = (startedAt, cursor) => ({ id: startedAt.slice(-6, -1), startedAt, endedAt: startedAt, surface: 'daemon',
      cliVersion: '0.15.17', runtime: { name: 'node', version: '22.19.0' }, result: 'success', durationMs: 1,
      uploaded: { buckets: 0, sessions: 0 }, failure: null, parsed: true, pending: [], tools: { cursor } });
    const writeHistory = (...entries) => writeFileSync(join(stateDir, 'sync-history.json'),
      JSON.stringify({ schemaVersion: 1, entries }));
    writeHistory(entry('2026-12-14T08:00:00.000Z', { buckets: 1, sessions: 0, skipped: true }),
      entry('2026-12-14T09:00:00.000Z', { buckets: 0, sessions: 0, skipped: true, warnings: { proxy_unsupported: 1 } }));
    const paused = runWithEnv(['status'], env);
    assert.equal(paused.status, 0, paused.stderr);
    assert.match(paused.stdout, /Cursor 最近一次同步因代理设置暂停（原因见同步时的提示），所以没有新事件；可在终端设置 HTTPS_PROXY，或交给桌面 App 同步/);
    assert.doesNotMatch(paused.stdout, /请确认 Cursor 登录的是这个账号/);
    // Once a later sync reads Cursor again, the account is the suspect again.
    writeHistory(entry('2026-12-14T09:00:00.000Z', { buckets: 0, sessions: 0, skipped: true, warnings: { proxy_unsupported: 1 } }),
      entry('2026-12-14T10:00:00.000Z', { buckets: 1, sessions: 0, skipped: true }));
    assert.match(runWithEnv(['status'], env).stdout, /请确认 Cursor 登录的是这个账号/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('config add-root, roots, and remove-root manage tool-specific roots without touching legacy config', () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-cli-roots-'));
  const configDir = join(root, 'config');
  const grokHome = join(root, 'grok-home');
  mkdirSync(join(grokHome, 'sessions'), { recursive: true });
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ codexExtraHome: '/legacy/codex' }));
  const env = { VIBE_USAGE_CONFIG_DIR: configDir };
  try {
    const add = runWithEnv(['config', 'add-root', 'grok', grokHome], env);
    assert.equal(add.status, 0, add.stderr);
    const duplicate = runWithEnv(['config', 'add-root', 'grok', grokHome], env);
    assert.equal(duplicate.status, 0, duplicate.stderr);
    const listed = runWithEnv(['config', 'roots'], env);
    assert.equal(listed.status, 0, listed.stderr);
    assert.deepEqual(JSON.parse(listed.stdout), { grok: [grokHome] });
    let config = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8'));
    assert.equal(config.codexExtraHome, '/legacy/codex');

    const remove = runWithEnv(['config', 'remove-root', 'grok', grokHome], env);
    assert.equal(remove.status, 0, remove.stderr);
    config = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8'));
    assert.equal(config.extraRoots, undefined);
    assert.equal(config.codexExtraHome, '/legacy/codex');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('config add-root accepts a Pi session store and reports it in status', () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-cli-pi-root-'));
  const configDir = join(root, 'config');
  const piStore = join(root, 'harness-sessions');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(piStore, { recursive: true });
  writeFileSync(join(piStore, 'session-1.jsonl'), `${JSON.stringify({
    type: 'session',
    version: 3,
    id: 'session-1',
    timestamp: '2026-09-01T00:00:00.000Z',
    cwd: '/work/harness',
  })}\n`);
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ apiKey: 'vbu_test', apiUrl: 'http://127.0.0.1:1' }));
  const env = { VIBE_USAGE_CONFIG_DIR: configDir, HOME: root };
  try {
    const add = runWithEnv(['config', 'add-root', 'pi-coding-agent', piStore], env);
    assert.equal(add.status, 0, add.stderr);
    const listed = runWithEnv(['config', 'roots'], env);
    assert.deepEqual(JSON.parse(listed.stdout), { 'pi-coding-agent': [piStore] });

    // An added root also makes the tool detected, not just scanned.
    const status = runWithEnv(['status'], env);
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /Extra pi-coding-agent Root: /);
    assert.match(status.stdout, /Detected tools:[\s\S]*pi/);

    const empty = runWithEnv(['config', 'add-root', 'pi-coding-agent', configDir], env);
    assert.equal(empty.status, 1);
    assert.match(empty.stderr, /需要是直接包含 Pi 会话 \.jsonl 的目录/);

    // A same-extension log that is not a Pi session must be rejected too:
    // accepting it would persist a root the parser then silently ignores.
    const notPi = join(root, 'unrelated-logs');
    mkdirSync(notPi, { recursive: true });
    writeFileSync(join(notPi, 'events.jsonl'), '{"kind":"not-a-pi-session"}\n');
    const wrong = runWithEnv(['config', 'add-root', 'pi-coding-agent', notPi], env);
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, /需要是直接包含 Pi 会话 \.jsonl 的目录/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('config add-root and source discovery accept a Grok 2.x backup with only agent-host', t => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-cli-grok-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const backup = join(root, 'backup');
  mkdirSync(join(backup, 'agent-host', 'sessions'), { recursive: true });
  const env = { HOME: root, USERPROFILE: root, GROK_HOME: join(root, 'empty'),
    VIBE_USAGE_CONFIG_DIR: join(root, 'config'), VIBE_USAGE_GROK_SESSIONS: '' };
  const add = runWithEnv(['config', 'add-root', 'grok', backup], env);
  assert.equal(add.status, 0, add.stderr);
  const found = runWithEnv(['source', 'discover', '--json'], env);
  assert.equal(found.status, 0, found.stderr);
  assert.equal(JSON.parse(found.stdout).sources.find(s => s.id === 'grok').detected, true);
});

test('status explains Cursor billing only for local Grok 2.x sessions on the current target', t => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-cli-grok-cursor-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const backup = join(root, 'backup');
  const agents = join(backup, 'agent-host', 'sessions');
  const env = {
    HOME: root, USERPROFILE: root, GROK_HOME: join(root, 'grok'), VIBE_USAGE_GROK_SESSIONS: '',
    VIBE_USAGE_CONFIG_DIR: root, VIBE_USAGE_STATE_DIR: root, VIBE_USAGE_DEV: '0',
    CURSOR_STATE_DB_PATH: join(root, 'absent.vscdb'),
  };
  const status = () => {
    const result = runWithEnv(['status'], env);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const config = { apiKey: 'vbu_test', apiUrl: 'http://127.0.0.1:1', extraRoots: { grok: [backup] } };
  writeFileSync(join(root, 'config.json'), JSON.stringify(config));
  const note = /Grok 2\.x 的 Token 由 Cursor 账单计入/;
  const state = join(root, 'state.json');
  const parserMeta = { cursor: { account: 'fixture' } };
  writeFileSync(state, JSON.stringify({ parserMeta }));
  mkdirSync(join(env.GROK_HOME, 'sessions'), { recursive: true });
  assert.doesNotMatch(status(), note);
  mkdirSync(agents, { recursive: true });
  assert.doesNotMatch(status(), note);
  mkdirSync(join(agents, 'new'));
  writeFileSync(join(agents, 'new', 'usage.json'), JSON.stringify({ turns: [{ inputTokens: 5 }] }));
  const pending = status();
  assert.match(pending, /Grok  .*尚未上传过数据\n +本机检测到数据/);
  assert.match(pending, note);
  const signIn = sub => {
    const key = `header.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.sig`;
    writeFileSync(join(env.GROK_HOME, 'auth.json'), JSON.stringify({ 'cursor::session': { key } }));
  };
  signIn('auth0|private-grok');
  const local = status();
  assert.doesNotMatch(local, note);
  assert.doesNotMatch(local, /private-grok|header\./);
  signIn('auth0|fixture');
  const sessions = { 'grok|fixture': 'hash' };
  writeFileSync(state, JSON.stringify({ parserMeta, sessions }));
  const covered = status();
  assert.match(covered, /Grok  .*已上传 0 buckets \/ 1 sessions\n +Grok 2\.x 的 Token 由 Cursor 账单计入/);
  parserMeta.grok = { cursorThroughMs: Date.now() };
  writeFileSync(state, JSON.stringify({ parserMeta, sessions }));
  assert.equal(status(), covered);
  const route = join(env.GROK_HOME, 'xai-subscription-route.json');
  writeFileSync(route, '');
  assert.doesNotMatch(status(), note);
  rmSync(route);
  assert.match(status(), note);
  const identity = { apiUrl: config.apiUrl, keyFingerprint: 'another-target' };
  writeFileSync(state, JSON.stringify({ parserMeta, identity }));
  assert.doesNotMatch(status(), note);
  writeFileSync(join(root, 'cursor-login.json'), JSON.stringify({ rejectedAt: new Date().toISOString() }));
  assert.match(status(), note);
});

test('config add-root rejects unsupported tools and invalid layouts', () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-cli-invalid-root-'));
  try {
    const unsupported = runWithEnv(
      ['config', 'add-root', 'cursor', root],
      { VIBE_USAGE_CONFIG_DIR: join(root, 'config') },
    );
    assert.equal(unsupported.status, 1);
    assert.match(unsupported.stderr, /不支持的工具/);

    const invalid = runWithEnv(
      ['config', 'add-root', 'grok', root],
      { VIBE_USAGE_CONFIG_DIR: join(root, 'config') },
    );
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /需要包含 sessions\/ 或 agent-host\/sessions\//);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude Code and OpenCode added roots route from saved config into their parsers', () => {
  const root = mkdtempSync(join(tmpdir(), 'cli-claude-opencode-'));
  const configDir = join(root, 'config'), claude = join(root, 'claude'), opencode = join(root, 'opencode');
  mkdirSync(join(claude, 'projects', 'project'), { recursive: true });
  writeFileSync(join(claude, 'projects', 'project', 'session.jsonl'), JSON.stringify({ type: 'assistant',
    timestamp: '2026-09-12T00:00:00Z', cwd: '/work/project', uuid: 'one',
    message: { id: 'call', model: 'test-model', usage: { input_tokens: 10, output_tokens: 2 } } }) + '\n');
  mkdirSync(join(opencode, 'storage', 'message', 'ses_one'), { recursive: true });
  writeFileSync(join(opencode, 'storage', 'message', 'ses_one', 'reply.json'), JSON.stringify({ id: 'reply',
    role: 'assistant', time: { created: 1789171200000 }, modelID: 'test-model', tokens: { input: 10, output: 2 } }));
  const env = { ...process.env, VIBE_USAGE_CONFIG_DIR: configDir, VIBE_USAGE_CACHE_DIR: join(root, 'cache'),
    VIBE_USAGE_CLAUDE_DIRS: join(root, 'no-default-claude'), VIBE_USAGE_OPENCODE_DIRS: join(root, 'no-default-opencode') };
  try {
    for (const [source, path] of [['claude-code', claude], ['opencode', opencode]]) {
      const result = runWithEnv(['config', 'add-root', source, path], env);
      assert.equal(result.status, 0, result.stderr);
    }
    const config = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8'));
    assert.deepEqual(config.extraRoots, { 'claude-code': [claude], opencode: [opencode] });
    const code = `import {loadConfig} from './src/config.js';
      import {extraRootList} from './src/extra-roots.js';
      const config=loadConfig(); const out={};
      for(const source of ['claude-code','opencode']) {
        const {parse}=await import('./src/parsers/'+source+'.js');
        out[source]=(await parse({extraRoots:extraRootList(config.extraRoots?.[source])})).buckets.length;
      } console.log(JSON.stringify(out));`;
    const parsed = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      cwd: join(testDir, '..'), env, encoding: 'utf8' });
    assert.equal(parsed.status, 0, parsed.stderr);
    assert.deepEqual(JSON.parse(parsed.stdout), { 'claude-code': 1, opencode: 1 });
    const status = runWithEnv(['status'], env);
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /Claude Code: installed/);
    assert.match(status.stdout, /OpenCode: installed/);
    for (const source of ['claude', 'zcode']) {
      assert.equal(runWithEnv(['config', 'add-root', source, claude], env).status, 1);
    }
    assert.equal(runWithEnv(['config', 'remove-root', 'claude-code', claude], env).status, 0);
    assert.equal(runWithEnv(['config', 'remove-root', 'opencode', opencode], env).status, 0);
    assert.deepEqual(JSON.parse(runWithEnv(['config', 'roots'], env).stdout), {});
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('config add-root, roots, status, doctor, parser, and remove-root support Kiki homes and reject bare sessions directories', () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-cli-kiki-root-'));
  const home = join(root, 'home');
  const configDir = join(root, 'config');
  const stateDir = join(root, 'state');
  const kikiHome = join(root, 'extra-kiki-home');
  const kikiSessionsDir = join(kikiHome, 'sessions');
  const invalidDir = join(root, 'invalid-kiki');
  mkdirSync(home, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(invalidDir, { recursive: true });
  const writeKikiFixture = (toolHome, session, project) => {
    const sessionDir = join(toolHome, 'sessions', 'wd_fallback_abcd', session);
    const agentDir = join(sessionDir, 'agents', 'main');
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(toolHome, 'session_index.jsonl'), JSON.stringify({ sessionDir, workDir: join(root, project) }) + '\n');
    writeFileSync(join(agentDir, 'wire.jsonl'), JSON.stringify({
      type: 'usage.record',
      time: Date.parse('2026-09-12T00:05:00Z'),
      model: 'axon/gpt-6.1-sol',
      usageScope: 'turn',
      usage: { inputOther: 10, output: 2, inputCacheRead: 0, inputCacheCreation: 0 },
    }) + '\n');
  };
  writeKikiFixture(kikiHome, 'session_home', 'kiki-home-proj');
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ apiKey: 'vbu_test', apiUrl: 'http://127.0.0.1:1' }));
  const env = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'appdata'),
    LOCALAPPDATA: join(home, 'localappdata'),
    XDG_DATA_HOME: join(home, 'data'),
    VIBE_USAGE_CONFIG_DIR: configDir,
    VIBE_USAGE_STATE_DIR: stateDir,
    VIBE_USAGE_KIKI_DIR: join(home, 'absent-default-kiki'),
    VIBE_USAGE_KIMI_CODE_DIR: join(home, 'absent-kimi'),
  };
  try {
    const addSessions = runWithEnv(['config', 'add-root', 'kiki', kikiSessionsDir], env);
    assert.equal(addSessions.status, 1);
    assert.match(addSessions.stderr, /需要包含可读的 sessions\/ 目录/);

    const addHome = runWithEnv(['config', 'add-root', 'kiki', kikiHome], env);
    assert.equal(addHome.status, 0, addHome.stderr);

    const listed = runWithEnv(['config', 'roots'], env);
    assert.equal(listed.status, 0, listed.stderr);
    assert.deepEqual(JSON.parse(listed.stdout), { kiki: [kikiHome] });

    const status = runWithEnv(['status'], env);
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, new RegExp(`Extra kiki Root: ${kikiHome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(status.stdout, /Detected tools:[\s\S]*Kiki/);
    assert.match(status.stdout, /Kiki: installed/);

    const verifyCode = `
      import { loadConfig } from './src/config.js';
      import { extraRootList } from './src/extra-roots.js';
      import { parse } from './src/parsers/kiki.js';
      import { collectDoctorReport } from './src/doctor.js';
      const config = loadConfig();
      const parsed = await parse({ extraRoots: extraRootList(config.extraRoots?.kiki) });
      const report = await collectDoctorReport({
        probe: async () => ({ ok: true, ms: 1 }),
        daemon: () => ({ platform: process.platform, installed: false, mode: null, launchPathExists: null }),
      });
      const kikiTool = report.tools.find(t => t.id === 'kiki');
      console.log(JSON.stringify({
        projects: parsed.buckets.map(b => b.project).sort(),
        settingsExtraRoots: report.settings.extraRoots,
        kikiTool: kikiTool ? { detected: kikiTool.detected, extraRoots: kikiTool.extraRoots } : null,
      }));
    `;
    const verified = spawnSync(process.execPath, ['--input-type=module', '-e', verifyCode], {
      cwd: join(testDir, '..'), env: { ...process.env, ...env }, encoding: 'utf8',
    });
    assert.equal(verified.status, 0, verified.stderr);
    assert.deepEqual(JSON.parse(verified.stdout), {
      projects: ['kiki-home-proj'],
      settingsExtraRoots: 1,
      kikiTool: { detected: true, extraRoots: 1 },
    });

    const invalid = runWithEnv(['config', 'add-root', 'kiki', invalidDir], env);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /需要包含可读的 sessions\/ 目录/);

    const missing = runWithEnv(['config', 'add-root', 'kiki', join(root, 'missing-kiki')], env);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /需要包含可读的 sessions\/ 目录/);

    const removeHome = runWithEnv(['config', 'remove-root', 'kiki', kikiHome], env);
    assert.equal(removeHome.status, 0, removeHome.stderr);
    assert.deepEqual(JSON.parse(runWithEnv(['config', 'roots'], env).stdout), {});
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runSync with extraRoots.kiki uploads, preserves kiki state when an extra root disappears, and avoids duplicate upload on recovery', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-cli-kiki-sync-'));
  const home = join(root, 'home');
  const configDir = join(root, 'config');
  const stateDir = join(root, 'state');
  const cacheDir = join(root, 'cache');
  const defaultKiki = join(root, 'default-kiki');
  const extraKiki = join(root, 'extra-kiki');
  const movedExtraKiki = join(root, 'extra-kiki-moved');
  for (const dir of [home, configDir, stateDir, cacheDir]) mkdirSync(dir, { recursive: true });

  const writeKikiSession = (toolHome, session, project, inputOther) => {
    const sessionDir = join(toolHome, 'sessions', 'wd_fallback_abcd', session);
    const agentDir = join(sessionDir, 'agents', 'main');
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(toolHome, 'session_index.jsonl'), JSON.stringify({ sessionDir, workDir: join(root, project) }) + '\n');
    const startMs = Date.parse('2026-09-12T00:05:00Z');
    writeFileSync(join(agentDir, 'wire.jsonl'), [
      { type: 'turn.prompt', origin: { kind: 'user' }, time: startMs },
      {
        type: 'usage.record',
        time: startMs + 1000,
        model: 'axon/gpt-6.1-sol',
        usageScope: 'turn',
        usage: { inputOther, output: 2, inputCacheRead: 0, inputCacheCreation: 0 },
      },
    ].map(JSON.stringify).join('\n') + '\n');
  };
  writeKikiSession(defaultKiki, 'session_default', 'default-proj', 10);
  writeKikiSession(extraKiki, 'session_extra', 'extra-proj', 25);

  const received = [];
  const server = createServer((req, res) => {
    if (req.url.split('?')[0] === '/api/usage/settings') {
      res.end(JSON.stringify({ uploadProject: true }));
      return;
    }
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      assert.equal(req.url, '/api/usage/ingest');
      assert.equal(req.headers['content-encoding'], 'gzip');
      const payload = JSON.parse(gunzipSync(Buffer.concat(chunks)));
      received.push(payload);
      res.end(JSON.stringify({ ingested: payload.buckets.length, sessions: payload.sessions?.length ?? 0 }));
    });
  });
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'appdata'),
    LOCALAPPDATA: join(home, 'localappdata'),
    XDG_DATA_HOME: join(home, 'data'),
    VIBE_USAGE_DEV: '0',
    VIBE_USAGE_CONFIG_DIR: configDir,
    VIBE_USAGE_STATE_DIR: stateDir,
    VIBE_USAGE_CACHE_DIR: cacheDir,
    VIBE_USAGE_KIKI_DIR: defaultKiki,
    VIBE_USAGE_KIMI_CODE_DIR: join(root, 'absent-kimi-code'),
    VIBE_USAGE_KIMI_DIR: join(root, 'absent-kimi-legacy'),
  };
  const repoRoot = join(testDir, '..');
  const syncScript = `
    import { parsers } from './src/parsers/index.js';
    for (const source of Object.keys(parsers)) if (source !== 'kiki') delete parsers[source];
    const { runSync } = await import('./src/sync.js');
    await runSync({ quiet: true, throws: true });
  `;
  const runKikiSync = () => execFileAsync(process.execPath, ['--input-type=module', '-e', syncScript], {
    cwd: repoRoot,
    env,
  });

  try {
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({
      apiKey: 'vbu_synthetic_kiki_extra',
      apiUrl: `http://127.0.0.1:${server.address().port}`,
      hostname: 'fixture-host',
    }));
    const added = runWithEnv(['config', 'add-root', 'kiki', extraKiki], env);
    assert.equal(added.status, 0, added.stderr);

    // 1. Initial sync uploads both default and extra Kiki homes.
    await runKikiSync();
    const initialBuckets = received.flatMap(p => p.buckets);
    assert.deepEqual(
      initialBuckets.map(b => [b.source, b.project, b.inputTokens]).sort((a, b) => a[1].localeCompare(b[1])),
      [['kiki', 'default-proj', 10], ['kiki', 'extra-proj', 25]],
    );
    const initialSessions = received.flatMap(p => p.sessions || []);
    assert.equal(initialSessions.length, 2);

    const stateAfterInitial = JSON.parse(readFileSync(join(stateDir, 'state.json'), 'utf8'));
    const kikiBucketKeys = Object.keys(stateAfterInitial.buckets).filter(k => k.startsWith('kiki|')).sort();
    const kikiSessionKeys = Object.keys(stateAfterInitial.sessions).filter(k => k.startsWith('kiki|')).sort();
    assert.equal(kikiBucketKeys.length, 2);
    assert.equal(kikiSessionKeys.length, 2);

    // 2. Move the configured extra root away: sync skips Kiki and preserves all kiki| state.
    const uploadsBeforeDisappear = received.length;
    renameSync(extraKiki, movedExtraKiki);
    const skippedRun = await runKikiSync();
    assert.match(skippedRun.stderr, /额外根目录不可用/);
    assert.equal(received.length, uploadsBeforeDisappear);
    const stateAfterSkipped = JSON.parse(readFileSync(join(stateDir, 'state.json'), 'utf8'));
    assert.deepEqual(stateAfterSkipped.buckets, stateAfterInitial.buckets);
    assert.deepEqual(stateAfterSkipped.sessions, stateAfterInitial.sessions);

    // 3. Restore the extra root: sync sees matching state hashes and uploads nothing again.
    renameSync(movedExtraKiki, extraKiki);
    const recoveredRun = await runKikiSync();
    assert.equal(recoveredRun.stderr, '');
    assert.equal(received.length, uploadsBeforeDisappear);
  } finally {
    if (!existsSync(extraKiki) && existsSync(movedExtraKiki)) {
      renameSync(movedExtraKiki, extraKiki);
    }
    await new Promise(resolveClose => server.close(resolveClose));
    rmSync(root, { recursive: true, force: true });
  }
});
