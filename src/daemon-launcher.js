// The npx-mode background service as an alarm clock: this process stays, and
// every round starts another one that syncs with the newest version on the
// machine (its own copy, or one `daemon check-update` prepared) and is gone
// afterwards. Used only for the service this CLI registered as
// `npx …@latest daemon`; every other way to run the CLI syncs in-process as
// before (daemon.js).
//
// This code runs for as long as the user stays logged in, while the versions
// it starts keep changing. What it relies on is the contract in daemon-cli.js.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { COLLECTOR_VERSION } from './client-meta.js';
import {
  autoUpdateOn, CHECK_INTERVAL_MS, checkDue, compareVersions, daemonCliDir, isRelease, log as writeLog, newestCli, PACKAGE_ROOT, readCheck,
  readSyncReport,
} from './daemon-cli.js';
import { isNpxCachePath, registeredLatestNpx } from './daemon-service.js';
import { checkForUpdate as checkForUpdateHere } from './daemon-update.js';
import { beginSystemProxyRound, systemProxyRoundTrouble } from './system-route.js';

const SYNC_LIMIT_MS = 6 * 60 * 60_000;
const CHECK_LIMIT_MS = 5 * 60_000;

/**
 * Whether this process is that service. Services already registered are never
 * rewritten, so it goes by what every registration has always done: npx runs
 * the package from its cache, `NODE_ENV=production` is set and the output is
 * not a terminal. A registration edited by hand, or pinned to a version, keeps
 * the version the user chose.
 */
export function isAutoUpdatingService({
  versions = process.versions, stdout = process.stdout, env = process.env, root = PACKAGE_ROOT,
  version = COLLECTOR_VERSION, registeredNpx = registeredLatestNpx,
} = {}) {
  return !versions.bun && !stdout.isTTY && env.NODE_ENV === 'production'
    && isNpxCachePath(root) && isRelease(version) && registeredNpx() !== null;
}

/**
 * The Node to start versions with: the one running this process, else -- a
 * package manager's upgrade deleted it (`brew upgrade node` removes the
 * versioned directory) -- the one next to the registered npx or on PATH.
 */
export function findNode({ execPath = process.execPath, registeredNpx = registeredLatestNpx, env = process.env } = {}) {
  if (existsSync(execPath)) return execPath;
  const npx = registeredNpx();
  return [npx && dirname(npx), ...(env.PATH ?? '').split(delimiter)]
    .filter(dir => dir && isAbsolute(dir))
    .map(dir => join(dir, process.platform === 'win32' ? 'node.exe' : 'node'))
    .find(path => existsSync(path)) ?? null;
}

/** Runs `<bin> daemon <args>` to its end: `{ report, code, signal }`, `{ error }` or `{ timedOut }`. */
function runCli({ node, bin, args, env, limitMs, onStart = () => {} }) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(node, [bin, 'daemon', ...args], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], windowsHide: true, env });
    } catch (error) {
      resolve({ error });
      return;
    }
    let report = null;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ timedOut: true });
    }, limitMs);
    const settle = outcome => {
      clearTimeout(timer);
      resolve(outcome);
    };
    child.on('spawn', onStart);
    child.on('message', message => { report = readSyncReport(message) ?? report; });
    child.on('error', error => settle({ error }));
    // Not 'exit': the report can still be on its way then.
    child.on('close', (code, signal) => settle({ report, code, signal }));
  });
}

/**
 * `{ sync, trouble }` for `daemonLoop()`. `syncInProcess` and `checkInProcess`
 * are what this process can do itself, the last resort when no version can be
 * started.
 */
export function createLauncher({
  syncInProcess, checkInProcess = checkForUpdateHere, ownVersion = COLLECTOR_VERSION, ownRoot = PACKAGE_ROOT, dir = daemonCliDir(), switchFile, env,
  now = Date.now, node = findNode, log = writeLog, syncLimitMs = SYNC_LIMIT_MS, checkLimitMs = CHECK_LIMIT_MS,
}) {
  let startedAt = now();
  // The newest version that may have uploaded from here. An upload goes out in
  // batches, so an older version must not continue one that a newer one began.
  let newest = ownVersion;
  let running = ownVersion;
  let trouble = false;

  async function syncWith(cli, nodePath) {
    if (cli.version !== running) log(`syncing with ${cli.version}`);
    running = cli.version;
    const { report, code, signal, error, timedOut } = await runCli({
      node: nodePath, bin: cli.bin, args: ['run-once'], env, limitMs: syncLimitMs,
      onStart: () => { newest = cli.version; },
    });
    trouble = report?.proxyTrouble === true;
    if (report?.result === 'ok') return null;
    if (report?.result === 'unauthorized') return new Error('UNAUTHORIZED');
    // The sync process has written the line about it.
    if (report) return Object.assign(new Error('sync failed'), { logged: true });
    if (error) return new Error(`could not start ${cli.version}: ${error.message}`);
    if (timedOut) return new Error(`${cli.version} did not finish and was stopped`);
    return code === 0 ? null : new Error(`${cli.version} ended without a result (${signal ?? `exit code ${code}`})`);
  }

  async function checkForUpdate(versionGone) {
    const time = now();
    if (startedAt > time) startedAt = time; // the clock was set back
    if (!autoUpdateOn(switchFile)) return;
    // A round without a route to our server would find none to npm either, so
    // the check waits -- a second day, not for good: the trouble may be the
    // fault of the version in use, and then the fix has to get here.
    const wait = trouble ? 2 * CHECK_INTERVAL_MS : CHECK_INTERVAL_MS;
    if (!versionGone && !checkDue({ attemptAt: readCheck(dir).attemptAt, startedAt, now: time, wait })) return;
    const cli = newestCli({ dir, ownRoot });
    const nodePath = node();
    if (!nodePath) return;
    if (!cli) {
      // Nothing left on disk to start, so here, and only here, this process
      // asks itself: it would otherwise stay on the release it was started
      // with, or, without the version it synced with, never sync again.
      beginSystemProxyRound();
      await checkInProcess({ now: versionGone, dir, node: nodePath });
      return;
    }
    await runCli({ node: nodePath, bin: cli.bin, args: ['check-update', ...(versionGone ? ['--now'] : [])], env, limitMs: checkLimitMs });
  }

  return {
    trouble: () => trouble,
    async sync() {
      trouble = false;
      const cli = newestCli({ dir, ownRoot });
      const nodePath = node();
      let failure = null;
      let versionGone = false;
      if (nodePath && cli && compareVersions(cli.version, newest) >= 0) {
        failure = await syncWith(cli, nodePath);
      } else if (newest === ownVersion) {
        try {
          await syncInProcess();
        } catch (err) {
          failure = err;
        }
        trouble = systemProxyRoundTrouble();
      } else {
        versionGone = true;
        failure = new Error(nodePath ? `${newest} is gone, not going back to an older version` : `no Node.js found to run ${newest}`);
      }
      await checkForUpdate(versionGone);
      if (failure) throw failure;
    },
  };
}
