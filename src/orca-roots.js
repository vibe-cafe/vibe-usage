import { readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, posix, win32 } from 'node:path';
import { codexSessionDirs } from './codex-roots.js';

/**
 * Orca is a desktop harness that launches coding agents with isolated data
 * roots: agy gets `--app-data-dir <orca>/agy-sessions/<id>`, Devin gets
 * `CHISEL_SESSION_DB=<orca>/managed-data-accounts/devin/<id>/.../sessions.db`,
 * and Codex accounts live under `<orca>/codex-accounts/<id>/home`.
 *
 * Everything here is read-only discovery: no network calls, no writes, and no
 * new source ids. A store is returned only after its expected files are seen,
 * so an empty Orca install never masks the ordinary store (issues #252, #254).
 */

function pathImpl(platform) {
  return platform === 'win32' ? win32 : posix;
}

function expandHome(value, home, impl) {
  return value.replace(/^~(?=$|[\\/])/, home);
}

function absolute(value, home, platform = process.platform) {
  const impl = pathImpl(platform);
  return impl.resolve(expandHome(value.trim(), home, impl));
}

export function orcaConfigDir(home = homedir(), env = process.env, platform = process.platform) {
  const impl = pathImpl(platform);
  const override = env.ORCA_CONFIG_DIR?.trim();
  if (override) return absolute(override, home, platform);
  if (platform === 'darwin') return impl.join(home, 'Library', 'Application Support', 'orca');
  if (platform === 'win32') {
    return impl.join(env.APPDATA?.trim() || impl.join(home, 'AppData', 'Roaming'), 'orca');
  }
  return impl.join(env.XDG_CONFIG_HOME?.trim() || impl.join(home, '.config'), 'orca');
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function childDirs(dir, impl) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() || entry.isSymbolicLink())
      .map(entry => impl.join(dir, entry.name))
      .filter(isDirectory);
  } catch {
    return [];
  }
}

function hasConversationDb(dir) {
  try {
    return readdirSync(dir).some(name =>
      name.endsWith('.db') && name !== 'db.sqlite' && isFile(join(dir, name)));
  } catch {
    return false;
  }
}

function splitPaths(value, platform) {
  const separator = platform === 'win32' ? ';' : delimiter;
  return String(value || '').split(separator).map(item => item.trim()).filter(Boolean);
}

/** Antigravity cascade stores Orca isolates per session (issue #252). */
export function orcaAntigravityConversationDirs(
  home = homedir(), env = process.env, platform = process.platform,
) {
  // A test/fixture override replaces machine discovery, matching t3AntigravityDbDirs.
  if (env.VIBE_USAGE_ANTIGRAVITY_DIRS?.trim()) return [];
  const impl = pathImpl(platform);
  const sessions = impl.join(orcaConfigDir(home, env, platform), 'agy-sessions');
  return childDirs(sessions, impl)
    .map(session => impl.join(session, 'conversations'))
    .filter(hasConversationDb)
    .sort();
}

/**
 * Devin databases Orca places under `managed-data-accounts`, plus any explicit
 * CHISEL_SESSION_DB pointer (which may name several path-delimited stores).
 */
export function orcaDevinDbPaths(home = homedir(), env = process.env, platform = process.platform) {
  const impl = pathImpl(platform);
  const found = [];
  for (const raw of splitPaths(env.CHISEL_SESSION_DB, platform)) {
    const path = absolute(raw, home, platform);
    if (isFile(path)) found.push(path);
  }

  const managed = impl.join(orcaConfigDir(home, env, platform), 'managed-data-accounts', 'devin');
  for (const account of childDirs(managed, impl)) {
    for (const relative of [
      impl.join('data', 'devin', 'cli', 'sessions.db'),
      impl.join('devin', 'cli', 'sessions.db'),
      impl.join('cli', 'sessions.db'),
      'sessions.db',
    ]) {
      const path = impl.join(account, relative);
      if (isFile(path)) found.push(path);
    }
  }
  return [...new Set(found)].sort();
}

/** Codex homes Orca keeps one per managed account (see AGENTS.md). */
export function orcaCodexHomes(home = homedir(), env = process.env, platform = process.platform) {
  const impl = pathImpl(platform);
  const root = orcaConfigDir(home, env, platform);
  const found = [];
  for (const account of childDirs(impl.join(root, 'codex-accounts'), impl)) {
    const codexHome = impl.join(account, 'home');
    if (isDirectory(codexHome) && codexSessionDirs(codexHome).some(isDirectory)) found.push(codexHome);
  }
  const runtime = impl.join(root, 'codex-runtime-home', 'home');
  if (isDirectory(runtime) && codexSessionDirs(runtime).some(isDirectory)) found.push(runtime);
  return [...new Set(found)].sort();
}

/** All Orca stores discovered on this machine, grouped by vibe-usage source id. */
export function discoverOrcaStores(
  home = homedir(), env = process.env, platform = process.platform,
) {
  return {
    antigravity: orcaAntigravityConversationDirs(home, env, platform),
    devin: orcaDevinDbPaths(home, env, platform),
    codex: orcaCodexHomes(home, env, platform),
  };
}
