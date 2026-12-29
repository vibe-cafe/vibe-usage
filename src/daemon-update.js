// `daemon check-update`: asks npm for the newest release at most once a day
// and prepares it under `daemon-cli/` for the background service's next sync.
// Started by the service after a sync (daemon-launcher.js), always from the
// newest version on the machine, so a later release decides what happens here:
// that is how checks can be stopped everywhere without restarting anything.
//
// Whatever goes wrong leaves the versions on disk as they are, and the next
// attempt is a day later. The requests carry no account and nothing about the
// machine, and leave the way the user's network settings send them or not at
// all (network-privacy principle, AGENTS.md).
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { COLLECTOR_VERSION } from './client-meta.js';
import {
  autoUpdateOn, checkDue, compareVersions, COMPLETE_MARKER, DAEMON_PROTOCOL, daemonCliDir, isRelease, log, newestCli,
  nodeSatisfies, packageAt, preparedVersions, readCheck, writeCheck,
} from './daemon-cli.js';
import { npmSettings } from './npm-settings.js';
import { proxyFetch } from './proxy-tunnel.js';
import { serverRouteBlock } from './system-route.js';
import { unfollowedProxy } from './unfollowed-proxy.js';

// To call the daily checks off, release a version with `false` here: every
// service that updates itself moves to it within a day and then stays there.
const CHECKS_ENABLED = true;

const PACKAGE = '@vibe-cafe/vibe-usage';
const MANIFEST = { maxBytes: 1024 * 1024, timeoutMs: 30_000 };
const TARBALL = { maxBytes: 20 * 1024 * 1024, timeoutMs: 120_000 };
const MAX_UNPACKED_BYTES = 100 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const PROBE_TIMEOUT_MS = 30_000;
const STALE_STAGING_MS = 60 * 60_000;

/** A check that ends with `result`; `message` goes to the log only. */
const problem = (result, message) => Object.assign(new Error(message), { result });

const isLoopback = host => host === '127.0.0.1' || host === 'localhost' || host === '[::1]';

/** Test hook: a stand-in registry, on loopback only. */
function testRegistry(env = process.env) {
  try {
    const url = new URL(env.VIBE_USAGE_DAEMON_REGISTRY);
    return isLoopback(url.hostname) ? url.href.replace(/\/+$/, '') : null;
  } catch {
    return null;
  }
}

const headers = { 'user-agent': 'node', accept: '*/*', 'accept-encoding': 'identity' };

/** One GET on the default agents, which follow the user's proxy (env-proxy.js, system-route.js). */
function requestDirectly(url, signal) {
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? https : http).request(url, { headers, signal, vibeUsageSignal: signal }, response => {
      resolve({ status: response.statusCode, location: response.headers.location, body: response, close: () => response.destroy() });
    });
    request.on('error', reject);
    request.end();
  });
}

/** One GET through the proxy npm is set to. */
async function requestThrough(proxy, url, signal) {
  const response = await proxyFetch({ route: () => proxy })(url, { headers, signal, redirect: 'manual' });
  return {
    status: response.status, location: response.headers.get('location'),
    body: response.body ?? [], close: () => response.body?.cancel().catch(() => {}),
  };
}

/** The body of `address`. Every hop is https and has its route worked out before it is sent. */
export async function download(address, { proxy, maxBytes, timeoutMs }) {
  const signal = AbortSignal.timeout(timeoutMs);
  let url = new URL(address);
  for (let hop = 0; ; hop += 1) {
    if (url.protocol !== 'https:' && !(testRegistry() && isLoopback(url.hostname))) throw problem('registry', 'not an https address');
    if (!proxy) {
      const blocked = serverRouteBlock(url.href);
      if (blocked) throw problem('route', blocked.cause);
    }
    const response = proxy ? await requestThrough(proxy, url, signal) : await requestDirectly(url, signal);
    if ([301, 302, 303, 307, 308].includes(response.status) && response.location) {
      response.close();
      if (hop === MAX_REDIRECTS) throw problem('registry', 'too many redirects');
      url = new URL(response.location, url);
      continue;
    }
    if (response.status !== 200) {
      response.close();
      throw problem('registry', `HTTP ${response.status}`);
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > maxBytes) throw problem('registry', `answer larger than ${maxBytes} bytes`);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
}

async function latestRelease(registry, proxy) {
  const text = String(await download(`${registry}/${PACKAGE}/latest`, { proxy, ...MANIFEST }));
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch {
    // A captive portal or a proxy's own page can answer 200 with HTML.
    throw problem('registry', 'the answer is not JSON');
  }
  const { version, engines, dist } = manifest ?? {};
  if (!isRelease(version) || typeof dist?.tarball !== 'string') throw problem('registry', 'the answer names no release');
  return { version, node: engines?.node, tarball: dist.tarball, integrity: dist.integrity };
}

/**
 * Some registries (Nexus) answer with a path: it is joined onto the registry,
 * path kept, as npm does. URL resolution would drop the registry's own path.
 */
const tarballUrl = (tarball, registry) => (URL.canParse(tarball) ? tarball : `${registry}/${tarball.trim().replace(/^\//, '')}`);

async function fetchTarball({ tarball, integrity }, registry, proxy) {
  const expected = String(integrity ?? '').split(/\s+/).filter(hash => hash.startsWith('sha512-'));
  if (!expected.length) throw problem('download', 'the registry gives no sha512');
  let bytes;
  try {
    bytes = await download(tarballUrl(tarball, registry), { proxy, ...TARBALL });
  } catch (err) {
    throw err.result === 'route' ? err : problem('download', reason(err));
  }
  if (!expected.includes(`sha512-${createHash('sha512').update(bytes).digest('base64')}`)) {
    throw problem('download', 'the package does not match its sha512');
  }
  return bytes;
}

/** Writes the files and directories of an `npm pack` tarball under `destination`, nothing else and nowhere else. */
export function unpack(tarball, destination) {
  const tar = gunzipSync(tarball, { maxOutputLength: MAX_UNPACKED_BYTES });
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) return; // the end of the archive
    const field = (start, length) => header.toString('utf8', start, start + length).replace(/\0[\s\S]*$/, '');
    const size = parseInt(field(124, 12), 8) || 0;
    const type = field(156, 1) || '0';
    const name = [field(345, 155), field(0, 100)].filter(Boolean).join('/');
    const body = tar.subarray(offset + 512, offset + 512 + size);
    if (body.length !== size) throw new Error('the archive is cut off');
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type !== '0' && type !== '5') continue;
    const parts = name.split('/').filter(part => part && part !== '.');
    if (name.startsWith('/') || /[\\:]/.test(name) || parts.includes('..')) throw new Error(`the archive names a path outside itself: ${name}`);
    const target = join(destination, ...parts);
    if (type === '5') {
      mkdirSync(target, { recursive: true });
    } else {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, body);
    }
  }
}

/** Whether `bin` starts with `node`, loads the sync and speaks this protocol. */
function probe(node, bin, version) {
  return new Promise(resolve => {
    execFile(node, [bin, 'daemon', 'run-once', '--probe'],
      { timeout: PROBE_TIMEOUT_MS, killSignal: 'SIGKILL', windowsHide: true, encoding: 'utf8' }, (error, stdout) => {
        try {
          const answer = JSON.parse(stdout);
          resolve(!error && answer.protocol === DAEMON_PROTOCOL && answer.version === version);
        } catch {
          resolve(false);
        }
      });
  });
}

/** Windows can refuse for a moment to move a directory whose files were just written or run (virus scanners). */
async function moveIntoPlace(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(err.code) || attempt === 20) throw err;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
}

/** Unpacks and tries `version` in a directory of its own, then moves it into place whole. */
async function install(version, tarball, { dir, node }) {
  const staging = mkdtempSync(join(dir, '.staging-'));
  try {
    unpack(tarball, staging);
    const unpacked = packageAt(join(staging, 'package'));
    if (unpacked?.version !== version) throw new Error('the package is not the release it was offered as');
    if (!await probe(node, unpacked.bin, version)) throw problem('probe', 'the new version did not pass its trial start');
    writeFileSync(join(staging, COMPLETE_MARKER), '');
    // Only an unusable leftover can be there: this version is newer than every complete one.
    rmSync(join(dir, version), { recursive: true, force: true });
    await moveIntoPlace(staging, join(dir, version));
  } finally {
    rmSync(staging, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Keeps the version this process runs and the two newest ones. */
function prune(dir) {
  const keep = new Set([COLLECTOR_VERSION, ...preparedVersions(dir).slice(0, 2).map(({ version }) => version)]);
  for (const name of existsSync(dir) ? readdirSync(dir) : []) {
    try {
      const stale = isRelease(name) ? !keep.has(name)
        : name.startsWith('.staging-') && Date.now() - statSync(join(dir, name)).mtimeMs > STALE_STAGING_MS;
      if (stale) rmSync(join(dir, name), { recursive: true, force: true });
    } catch {
      // Best effort; tried again at the next check.
    }
  }
}

function reason(err) {
  const code = [err.cause?.code, err.code].find(value => typeof value === 'string');
  return code && !err.message.includes(code) ? `${err.message} (${code})` : err.message;
}

/** `{ result, version }` of one check. */
async function updateOnce({ dir, node }) {
  let version;
  try {
    let npm;
    try {
      npm = npmSettings();
    } catch (err) {
      throw problem('route', reason(err));
    }
    if (!npm.proxy && unfollowedProxy()) throw problem('route', 'a proxy is set that cannot be followed here');
    const registry = testRegistry() ?? npm.registry;
    const release = await latestRelease(registry, npm.proxy);
    const current = newestCli({ dir })?.version ?? COLLECTOR_VERSION;
    if (compareVersions(release.version, current) <= 0) return { result: 'current', version: current };
    version = release.version;
    if (!nodeSatisfies(release.node)) throw problem('node', `needs Node ${release.node}`);
    const tarball = await fetchTarball(release, registry, npm.proxy);
    try {
      await install(version, tarball, { dir, node });
    } catch (err) {
      throw err.result ? err : problem('install', reason(err));
    }
    log(`update check: ${version} is ready, the next sync uses it`);
    return { result: 'installed', version };
  } catch (err) {
    log(`update check: ${version ? `${version}: ` : ''}${reason(err)}`);
    return { result: err.result ?? 'network', version };
  }
}

/**
 * One check, unless it is switched off or was tried less than a day ago. `now`
 * asks although it was: the version the service synced with is gone, and it
 * does not sync with an older one. `node` is the Node a new version is tried
 * with, for a service whose own is gone.
 */
export async function checkForUpdate({ now = false, dir = daemonCliDir(), node = process.execPath } = {}) {
  if (!CHECKS_ENABLED || !autoUpdateOn()) return;
  const attemptAt = Date.now();
  if (!now && !checkDue({ attemptAt: readCheck(dir).attemptAt, now: attemptAt })) return;
  // Before anything is sent, so that a check which dies on the way is not
  // repeated every half hour. One that cannot be recorded is not made.
  if (!writeCheck({ attemptAt }, dir)) return;
  writeCheck({ attemptAt, ...await updateOnce({ dir, node }) }, dir);
  prune(dir);
}
