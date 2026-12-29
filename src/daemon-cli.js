// What the npx-mode background service and the processes it starts share: the
// versions prepared under `daemon-cli/`, the automatic-update switch, the
// record of the last check and the message a sync process sends back.
//
// The service itself (daemon-launcher.js) keeps running the release it was
// started with for weeks, while the processes it starts are newer. Everything
// here that both sides touch is therefore a long-term contract; see "npx
// launcher mode" in AGENTS.md before changing it.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getConfigPath } from './config.js';
import { dim } from './output.js';

/**
 * The protocol of `daemon run-once`: its arguments and `syncReport()`. A
 * prepared version is used only when it answers the same number, so raising it
 * would leave every service already running without updates.
 */
export const DAEMON_PROTOCOL = 1;
export const SYNC_REPORTS = Object.freeze(['ok', 'unauthorized', 'failed']);
export const CHECK_INTERVAL_MS = 24 * 60 * 60_000;

/** The package this process runs from. */
export const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
/** Written into a version's directory last: without it the version is not complete. */
export const COMPLETE_MARKER = 'complete';

const configDir = () => dirname(getConfigPath());
export const daemonCliDir = () => join(configDir(), 'daemon-cli');
/**
 * On its own, neither in config.json nor in `daemon-cli/`: a desktop app's
 * 「重置配置」 or a deleted cache must not switch updates back on.
 */
export const autoUpdateSwitchFile = () => join(configDir(), 'daemon-auto-update');

/** One line of the daemon log. */
export function log(msg) {
  const ts = new Date().toLocaleTimeString('en-US', { hour12: false });
  process.stdout.write(dim(`[${ts}] ${msg}\n`));
}

/** What a sync process tells the service when it is done. */
export const syncReport = (result, proxyTrouble) => ({ protocol: DAEMON_PROTOCOL, result, proxyTrouble: Boolean(proxyTrouble) });

/** A report this release understands, or null (the exit code decides then). */
export function readSyncReport(message) {
  return message?.protocol === DAEMON_PROTOCOL && SYNC_REPORTS.includes(message.result)
    ? { result: message.result, proxyTrouble: message.proxyTrouble === true }
    : null;
}

const RELEASE = /^(\d+)\.(\d+)\.(\d+)$/;
export const isRelease = version => RELEASE.test(version);

/** Negative, zero or positive, as `a` is older than, equal to or newer than `b` (both x.y.z). */
export function compareVersions(a, b) {
  const [left, right] = [a, b].map(version => RELEASE.exec(version).slice(1).map(Number));
  const at = left.findIndex((part, i) => part !== right[i]);
  return at === -1 ? 0 : left[at] - right[at];
}

/** Whether this Node satisfies an `engines.node` of the form `>=N`; any other form is not judged. */
export function nodeSatisfies(range, node = process.versions.node) {
  const floor = /^>=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(String(range ?? '').trim());
  if (!floor) return true;
  return compareVersions(node.split('-')[0], floor.slice(1).map(part => part ?? 0).join('.')) >= 0;
}

/** `{ version, bin }` of the package at `root` as it is on disk now, or null when it cannot run here. */
export function packageAt(root) {
  try {
    const { version, engines } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    const bin = join(root, 'bin', 'vibe-usage.js');
    return isRelease(version) && nodeSatisfies(engines?.node) && existsSync(bin) ? { version, bin } : null;
  } catch {
    return null;
  }
}

/** The complete versions under `dir`, newest first. */
export function preparedVersions(dir = daemonCliDir()) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.filter(isRelease).sort((a, b) => compareVersions(b, a)).flatMap(name => {
    const found = existsSync(join(dir, name, COMPLETE_MARKER)) ? packageAt(join(dir, name, 'package')) : null;
    return found?.version === name ? [found] : [];
  });
}

/**
 * The newest version on this machine: the prepared ones and the package at
 * `ownRoot`, read from disk each time because another `npx …@latest` may have
 * replaced it in place. A prepared copy wins a tie: nothing rewrites it.
 */
export function newestCli({ dir = daemonCliDir(), ownRoot = PACKAGE_ROOT } = {}) {
  const [prepared] = preparedVersions(dir);
  const own = packageAt(ownRoot);
  if (!prepared || !own) return prepared ?? own;
  return compareVersions(own.version, prepared.version) > 0 ? own : prepared;
}

/** On unless switched off; a switch file that cannot be read or understood counts as off. */
export function autoUpdateOn(file = autoUpdateSwitchFile()) {
  try {
    return readFileSync(file, 'utf8').trim() === 'on';
  } catch (err) {
    return err.code === 'ENOENT';
  }
}

export function setAutoUpdate(on, file = autoUpdateSwitchFile()) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, on ? 'on\n' : 'off\n');
}

/** The `result` codes of `check.json`, as `daemon status` words them. */
export const CHECK_RESULTS = Object.freeze({
  current: () => '已是最新版',
  installed: version => `已备好 ${version}，下次同步起使用`,
  node: version => `${version} 需要更高版本的 Node，继续用现在的版本`,
  route: () => '跟不上当前的代理设置，没有联网',
  network: () => '没连上 npm 源',
  registry: () => 'npm 源的回答不对',
  download: version => `${version} 没下载成功`,
  install: version => `${version} 没装上`,
  probe: version => `${version} 试启动没通过，继续用现在的版本`,
});

/**
 * The last check: `attemptAt` in ms (what the service goes by), and the
 * `result` and `version` that `daemon status` words (`CHECK_RESULTS`).
 */
export function readCheck(dir = daemonCliDir()) {
  try {
    const { attemptAt, result, version } = JSON.parse(readFileSync(join(dir, 'check.json'), 'utf8'));
    const time = Date.parse(attemptAt);
    return Number.isFinite(time) ? { attemptAt: time, result, version: isRelease(version) ? version : null } : {};
  } catch {
    return {};
  }
}

/** False when it could not be written. */
export function writeCheck({ attemptAt, result, version }, dir = daemonCliDir()) {
  const file = join(dir, 'check.json');
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(temp, `${JSON.stringify({ attemptAt: new Date(attemptAt).toISOString(), result, version })}\n`);
    renameSync(temp, file);
    return true;
  } catch {
    try { rmSync(temp, { force: true }); } catch { /* best effort */ }
    return false;
  }
}

/**
 * Whether `wait` (a day) has passed since the last attempt and since `startedAt`
 * (npx had just fetched the newest release then). An instant in the future comes
 * from a clock that was wrong and does not count.
 */
export function checkDue({ attemptAt, startedAt, now, wait = CHECK_INTERVAL_MS }) {
  const known = [attemptAt, startedAt].filter(time => Number.isFinite(time) && time <= now);
  return now - Math.max(...known) >= wait;
}
