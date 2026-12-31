import { accessSync, closeSync, constants, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, isAbsolute, resolve } from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { setTimeout as delay } from 'node:timers/promises';
import { desktopAppOlderThan } from '../../client-meta.js';
import { quotaResult } from '../schema.js';
import {
  agyRequiresLogin, cleanupAllowanceMs, findRunningAntigravityServers, Interrupted, LoginRequired,
  rejectsDataDirFlag, runAntigravityCommand, TimedOut, withAntigravitySession,
} from './antigravity-process.js';
import {
  antigravityStatePath, loadAntigravityState, saveAntigravityState, unexpiredMeters,
} from './antigravity-state.js';

export { withAntigravitySession };

const QUOTA_PATH = '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary';
const MIN_PATH_MS = 3000;
const RUNNING_READ_MS = 4000;
const DESKTOP_READ_MS = 5000;
// /usage took 9.4 s on a healthy Windows machine (#292).
const AGY_READ_MS = 10000;

/** Fixed places to look for agy besides PATH. On Windows the official
 * installers (antigravity.google/cli/install.ps1 and install.cmd) put
 * `agy.exe` in `%LOCALAPPDATA%\agy\bin`, which reaches PATH only after
 * `agy install` edits the user environment, so a desktop app started before
 * that (autostart) never sees it on PATH. The Windows app's "detected" check
 * mirrors this list (`quota_product::antigravity_cli_paths`). */
export function antigravityInstallPaths(environment = process.env, home = homedir(), platform = process.platform) {
  const name = platform === 'win32' ? 'agy.exe' : 'agy';
  const localAppData = environment.LOCALAPPDATA?.trim();
  return [
    join(home, '.local', 'bin', name),
    ...(platform === 'darwin' ? ['/opt/homebrew/bin/agy', '/usr/local/bin/agy'] : []),
    ...(platform === 'win32' && localAppData ? [join(localAppData, 'agy', 'bin', name)] : []),
  ];
}

export function antigravityBinary(environment = process.env, home = homedir(), platform = process.platform) {
  const name = platform === 'win32' ? 'agy.exe' : 'agy';
  const override = environment.ANTIGRAVITY_CLI_PATH?.trim();
  const [userBin, ...installed] = antigravityInstallPaths(environment, home, platform);
  // PATH stays ahead of the installer default so an agy that works today keeps
  // being the one that runs.
  const candidates = override ? [override] : [
    userBin,
    ...(environment.PATH || '').split(platform === 'win32' ? ';' : delimiter)
      .filter(Boolean).map(root => join(root, name)),
    ...installed,
  ];
  return firstExecutable(candidates, platform);
}

function firstExecutable(candidates, platform) {
  return candidates.find(path => {
    if (!isAbsolute(path)) return false;
    try {
      accessSync(path, platform === 'win32' ? constants.F_OK : constants.X_OK);
      return statSync(path).isFile();
    } catch { return false; }
  });
}

export function antigravityDesktopPaths(environment = process.env, home = homedir(), platform = process.platform) {
  if (platform === 'darwin') return ['/Applications', join(home, 'Applications')]
    .map(root => join(root, 'Antigravity.app', 'Contents', 'Resources', 'bin', 'language_server'));
  const local = environment.LOCALAPPDATA?.trim();
  return platform === 'win32' && local
    ? [join(local, 'Programs', 'antigravity', 'resources', 'bin', 'language_server.exe')] : [];
}

function readVersion(text) {
  const version = typeof text === 'string' ? text.trim() : '';
  return /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,40})?$/.test(version) ? version : undefined;
}

/** `package.json`'s version from an Electron `app.asar` (Chromium pickle header, then the files). */
export function asarPackageVersion(path) {
  let fd;
  try {
    fd = openSync(path, 'r');
    const prefix = Buffer.alloc(16);
    if (readSync(fd, prefix, 0, 16, 0) !== 16 || prefix.readUInt32LE(0) !== 4) return undefined;
    const headerSize = prefix.readUInt32LE(4);
    const jsonSize = prefix.readUInt32LE(12);
    if (jsonSize > 16 * 1024 * 1024 || jsonSize > headerSize) return undefined;
    const json = Buffer.alloc(jsonSize);
    if (readSync(fd, json, 0, jsonSize, 16) !== jsonSize) return undefined;
    const entry = JSON.parse(json.toString('utf8'))?.files?.['package.json'];
    const offset = Number(entry?.offset);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(entry.size)
      || entry.size <= 0 || entry.size > 1024 * 1024 || entry.unpacked) return undefined;
    const body = Buffer.alloc(entry.size);
    if (readSync(fd, body, 0, entry.size, 8 + headerSize + offset) !== entry.size) return undefined;
    return readVersion(JSON.parse(body.toString('utf8'))?.version);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
}

/**
 * The installed desktop's real version, reported to Google when we start its
 * engine. Unknown means the engine is not started: no version is made up.
 */
export function desktopVersion(binary, platform = process.platform) {
  if (platform === 'darwin') {
    try {
      const plist = readFileSync(resolve(binary, '../../../Info.plist'), 'utf8');
      const match = /<key>CFBundleShortVersionString<\/key>\s*<string>\s*([^<]*?)\s*<\/string>/.exec(plist);
      return readVersion(match?.[1]);
    } catch { return undefined; }
  }
  if (platform === 'win32') {
    const resources = resolve(binary, '..', '..');
    try {
      return readVersion(JSON.parse(readFileSync(join(resources, 'app', 'package.json'), 'utf8'))?.version)
        ?? asarPackageVersion(join(resources, 'app.asar'));
    } catch {
      return asarPackageVersion(join(resources, 'app.asar'));
    }
  }
  return undefined;
}

// Older releases treat "/usage" as a billable prompt. Accept only an
// unambiguous release version from a successful --version invocation.
export function supportsAntigravityUsage(output) {
  const match = /^(?:(?:agy|antigravity(?: cli)?)(?: version)?\s+)?v?(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?(?:\+[\w.-]+)?$/i.exec(output.trim());
  if (!match) return false;
  const [major, minor, patch] = match.slice(1, 4).map(Number);
  if (major !== 1) return major > 1;
  if (minor !== 1) return minor > 1;
  return patch > 11 || (patch === 11 && !match[4]);
}

// The desktop engine's answer without a sign-in: HTTP 500, code "internal" (2.42.0, #296), and
// how long it must be the only one (questions are up to 2 s apart).
const SIGNED_OUT = /You are not logged into Antigravity\b/;
const SIGNED_OUT_MS = 4000;

const isGeminiGroup = group => Array.isArray(group?.buckets)
  && group.buckets.some(bucket => bucket?.bucketId === 'gemini-5h' || bucket?.bucketId === 'gemini-weekly');

/** The card shows one family's 5h/7d like every other product: Gemini, the
 * default models, or the first family when a response has no Gemini group.
 * Every group is still validated so a malformed response is never shown. */
export function parseAntigravityQuota(payload) {
  if (payload?.code && payload.code !== 'ok' && payload.code !== 0) throw new Error('Quota API error');
  const summary = payload?.response ?? payload?.summary ?? payload;
  if (!Array.isArray(summary?.groups)) throw new Error('Missing quota groups');
  const families = [];
  const seen = new Set();
  for (const group of summary.groups) {
    if (!Array.isArray(group.buckets)) throw new Error('Invalid quota group');
    const family = typeof group.displayName === 'string'
      ? group.displayName.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0,80) : 'Antigravity';
    const meters = [];
    for (const bucket of group.buckets) {
      if (bucket.disabled === true) continue;
      const fraction = bucket.remainingFraction ?? bucket.remaining?.remainingFraction
        ?? (bucket.remaining?.case === 'remainingFraction' ? bucket.remaining.value : undefined);
      // Omitted fraction is unknown, never an exhausted or unused allowance.
      if (fraction === undefined || fraction === null) continue;
      if (typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) {
        throw new Error('Invalid quota fraction');
      }
      const id = bucket.bucketId;
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(id) || seen.has(id)) {
        throw new Error('Invalid quota bucket identity');
      }
      seen.add(id);
      const weekly = bucket.window === 'weekly' || /weekly/i.test(id);
      const fiveHour = bucket.window === '5h' || /(?:^|-)5h$/.test(id);
      const reset = typeof bucket.resetTime === 'string' ? Date.parse(bucket.resetTime) : NaN;
      meters.push({ id, label: weekly ? '7d' : fiveHour ? '5h' : family, utilization: (1 - fraction) * 100,
        ...(Number.isFinite(reset) ? { resetsAt: new Date(reset).toISOString() } : {}),
        ...(weekly ? { windowSeconds: 604800 } : fiveHour ? { windowSeconds: 18000 } : {}) });
    }
    families.push({ gemini: isGeminiGroup(group), meters });
  }
  const shown = families.find(family => family.gemini) ?? families.find(family => family.meters.length);
  return (shown?.meters ?? [])
    .sort((a,b) => (a.windowSeconds || Infinity) - (b.windowSeconds || Infinity));
}

const USAGE_LOGIN_CODES = new Set(['UNAUTHENTICATED', 'UNAUTHORIZED', 'AUTH_ERROR', 'LOGIN_REQUIRED', 'NOT_LOGGED_IN']);

function parseUsage({ code, stdout, stderr }) {
  let payload;
  try { payload = JSON.parse(stdout); } catch { /* Errors may be plain text. */ }
  if (code !== 0 || payload?.status !== 'SUCCESS') {
    const codes = [payload?.status, payload?.code, payload?.error, payload?.error?.code];
    if (codes.some(value => typeof value === 'string' && USAGE_LOGIN_CODES.has(value.toUpperCase()))
      || agyRequiresLogin(stdout) || agyRequiresLogin(stderr)) throw new LoginRequired();
    throw new Error('Antigravity usage command failed');
  }
  if (payload.command?.name !== 'usage' || !payload.command.data?.groups?.length) throw new Error('Missing usage command data');
  const groups = payload.command.data.groups.map(group => ({
    displayName: group.name,
    buckets: group.buckets.map(bucket => ({ bucketId: bucket.id, disabled: bucket.disabled,
      window: bucket.window, remainingFraction: bucket.remaining_fraction, resetTime: bucket.reset_time })),
  }));
  const meters = parseAntigravityQuota({ groups });
  if (!meters.length) throw new Error('Missing usage windows');
  return meters;
}

export function requestAntigravityQuota({ port, token, timeoutMs = 2000, scheme = 'https' }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid local port');
  const transport = scheme === 'http' ? http : https;
  return new Promise((resolve, reject) => {
    // Hard-coded to loopback (the self-signed exception too). No remote URL or
    // redirect can receive this process-scoped CSRF token. A fresh agent, not
    // the global one: under NODE_USE_ENV_PROXY (which the Windows app sets)
    // Node 22.21+/24 sends even 127.0.0.1 through HTTPS_PROXY unless NO_PROXY
    // lists it, and the CLI's own tunnel replaces the global agents.
    const request = transport.request({ hostname: '127.0.0.1', port, path: QUOTA_PATH, method: 'POST',
      ...(scheme === 'http' ? { agent: new http.Agent() } : { rejectUnauthorized: false, agent: new https.Agent() }),
      headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1',
        'X-Codeium-Csrf-Token': token } }, response => {
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > 1024 * 1024) { request.destroy(new Error('Oversized quota response')); return; }
        chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => {
        try { resolve({ status: response.statusCode, payload: JSON.parse(Buffer.concat(chunks)) }); }
        catch {
          if (response.statusCode === 200) reject(new Error('Invalid quota response'));
          else resolve({ status: response.statusCode });
        }
      });
    });
    const timer = setTimeout(() => request.destroy(new TimedOut('Quota request timed out')), timeoutMs);
    request.once('close', () => clearTimeout(timer));
    request.once('error', reject);
    request.end('{}');
  });
}

function binaryKey(binary) {
  try {
    const stat = statSync(binary);
    return `${binary}\0${stat.size}\0${stat.mtimeMs}`;
  } catch { return undefined; }
}

const quota = (status, now, extra = {}) => quotaResult({ id: 'antigravity', status, fetchedAt: now, ...extra });
const UNAUTHORIZED = { message: 'Sign in to Antigravity and retry' };
const RETRY = { failureReason: 'programNoAnswer', message: 'Check the Antigravity connection and retry' };

/**
 * One read, in the order the maintainer set on 2026-11-24: the official
 * `agy -p /usage`, then a running desktop's own language server, and only
 * then a short-lived desktop engine of our own. Whatever the first ones could
 * not answer goes to the others while time is left. Returns the result plus
 * what the next read should know: agy's version check and `turn`, whose read
 * it is. `null`: agy first, with the desktop's share kept back. `'desktop'`:
 * the desktop first. `'agy'`: agy first with all the time there is.
 */
export async function readAntigravityQuota({
  environment = process.env, platform = process.platform, now = new Date(), timeoutMs = 20000,
  binary, desktop, turn = null, agyVersion = null,
  sessionImpl = withAntigravitySession, requestImpl = requestAntigravityQuota,
  commandImpl = runAntigravityCommand, discoverImpl = findRunningAntigravityServers,
} = {}) {
  // An interrupted read leaves the turn as it was.
  const outcome = { agyVersion, turn };
  const done = (status, extra) => ({ ...outcome, result: quota(status, now, extra) });
  // Both clients allow 30s, including up to 10s for the Windows launcher.
  // Earlier attempts' cleanup consumes this same clock. Keep the final cleanup
  // allowance even on a desktop-only installation.
  const cleanupMs = cleanupAllowanceMs(platform);
  const deadline = performance.now() + Math.min(timeoutMs, 20000) - cleanupMs;
  const remaining = () => Math.floor(deadline - performance.now());
  function optionsFor({ reserve = 0, minimum = MIN_PATH_MS, cap = Infinity } = {}) {
    const available = remaining() - reserve;
    if (available < minimum) throw new TimedOut();
    return { environment, platform, timeoutMs: Math.min(cap, available) };
  }
  // Only local process and socket tables; nothing is sent until the desktop is asked.
  let found;
  const running = Promise.resolve().then(() => discoverImpl({ platform })).catch(() => [])
    .then(servers => (found = servers));
  const version = desktop ? desktopVersion(desktop, platform) : undefined;
  // `outOfTime`: somebody was cut short, or got no time at all.
  let outOfTime = false, agyLogin = false;
  // `signedOut`: the engine has kept saying there is no sign-in, since `signedOutSince`.
  let desktopLogin = false, desktopTried = false, signedOut = false, signedOutSince = null;

  try {
    for (const ask of turn === 'desktop' ? [askDesktop, askAgy] : [askAgy, askDesktop]) {
      const meters = await ask();
      if (!meters) continue;
      // Once somebody ran out of time, the one that answers keeps its turn: a slow agy needs all
      // the time again, and while the desktop answers nobody waits for agy.
      if (turn || outOfTime) outcome.turn = ask === askAgy ? 'agy' : 'desktop';
      return done('ok', { meters });
    }
  } catch (error) {
    if (error instanceof Interrupted) return done('retryable_error', RETRY);
    throw error;
  }
  // Nobody answered. If all had their say, the next read is an ordinary one. If somebody ran out
  // of time, the other one goes first with the whole budget, so in turn each gets all there is.
  const desktopThere = version || found?.length;
  outcome.turn = !outOfTime ? null : turn !== 'desktop' && desktopThere ? 'desktop' : 'agy';
  // A desktop that asks for sign-in decides. Otherwise nobody may have been cut short, who could
  // still have the numbers. A desktop that merely failed means this was not a sign-in problem,
  // whatever agy said, and an agy that only failed may be signed in although our engine is not.
  if (desktopLogin || (!outOfTime && ((signedOut && (!binary || agyLogin)) || (agyLogin && !desktopTried)))) {
    return done('unauthorized', UNAUTHORIZED);
  }
  return done('retryable_error', RETRY);

  // The official, documented command.
  async function askAgy() {
    if (!binary) return undefined;
    // Time kept for the desktop, plus this step's own cleanup; none when this read is agy's, or
    // the desktop was asked already. A running desktop that was found keeps its share. The engine
    // keeps its own only while /usage still has what a slow machine needs; otherwise agy gets
    // everything, and if it does not answer the next read starts with the desktop.
    const reserveFor = () => {
      if (!desktop || turn) return 0;
      const engine = version ? DESKTOP_READ_MS : 0;
      if (found?.length) return RUNNING_READ_MS + engine + cleanupMs;
      return engine && remaining() - engine - cleanupMs >= AGY_READ_MS ? engine + cleanupMs : 0;
    };
    try {
      const key = binaryKey(binary);
      let supported = key && agyVersion?.binary === key ? agyVersion.supported : undefined;
      if (supported === undefined) {
        // Older releases treat "/usage" as a billable prompt.
        const version = await commandImpl(binary, ['--version'], optionsFor({ reserve: reserveFor(), cap: 2000 }));
        supported = version.code === 0 && supportsAntigravityUsage(version.stdout.trim() || version.stderr);
        if (version.code === 0 && key) outcome.agyVersion = { binary: key, supported };
      }
      if (!supported) return undefined;
      // The local scan usually finishes first on macOS (about 50 ms); a short wait lets a running
      // desktop keep its share. On Windows it takes about 2 s, and /usage does not wait for that.
      if (desktop && !turn && found === undefined) await Promise.race([running, delay(300, undefined, { ref: false })]);
      const options = optionsFor({ reserve: reserveFor() });
      const args = ['-p', '/usage', '--output-format', 'json'];
      // macOS: on a mirror without the user's skills (#229), unless this agy refused --gemini_dir before.
      let usage = await commandImpl(binary, args, { ...options, isolate: outcome.agyVersion?.dataDirFlag !== false });
      if (usage.isolated && rejectsDataDirFlag(usage)) {
        // An older agy stopped at the flag before doing anything; ask it the way we always have.
        if (outcome.agyVersion) outcome.agyVersion = { ...outcome.agyVersion, dataDirFlag: false };
        usage = await commandImpl(binary, args, { ...optionsFor({ reserve: reserveFor() }), isolate: false });
      }
      return parseUsage(usage);
    } catch (error) {
      if (error instanceof Interrupted) throw error;
      if (error instanceof LoginRequired) agyLogin = true;
      // A slow machine, an interactive login, which can wait a minute, or no time left to start.
      else if (error instanceof TimedOut) outOfTime = true;
      return undefined;
    }
  }

  async function askDesktop() {
    // A desktop the user already has open: its own loopback service, no new process.
    for (const server of await running) {
      for (const port of server.ports) {
        for (const scheme of ['https', 'http']) {
          // Nothing is launched here: once the engine cannot start any more, this
          // may use the time kept for a last cleanup.
          const left = remaining();
          const limit = Math.min(RUNNING_READ_MS,
            left < MIN_PATH_MS ? left + cleanupMs : left - (version ? DESKTOP_READ_MS : 0));
          if (limit < 1000) {
            outOfTime = true;
            break;
          }
          let response;
          desktopTried = true;
          try {
            response = await requestImpl({ port, token: server.token, scheme, timeoutMs: limit });
          } catch (error) {
            outOfTime ||= error instanceof TimedOut;
            continue; // Not this protocol on this port.
          }
          // Only the quota service's own answer means the account; another port
          // of the same process can refuse the token with a bare 401/403.
          if (response.payload?.code === 'unauthenticated') {
            desktopLogin = true;
            return undefined;
          }
          if (response.status === 200) {
            try {
              const meters = parseAntigravityQuota(response.payload);
              if (meters.length) return meters;
            } catch { /* Not a quota summary. */ }
          }
          break; // This port answered; it is not the quota service.
        }
      }
    }
    // Only when that did not work: the installed desktop engine, under its real version.
    if (!version) return undefined;
    try {
      const options = { ...optionsFor(), desktopVersion: version };
      desktopTried = true;
      return await sessionImpl(desktop, readMeters, options);
    } catch (error) {
      if (error instanceof Interrupted) throw error;
      if (error instanceof LoginRequired) desktopLogin = true;
      // An engine that is signed out as its time runs out has had its say.
      if (!(error instanceof TimedOut)) signedOut = false;
      else if (!signedOut) outOfTime = true;
      return undefined;
    }
  }

  async function readMeters(endpoint) {
    // An engine may say this before it has loaded the sign-in, so it counts only once it was the
    // answer to every question for a while. A question that is cut short has no answer.
    const since = signedOutSince;
    signedOut = false;
    signedOutSince = null;
    let response;
    try { response = await requestImpl(endpoint); } catch { return undefined; }
    if (SIGNED_OUT.test(response.payload?.message)) {
      signedOutSince = since ?? performance.now();
      signedOut = performance.now() - signedOutSince >= SIGNED_OUT_MS;
      // When agy is still to be asked, this makes room for it.
      if (signedOut && turn === 'desktop' && binary) throw new TimedOut();
    }
    if ([401, 403].includes(response.status) || response.payload?.code === 'unauthenticated') {
      throw new LoginRequired();
    }
    // An engine without this RPC cannot produce a later window. A service still
    // starting up (e.g. HTTP 503 or empty groups) keeps its full reading budget.
    if ([404, 405, 501].includes(response.status) || response.payload?.code === 'unimplemented') {
      throw new Error('Antigravity quota RPC unavailable');
    }
    if (response.status !== 200) return undefined;
    let meters;
    try { meters = parseAntigravityQuota(response.payload); } catch { return undefined; }
    if (meters.length) return meters;
    // The service can listen before its account and quota are ready.
  }
}

// Before 0.7.9 the Windows app asks every minute while its window is visible, which can be all day.
const POLLING_APP = { 'windows-app': '0.7.9' };
const POLLING_APP_INTERVAL_MS = 5 * 60 * 1000;
// One outage or one busy minute must not leave people on our own engine: the official agy comes first.
const DESKTOP_TURN_MS = 24 * 60 * 60 * 1000;

/**
 * Every call makes a real attempt (approved 2026-12-31): the desktop apps call
 * only when the user opens the panel or refreshes. A failed one answers with
 * the last good reading, marked `source: "cache"`, as far as its windows have
 * not reset. Only the app above gets its last answer back for 5 minutes.
 */
export async function fetchAntigravityQuota(options = {}) {
  const {
    environment = process.env, home = homedir(), platform = process.platform, now = new Date(),
    readImpl = readAntigravityQuota, statePath = antigravityStatePath(environment, home),
    egressGate = async () => null,
  } = options;
  const binary = antigravityBinary(environment, home, platform);
  const desktop = firstExecutable(antigravityDesktopPaths(environment, home, platform), platform);
  if (!binary && !desktop) return quota('missing_credentials', now, {
    failureReason: 'programNotFound', message: 'Install agy or Antigravity Desktop and sign in',
  });

  let state = loadAntigravityState(statePath);
  const lastReading = extra => {
    const meters = state.reading ? unexpiredMeters(state.reading, now) : [];
    return meters.length ? quota('ok', now, { meters, dataAsOf: state.reading.readAt, ...extra }) : null;
  };
  const failed = status => (status === 'unauthorized' ? quota(status, now, UNAUTHORIZED)
    : lastReading({ source: 'cache', failureReason: RETRY.failureReason }) ?? quota(status, now, RETRY));
  // A time in the future (the clock was set back) is long ago.
  const within = (time, ms) => {
    const age = now.getTime() - Date.parse(time);
    return age >= 0 && age < ms;
  };
  const polling = desktopAppOlderThan(POLLING_APP, environment);
  if (polling) {
    if (state.failedPoll && within(state.failedPoll.at, POLLING_APP_INTERVAL_MS)) return failed(state.failedPoll.status);
    const reading = state.reading && within(state.reading.readAt, POLLING_APP_INTERVAL_MS) && lastReading();
    if (reading) return reading;
  }

  // Every step below makes Google see the account. The route and egress check
  // (the network-privacy work, handed in by the registry) goes first.
  const gate = await egressGate();
  if (gate?.pauseReason) {
    return quota('unsupported', now, {
      message: gate.message, pauseReason: gate.pauseReason, egressRegion: gate.region,
    });
  }
  // In a terminal the gate may hand our own agy and engine the system proxy. A
  // desktop the user has open never got it from us (2.43.1 gives its own server
  // only environment variables), and its egress was not checked either: a
  // question of ours could go out direct, so it is not asked.
  const handed = gate?.environment ? { environment: gate.environment, discoverImpl: async () => [] } : { environment };

  // A new agy starts over, and the desktop's turn ends a day after its first answer. One it was
  // only handed has no time and waits for it, however long.
  const held = binary && state.agyVersion?.binary === binaryKey(binary)
    && (!state.turnSince || within(state.turnSince, DESKTOP_TURN_MS)) ? state.turn : null;
  const since = (held && state.turnSince) ?? now.toISOString();
  const { result, agyVersion, turn = null } = await readImpl({
    ...options, ...handed, platform, now, binary, desktop, turn: held, agyVersion: state.agyVersion,
  });
  // Another call may have finished meanwhile. Its reading, or its sign-in answer, stands: a failed
  // read never brings back what the record held before.
  state = loadAntigravityState(statePath);
  state.agyVersion = agyVersion ?? state.agyVersion;
  state.turn = turn;
  state.turnSince = turn === 'desktop' && result.status === 'ok' ? since : null;
  if (result.status === 'ok') state.reading = { readAt: now.toISOString(), meters: result.meters };
  // Signed out: the numbers may belong to an account that is gone.
  else if (result.status === 'unauthorized') state.reading = null;
  state.failedPoll = polling && result.status !== 'ok' ? { at: now.toISOString(), status: result.status } : null;
  saveAntigravityState(statePath, state);
  return result.status === 'ok' ? result : failed(result.status);
}
