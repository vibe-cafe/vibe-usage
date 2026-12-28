import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, posix, resolve, win32 } from 'node:path';
import { homedir } from 'node:os';
import { getOpenCodeStores } from './opencode-roots.js';
import { findClaudeCodeDataDirs } from './claude-roots.js';
import { findCindyDataDirs, getCindyDataRoots } from './cindy-roots.js';
import { codexSessionDirs, resolveCodexHomes } from './codex-roots.js';
import {
  additionalAntigravityDbDirs,
  antigravityConversationDirs,
  devinDbPaths,
  discoverCodexHomes,
  extraRootList,
  grokAgentSessionsDir,
  grokSessionsDir,
  normalizeExtraRoot,
  orcaAntigravityDbDirs,
  t3AntigravityDbDirs,
} from './extra-roots.js';
import { findClineDataDirs } from './cline-roots.js';
import { findCodeartsAgentDbs, resolveCodeartsAgentRoots } from './codearts-roots.js';
import { findColaDataDirs, getColaSessionsDir } from './cola-roots.js';
import { findCraftDataDirs } from './craft-roots.js';
import { findHermesDataDirs, getHermesHome } from './hermes-roots.js';
import { findKimiCodeDataDirs } from './kimi-roots.js';
import { findKikiDataDirs, KIKI_SOURCE_ID, resolveKikiRoots } from './kiki-roots.js';
import { orcaDevinDbPaths } from './orca-roots.js';
import { findKiloDbs, resolveKiloDataRoot } from './kilo-roots.js';
import { findOmpDataDirs, findPiDataDirs } from './pi-roots.js';
import { findQoderDataDirs, getQoderProjectsDir } from './qoder-roots.js';
import { findQwenpawLedgers, getQwenpawLedgerPath } from './qwenpaw-roots.js';
import { findWorkbuddyDataDirs } from './workbuddy-roots.js';
import {
  getKiroBasePath,
  getKiroCliDbPath,
  getKiroCliSessionsRoot,
  getKiroSessionsDir,
  getKiroUserPath,
} from './parsers/kiro.js';

export function getAlmaDbPath(env = process.env, platform = process.platform, home = homedir()) {
  const pathImpl = platform === 'win32' ? win32 : posix;
  const override = env.VIBE_USAGE_ALMA_DB?.trim();
  if (override) {
    return platform === process.platform ? resolve(override) : pathImpl.resolve(override);
  }
  if (platform === 'darwin') {
    return pathImpl.join(home, 'Library', 'Application Support', 'alma', 'chat_threads.db');
  }
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim() || pathImpl.join(home, 'AppData', 'Roaming');
    return pathImpl.join(appData, 'alma', 'chat_threads.db');
  }
  const configHome = env.XDG_CONFIG_HOME?.trim() || pathImpl.join(home, '.config');
  return pathImpl.join(configHome, 'alma', 'chat_threads.db');
}

function getCursorStateDbPath() {
  const rel = join('User', 'globalStorage', 'state.vscdb');
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Cursor', rel);
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA?.trim() || join(homedir(), 'AppData', 'Roaming');
    return join(appData, 'Cursor', rel);
  }
  const xdgConfigHome = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config');
  return join(xdgConfigHome, 'Cursor', rel);
}

// The IDE plus every CLI store the parser reads. ~/.kiro alone proves nothing:
// the IDE keeps its steering files there. The parser's lookups throw when a
// store cannot be checked; that store must not hide the others.
function findKiroDataDirs() {
  return [
    process.env.KIRO_USER_PATH?.trim() ? getKiroUserPath : getKiroBasePath,
    getKiroCliDbPath,
    getKiroSessionsDir,
    getKiroCliSessionsRoot,
  ].map(lookup => {
    try { return lookup(); } catch { return null; }
  }).filter(path => path && existsSync(path));
}

// VSCode-fork host directories where extensions like Cline / Roo Code live.
const VSCODE_HOSTS = ['Code', 'Cursor', 'Windsurf', 'VSCodium', 'Code - Insiders', 'Trae', 'Trae CN'];

function getVscodeHostRoots() {
  const out = [];
  if (process.platform === 'darwin') {
    const base = join(homedir(), 'Library', 'Application Support');
    for (const h of VSCODE_HOSTS) out.push(join(base, h));
  } else if (process.platform === 'win32') {
    const appData = process.env.APPDATA?.trim() || join(homedir(), 'AppData', 'Roaming');
    for (const h of VSCODE_HOSTS) out.push(join(appData, h));
  } else {
    const xdg = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config');
    for (const h of VSCODE_HOSTS) out.push(join(xdg, h));
  }
  return out;
}

function findExtensionDirs(extensionId) {
  const dirs = [];
  for (const root of getVscodeHostRoots()) {
    const ext = join(root, 'User', 'globalStorage', extensionId);
    try {
      if (statSync(ext).isDirectory()) dirs.push(ext);
    } catch {
      // not present in this host
    }
  }
  return dirs;
}

const findRooCodeDataDirs = () => findExtensionDirs('rooveterinaryinc.roo-cline');

/** Find all OpenClaw data roots: ~/.openclaw and ~/.openclaw-<profile> */
function findOpenclawDataDirs() {
  const home = homedir();
  const dirs = [];
  try {
    for (const entry of readdirSync(home, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name === '.openclaw' || /^\.openclaw-.+/.test(entry.name)) {
        const agentsDir = join(home, entry.name, 'agents');
        if (existsSync(agentsDir)) dirs.push(agentsDir);
      }
    }
  } catch {
    // ignore read errors
  }
  return dirs;
}

// Codex keeps live sessions in ~/.codex/sessions and moves completed ones to
// ~/.codex/archived_sessions. Detect Codex if either dir exists, so a user
// whose sessions have all been archived is still recognized.
export function findCodexDataDirs(codexExtraHome, extraRoots = []) {
  const configuredHomes = extraRoots.flatMap(root => discoverCodexHomes(root).homes);
  return [...new Set([...resolveCodexHomes(codexExtraHome), ...configuredHomes])]
    .flatMap(codexSessionDirs)
    .filter(existsSync);
}

// Kimi Code moved its store from ~/.kimi to ~/.kimi-code; recognize either so
// users on either version are detected. Kimi Work's embedded runtime home is
// recognized too — see kimi-roots.js, which the parser uses as well.

/** DeepSeek Harness home: DSH_HOME env (same as the dsh CLI) or ~/.dsh. */
export function getDshHome(env = process.env) {
  const explicit = env.DSH_HOME?.trim();
  if (!explicit) return join(homedir(), '.dsh');
  if (explicit === '~') return homedir();
  if (explicit.startsWith('~/') || explicit.startsWith('~\\')) {
    return resolve(homedir(), explicit.slice(2));
  }
  return resolve(explicit);
}

export function getDshSessionsDir() {
  const testDir = process.env.VIBE_USAGE_DSH_SESSIONS?.trim();
  if (testDir) return testDir;
  return join(getDshHome(), 'sessions');
}

export function getDroidSessionsDir() {
  const testDir = process.env.VIBE_USAGE_DROID_SESSIONS?.trim();
  if (testDir) return testDir;
  return join(homedir(), '.factory', 'sessions');
}

// Factory settings hold customModels[].id → API model. Fixture sessions must
// not read the real ~/.factory/settings.json (API keys, and it would leak
// machine catalog into tests).
export function getDroidSettingsPaths() {
  const override = process.env.VIBE_USAGE_DROID_SETTINGS?.trim();
  if (override) return [override];
  if (process.env.VIBE_USAGE_DROID_SESSIONS?.trim()) return [];
  const home = join(homedir(), '.factory');
  return [
    join(home, 'settings.json'),
    join(home, 'settings.local.json'),
    join(home, 'config.json'),
  ];
}

export function findDroidDataDirs() {
  return [getDroidSessionsDir()].filter(existsSync);
}

// Detect DeepSeek Harness when its sessions tree exists (or the test override).
export function findDshDataDirs() {
  return [getDshSessionsDir()].filter(existsSync);
}

const MCODE_DB_RELATIVE = join('v2', 'sqlite', 'runtime-state.sqlite');

// Data-root variables the mcode CLI itself resolves, in its own precedence.
// MCODE_HOME stays first as vibe-usage's pre-existing fixture override, then
// the two public relocation variables from the mcode README.
const MCODE_ROOT_ENV = ['MCODE_HOME', 'MINIMAX_DATA_DIR', 'MAVIS_DATA_DIR'];

function mcodeRootFromEnv(env) {
  for (const key of MCODE_ROOT_ENV) {
    const value = env[key]?.trim();
    if (!value) continue;
    if (!isAbsolute(value)) {
      throw new Error(`${key} must be an absolute path, got: ${JSON.stringify(value)}`);
    }
    return value;
  }
  return null;
}

/** mcode runtime database: VIBE_USAGE_MCODE_DB wins, then MCODE_HOME / MINIMAX_DATA_DIR / MAVIS_DATA_DIR, then ~/.minimax. */
export function getMcodeDbPath(env = process.env, home = homedir()) {
  const override = env.VIBE_USAGE_MCODE_DB?.trim();
  if (override) return isAbsolute(override) ? override : resolve(override);
  const root = mcodeRootFromEnv(env) || join(home, '.minimax');
  return join(root, MCODE_DB_RELATIVE);
}

/**
 * Every mcode runtime database worth parsing.
 *
 * The mcode CLI relocates its whole data root with MINIMAX_DATA_DIR /
 * MAVIS_DATA_DIR, scopes it to ~/.minimax-<profile> when a profile is active,
 * and earlier source builds kept user data at ~/.minimax-code; the pre-rename
 * home (~/.mavis) stays readable through the CLI's own compat link. Reading
 * only ~/.minimax silently misses every session written in those layouts.
 *
 * Explicit roots keep returning their single unresolved path so a missing
 * file still yields an empty result; the default layout only returns stores
 * that exist, deduplicated by physical file so a compat symlink cannot make
 * the same ledger count twice.
 */
export function getMcodeDbPaths(env = process.env, home = homedir()) {
  if (env.VIBE_USAGE_MCODE_DB?.trim() || mcodeRootFromEnv(env)) return [getMcodeDbPath(env, home)];
  const candidates = [
    join(home, '.minimax'),
    join(home, '.minimax-code'),
    join(home, '.mavis'),
  ];
  try {
    const profiles = readdirSync(home, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^\.(?:minimax|mavis)-.+$/.test(entry.name))
      .map(entry => join(home, entry.name))
      .sort();
    candidates.push(...profiles);
  } catch {
    // Unreadable home directory: fall back to the default layout below.
  }
  const paths = [];
  const seen = new Set();
  for (const dir of candidates) {
    const dbPath = join(dir, MCODE_DB_RELATIVE);
    if (!existsSync(dbPath)) continue;
    let identity = dbPath;
    try { identity = realpathSync(dbPath); } catch { /* keep the literal path */ }
    if (seen.has(identity)) continue;
    seen.add(identity);
    paths.push(dbPath);
  }
  return paths;
}

// Devin (CLI and Desktop share one agent backend) keeps all sessions in a
// single WAL database: on macOS / Linux $XDG_DATA_HOME/devin/cli/sessions.db,
// defaulting to ~/.local/share/devin/cli/sessions.db; on Windows
// %APPDATA%\Devin\cli\sessions.db (issues #104, #244). Fixture override:
// VIBE_USAGE_DEVIN_DB, on every platform.
export function getDevinDbPath(env = process.env, home = homedir(), platform = process.platform) {
  return getDevinDbPaths(env, home, platform)[0];
}

/**
 * Every Devin store on this machine. The fixture override may list several
 * path-delimited databases, and Orca's managed accounts add their own; the
 * parser merges the rows and dedupes by (session_id, message_id).
 */
export function getDevinDbPaths(env = process.env, home = homedir(), platform = process.platform) {
  const pathImpl = platform === 'win32' ? win32 : posix;
  const separator = platform === 'win32' ? ';' : delimiter;
  const overrides = String(env.VIBE_USAGE_DEVIN_DB || '')
    .split(separator).map(value => value.trim()).filter(Boolean);
  if (overrides.length > 0) {
    return overrides.map(value => {
      const path = value.replace(/^~(?=$|[\\/])/, home);
      return platform !== process.platform ? pathImpl.resolve(path)
        : isAbsolute(path) ? path : resolve(path);
    });
  }
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim() || pathImpl.join(home, 'AppData', 'Roaming');
    return [pathImpl.join(appData, 'Devin', 'cli', 'sessions.db')];
  }
  const dataHome = env.XDG_DATA_HOME?.trim() || pathImpl.join(home, '.local', 'share');
  return [pathImpl.join(dataHome, 'devin', 'cli', 'sessions.db')];
}

export function getMimocodeDbPath(env = process.env) {
  if (env.MIMOCODE_HOME && !isAbsolute(env.MIMOCODE_HOME)) {
    throw new Error(`MIMOCODE_HOME must be an absolute path, got: ${JSON.stringify(env.MIMOCODE_HOME)}`);
  }
  const dataDir = env.MIMOCODE_HOME
    ? join(env.MIMOCODE_HOME, 'data')
    : join(env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'mimocode');
  if (!env.MIMOCODE_DB) return join(dataDir, 'mimocode.db');
  return isAbsolute(env.MIMOCODE_DB) ? env.MIMOCODE_DB : join(dataDir, env.MIMOCODE_DB);
}

export function getCodebuddyRoots(env = process.env, home = homedir()) {
  const override = env.VIBE_USAGE_CODEBUDDY_DIRS?.trim();
  if (override) return override.split(delimiter).map(value => value.trim()).filter(Boolean);
  return [env.CODEBUDDY_CONFIG_DIR?.trim() || join(home, '.codebuddy')];
}

export function getZcodeDbPath(env = process.env, home = homedir()) {
  const override = env.VIBE_USAGE_ZCODE_DB?.trim();
  if (override) return isAbsolute(override) ? override : resolve(override);
  return join(home, '.zcode', 'cli', 'db', 'db.sqlite');
}

export function findAntigravityDataDirs(extraRoots = [], home = homedir()) {
  const { dirs } = additionalAntigravityDbDirs(extraRoots);
  return [...new Set([
    ...antigravityConversationDirs(home).map(dirname),
    ...dirs.map(dirname),
    ...t3AntigravityDbDirs(home).map(dirname),
    ...orcaAntigravityDbDirs(home).map(dirname),
  ])].filter(existsSync);
}

export function findTraeCliDataDirs({ includeMissing = false } = {}) {
  const envDir = process.env.VIBE_USAGE_TRAE_CLI_SESSIONS?.trim();
  if (envDir) {
    return includeMissing ? [envDir] : [envDir].filter(existsSync);
  }
  const home = homedir();
  const sharedHome = process.env.TRAE_HOME?.trim() || join(home, '.trae');
  const cliHome = process.env.TRAECLI_HOME?.trim() || join(sharedHome, 'cli');
  const rolloutDirs = [join(cliHome, 'sessions'), join(cliHome, 'archived_sessions')];
  let legacyDir;
  if (process.platform === 'darwin') {
    legacyDir = join(home, 'Library', 'Caches', 'trae-cli', 'sessions');
  } else if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local');
    legacyDir = join(localAppData, 'trae-cli', 'cache', 'sessions');
  } else {
    const xdgCacheHome = process.env.XDG_CACHE_HOME?.trim() || join(home, '.cache');
    legacyDir = join(xdgCacheHome, 'trae-cli', 'sessions');
  }
  const dirs = [...new Set([legacyDir, ...rolloutDirs])];
  return includeMissing ? dirs : dirs.filter(existsSync);
}

export const TRAE_IDE_NOTICE = '暂不支持，目前只统计 Trae CLI';

/**
 * Trae IDE has no parser (#280): `status` and the text of `doctor` say so when
 * its data is here, with or without Trae CLI's. Only looks whether
 * `ModularData` exists, the folder TRAE's help names for its AI data on macOS
 * and Windows (docs.trae.cn/ide_troubleshoot-general-issues); it names none
 * for Linux.
 */
export function hasTraeIdeData() {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return false;
  return getVscodeHostRoots()
    .some(root => ['Trae', 'Trae CN'].includes(basename(root)) && existsSync(join(root, 'ModularData')));
}

/** Grok home: GROK_HOME env (same as the Grok CLI) or ~/.grok. */
export function getGrokHome() {
  const envHome = process.env.GROK_HOME?.trim();
  if (envHome) {
    return envHome.startsWith('~') ? join(homedir(), envHome.slice(1)) : envHome;
  }
  return join(homedir(), '.grok');
}

export function getGrokSessionsDir() {
  const testDir = process.env.VIBE_USAGE_GROK_SESSIONS?.trim();
  if (testDir) return testDir;
  return join(getGrokHome(), 'sessions');
}

// Keep the two layouts paired even if a backup contains only one of them.
export function grokSessionRoots(extraRoots = []) {
  const configured = new Set(process.env.VIBE_USAGE_GROK_SESSIONS?.trim() ? [] : extraRoots.map(grokSessionsDir));
  return [...new Set([getGrokSessionsDir(), ...configured])].map(sessionsDir => ({
    sessionsDir,
    agentDir: grokAgentSessionsDir(sessionsDir),
    strict: configured.has(sessionsDir),
  }));
}

export function findGrokDataDirs(extraRoots = []) {
  return grokSessionRoots(extraRoots).flatMap(({ sessionsDir, agentDir }) =>
    [sessionsDir, agentDir].filter(existsSync));
}

// Sync only needs a directory check. For status, exclude empty stores and
// child agents without a ledger, without opening any session files.
export function hasGrokAgentSessions(extraRoots, { requireLedger = false } = {}) {
  return grokSessionRoots(extraRoots).some(({ agentDir }) => {
    try {
      if (!requireLedger) return statSync(agentDir, { throwIfNoEntry: false })?.isDirectory();
      return readdirSync(agentDir, { withFileTypes: true }).some(entry =>
        entry.isDirectory() && existsSync(join(agentDir, entry.name, 'usage.json')));
    } catch {
      return false;
    }
  });
}

export function getDimAgentDbPath() {
  const override = process.env.VIBE_USAGE_DIMAGENT_DB?.trim();
  if (override) return resolve(override);

  const explicitHome = process.env.DIMCODE_HOME?.trim();
  if (explicitHome) return join(resolve(explicitHome), 'dimcode.sqlite');

  const xdgConfigHome = process.env.XDG_CONFIG_HOME?.trim();
  const home = xdgConfigHome
    ? resolve(xdgConfigHome, '.dimcode', 'v2')
    : join(homedir(), '.dimcode', 'v2');
  return join(home, 'dimcode.sqlite');
}

/**
 * Every Rust Dim store (`<home>/rust/dimcode.sqlite`, crates/dim-cli
 * `default_home()`): `$DIMCODE_HOME`, then the alpha home `~/.dimcode-alpha`,
 * the release home `~/.dimcode` and the global home `~/.dim`. All of them are
 * read; copies of one store are deduplicated by event id in the parser.
 *
 * `VIBE_USAGE_DIMAGENT_RUST_DBS` (path-delimited database files) replaces
 * discovery for fixtures. A fixture that sets only the legacy
 * `VIBE_USAGE_DIMAGENT_DB` gets no Rust store, so it never reads the
 * developer's real homes.
 */
export function getDimAgentRustDbPaths() {
  const override = process.env.VIBE_USAGE_DIMAGENT_RUST_DBS;
  if (override !== undefined) {
    return [...new Set(override.split(delimiter).map(p => p.trim()).filter(Boolean).map(p => resolve(p)))];
  }
  if (process.env.VIBE_USAGE_DIMAGENT_DB?.trim()) return [];
  const homes = [];
  const explicitHome = process.env.DIMCODE_HOME?.trim();
  if (explicitHome) homes.push(resolve(explicitHome));
  for (const name of ['.dimcode-alpha', '.dimcode', '.dim']) homes.push(join(homedir(), name));
  return [...new Set(homes.map(home => join(home, 'rust', 'dimcode.sqlite')))];
}

export function findDimAgentDataDirs() {
  return [getDimAgentDbPath(), ...getDimAgentRustDbPaths()].filter(existsSync);
}

export const TOOLS = [
  {
    name: 'Alma',
    id: 'alma',
    dataDir: getAlmaDbPath(),
    detectDataDirs: () => [getAlmaDbPath()].filter(existsSync),
  },
  {
    name: 'Cindy',
    id: 'cindy',
    dataDir: getCindyDataRoots()[0],
    detectDataDirs: findCindyDataDirs,
  },
  {
    name: 'Claude Code',
    id: 'claude-code',
    dataDir: join(homedir(), '.claude', 'projects'),
    detectDataDirs: ({ extraRoots } = {}) => findClaudeCodeDataDirs(extraRootList(extraRoots?.['claude-code'])),
  },
  {
    name: 'CodeArts Agent',
    id: 'codearts-agent',
    dataDir: resolveCodeartsAgentRoots()[0],
    detectDataDirs: () => findCodeartsAgentDbs(),
  },
  {
    name: 'Codex CLI',
    id: 'codex',
    dataDir: join(homedir(), '.codex', 'sessions'),
    detectDataDirs: ({ codexExtraHome, extraRoots } = {}) => (
      findCodexDataDirs(codexExtraHome, extraRootList(extraRoots?.codex))
    ),
  },
  {
    name: 'Cola',
    id: 'cola',
    dataDir: getColaSessionsDir(),
    detectDataDirs: findColaDataDirs,
  },
  {
    name: 'Grok',
    id: 'grok',
    dataDir: join(homedir(), '.grok', 'sessions'),
    detectDataDirs: ({ extraRoots } = {}) => findGrokDataDirs(extraRootList(extraRoots?.grok)),
  },
  {
    name: 'GitHub Copilot CLI',
    id: 'copilot-cli',
    dataDir: join(homedir(), '.copilot', 'session-state'),
  },
  {
    name: 'CraftAgent',
    id: 'craft-agent',
    dataDir: join(homedir(), '.craft-agent', 'workspaces'),
    detectDataDirs: findCraftDataDirs,
  },
  {
    name: 'Cursor',
    id: 'cursor',
    dataDir: getCursorStateDbPath(),
  },
  {
    name: 'DimAgent',
    id: 'dimagent',
    dataDir: getDimAgentDbPath(),
    detectDataDirs: findDimAgentDataDirs,
  },
  {
    name: 'Gemini CLI',
    id: 'gemini-cli',
    dataDir: join(homedir(), '.gemini', 'tmp'),
  },
  {
    name: 'OpenCode',
    id: 'opencode',
    dataDir: join(homedir(), '.local', 'share', 'opencode'),
    detectDataDirs: ({ extraRoots } = {}) => getOpenCodeStores({
      extraRoots: extraRootList(extraRoots?.opencode),
    }).map(store => store.path),
  },
  {
    name: 'OpenClaw',
    id: 'openclaw',
    dataDir: join(homedir(), '.openclaw', 'agents'),
    detectDataDirs: findOpenclawDataDirs,
  },
  {
    name: 'Oh My Pi',
    id: 'omp',
    dataDir: join(homedir(), '.omp', 'agent', 'sessions'),
    detectDataDirs: findOmpDataDirs,
  },
  {
    name: 'pi',
    id: 'pi-coding-agent',
    dataDir: join(homedir(), '.pi', 'agent', 'sessions'),
    detectDataDirs: ({ extraRoots } = {}) => (
      findPiDataDirs(extraRootList(extraRoots?.['pi-coding-agent']))
    ),
  },
  {
    name: 'Qoder',
    id: 'qoder',
    // CLI + desktop app transcripts; the IDE's SharedClientCache/cache/db/local.db
    // is detected too. `~/.qoder` alone is not proof (the IDE stores extensions there).
    dataDir: getQoderProjectsDir('qoder'),
    detectDataDirs: () => findQoderDataDirs('qoder'),
  },
  {
    name: 'Qoder CN',
    id: 'qoder-cn',
    dataDir: getQoderProjectsDir('qoder-cn'),
    detectDataDirs: () => findQoderDataDirs('qoder-cn'),
  },
  {
    name: 'Qwen Code',
    id: 'qwen-code',
    dataDir: join(homedir(), '.qwen', 'tmp'),
  },
  {
    name: 'QwenPaw',
    id: 'qwenpaw',
    dataDir: getQwenpawLedgerPath(),
    detectDataDirs: () => findQwenpawLedgers(),
  },
  {
    name: 'Kiki',
    id: KIKI_SOURCE_ID,
    dataDir: join(resolveKikiRoots()[0], 'sessions'),
    detectDataDirs: ({ extraRoots } = {}) => findKikiDataDirs(
      extraRootList(extraRoots?.[KIKI_SOURCE_ID]).map(root => normalizeExtraRoot(root)),
    ),
  },
  {
    name: 'Kilo',
    id: 'kilo',
    // Kilo CLI and Kilo Desktop share one store: the embedded Kilo server's
    // database in Kilo's XDG data directory.
    dataDir: resolveKiloDataRoot(),
    detectDataDirs: () => findKiloDbs(),
  },
  {
    name: 'Kimi Code',
    id: 'kimi-code',
    dataDir: join(homedir(), '.kimi-code', 'sessions'),
    detectDataDirs: findKimiCodeDataDirs,
  },
  {
    name: 'MiniMax Code',
    id: 'mcode',
    dataDir: join(homedir(), '.minimax', 'v2', 'sqlite', 'runtime-state.sqlite'),
    detectDataDirs: () => getMcodeDbPaths().filter(existsSync),
  },
  {
    name: 'MiMoCode',
    id: 'mimocode',
    dataDir: join(homedir(), '.local', 'share', 'mimocode', 'mimocode.db'),
    detectDataDirs: () => [getMimocodeDbPath()].filter(existsSync),
  },
  {
    name: 'Amp',
    id: 'amp',
    dataDir: join(homedir(), '.local', 'share', 'amp', 'threads'),
  },
  {
    name: 'Droid',
    id: 'droid',
    dataDir: join(homedir(), '.factory', 'sessions'),
    detectDataDirs: findDroidDataDirs,
  },
  {
    name: 'DeepSeek Harness',
    id: 'dsh',
    dataDir: getDshSessionsDir(),
    detectDataDirs: findDshDataDirs,
  },
  {
    name: 'Antigravity',
    id: 'antigravity',
    dataDir: join(homedir(), '.gemini', 'antigravity'),
    detectDataDirs: ({ extraRoots } = {}) => (
      findAntigravityDataDirs(extraRootList(extraRoots?.antigravity))
    ),
  },
  {
    name: 'Trae CLI',
    id: 'trae-cli',
    dataDir: join(homedir(), 'Library', 'Caches', 'trae-cli', 'sessions'),
    detectDataDirs: findTraeCliDataDirs,
  },
  {
    name: 'Hermes',
    id: 'hermes',
    dataDir: join(getHermesHome(), 'state.db'),
    detectDataDirs: ({ extraRoots } = {}) => findHermesDataDirs(
      extraRootList(extraRoots?.hermes).map(root => normalizeExtraRoot(root)),
    ),
  },
  {
    name: 'Kiro',
    id: 'kiro',
    dataDir: getKiroCliSessionsRoot(),
    detectDataDirs: findKiroDataDirs,
  },
  {
    name: 'Cline',
    id: 'cline',
    dataDir: join(homedir(), '.cline'),
    detectDataDirs: findClineDataDirs,
  },
  {
    name: 'Roo Code',
    id: 'roo-code',
    dataDir: join(homedir(), 'Library', 'Application Support', 'Code', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline'),
    detectDataDirs: findRooCodeDataDirs,
  },
  {
    name: 'WorkBuddy',
    id: 'workbuddy',
    dataDir: join(homedir(), '.workbuddy-ai', 'projects'),
    detectDataDirs: () => findWorkbuddyDataDirs().filter(existsSync),
  },
  {
    name: 'ZCode',
    id: 'zcode',
    dataDir: getZcodeDbPath(),
  },
  {
    name: 'CodeBuddy',
    id: 'codebuddy',
    dataDir: join(getCodebuddyRoots()[0], 'projects'),
    detectDataDirs: () => getCodebuddyRoots().map(root => join(root, 'projects')).filter(existsSync),
  },
  {
    name: 'Devin',
    id: 'devin',
    dataDir: getDevinDbPath(),
    detectDataDirs: ({ extraRoots } = {}) => [
      ...getDevinDbPaths(),
      ...orcaDevinDbPaths(),
      ...extraRootList(extraRoots?.devin).flatMap(devinDbPaths),
    ].filter(existsSync),
  },
];

export function detectInstalledTools(options = {}) {
  return TOOLS.filter(t => {
    if (t.detectDataDirs) return t.detectDataDirs(options).length > 0;
    return existsSync(t.dataDir);
  });
}
