import https from 'node:https';
import http from 'node:http';
import { URL } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { serverRouteBlock } from './system-route.js';

const MAX_RETRIES = 3;
const INITIAL_DELAY = 1000;
// Always gzip: ingest bodies are repetitive JSON that compresses ~10:1, and
// the few-byte gzip header overhead on a tiny body is irrelevant next to
// guaranteeing no uncompressed request ever leaves the client.
const GZIP_MIN_BYTES = 0;

export function retryDelayMs(attempt, random = Math.random) {
  const ceiling = INITIAL_DELAY * 2 ** attempt;
  // Equal jitter keeps a real backoff floor while preventing every desktop
  // client from retrying a shared outage on the same 1s / 2s boundaries.
  return Math.round(ceiling / 2 + random() * ceiling / 2);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function ingest(apiUrl, apiKey, buckets, opts, sessions, activity) {
  // The empty completion marker uses the same route, but has no data to retry.
  const attempts = opts?.closeSync ? 1 : MAX_RETRIES;
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await _send(apiUrl, apiKey, buckets, opts, sessions, activity);
    } catch (err) {
      lastError = err;
      // Don't retry auth errors, client errors, or a route that cannot be worked out this round
      if (err.message === 'UNAUTHORIZED' || err.statusCode >= 400 && err.statusCode < 500 || err.code === 'EPROXYUNRESOLVED') {
        throw err;
      }
      if (attempt < attempts - 1) {
        // `opts.sleep` / `opts.random`: test hooks, like fetchSettings' `retry`.
        await (opts?.sleep ?? sleep)(retryDelayMs(attempt, opts?.random));
      }
    }
  }
  throw lastError;
}

export function encodeIngestBody(buckets, opts, sessions, activity) {
  const payload = { buckets };
  if (sessions?.length || opts?.closeSync) payload.sessions = sessions ?? [];
  if (activity && activity.length > 0) payload.activity = activity;
  if (opts?.client) payload.client = opts.client;
  if (opts?.windowGuard) payload.windowGuard = opts.windowGuard;
  const raw = Buffer.from(JSON.stringify(payload));
  const useGzip = raw.length >= GZIP_MIN_BYTES;
  return {
    body: useGzip ? gzipSync(raw) : raw,
    rawBytes: raw.length,
    useGzip,
  };
}

/**
 * Send one request and read its whole response body. Every request in this
 * file goes through here, on the module's default global agent: that is the
 * route env-proxy.js / proxy-tunnel.js set up for the user's proxy, so never
 * pass an `agent`.
 *
 * Settles exactly once. Besides the request's own error and idle timeout, a
 * connection that drops after the response headers and before the body is
 * complete settles too. Node reports that drop on the response, not on the
 * request, and emits it as 'error' only when the response has an error
 * listener; without one every request here stayed pending forever (#243).
 * What the drop means depends on the status the headers carried:
 *   - 2xx: the body was the answer, so the request failed; it rejects with
 *     code ECONNRESET (a network failure for the sync history and the
 *     retries).
 *   - anything else: the status was the answer already (a 401 means the key
 *     was refused, whatever followed), so it resolves with the part of the
 *     body that arrived and the caller maps the status as usual.
 * The body is kept as bytes and decoded once by the caller, so a multi-byte
 * character split across two chunks stays intact.
 *
 * @returns {Promise<{statusCode: number, headers: object, body: Buffer}>}
 */
function sendRequest(url, options, { timeoutMessage, write }) {
  return new Promise((resolve, reject) => {
    // The environment's proxy cannot be followed (#290), or the system
    // proxy's route for our server cannot be worked out this round (#261):
    // not sent, never direct.
    const blocked = serverRouteBlock(url);
    if (blocked) {
      reject(blocked);
      return;
    }
    const mod = url.protocol === 'https:' ? https : http;
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };

    const req = mod.request(url, options, (res) => {
      const chunks = [];
      const response = () => ({ statusCode: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
      const cut = (cause) => {
        if (res.statusCode >= 200 && res.statusCode < 300) settle(reject, responseInterrupted(cause));
        else settle(resolve, response());
      };
      res.on('data', (chunk) => { chunks.push(chunk); });
      res.on('end', () => settle(resolve, response()));
      res.on('error', cut);
      // 'close' follows 'end' on a complete body; before it, the body was cut.
      res.on('close', () => cut());
    });

    req.on('error', (err) => settle(reject, err));
    req.on('timeout', () => {
      req.destroy();
      settle(reject, new Error(timeoutMessage));
    });

    write(req);
  });
}

function responseInterrupted(cause) {
  const err = new Error('Connection closed before the response was complete');
  err.code = typeof cause?.code === 'string' ? cause.code : 'ECONNRESET';
  return err;
}

// Status and JSON mapping shared by ingest, delete and the device flow.
// `unauthorized`: a 401 becomes Error('UNAUTHORIZED'), which callers test for.
function jsonFromResponse({ statusCode, body }, { unauthorized = false } = {}) {
  const data = body.toString('utf8');
  if (unauthorized && statusCode === 401) {
    throw new Error('UNAUTHORIZED');
  }
  if (statusCode < 200 || statusCode >= 300) {
    const err = new Error(`HTTP ${statusCode}: ${data}`);
    err.statusCode = statusCode;
    throw err;
  }
  try {
    return JSON.parse(data);
  } catch {
    throw new Error(`Invalid JSON response: ${data}`);
  }
}

async function _send(apiUrl, apiKey, buckets, opts, sessions, activity) {
  const url = new URL('/api/usage/ingest', apiUrl);
  const { body, useGzip } = encodeIngestBody(buckets, opts, sessions, activity);
  const totalBytes = body.length;

  const headers = {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${apiKey}`,
    'Content-Length': totalBytes,
  };
  if (useGzip) headers['Content-Encoding'] = 'gzip';

  const res = await sendRequest(url, { method: 'POST', timeout: 60_000, headers }, {
    timeoutMessage: 'Request timed out (60s)',
    write: (req) => {
      // Write body in chunks to report upload progress
      const CHUNK = 16 * 1024;
      let sent = 0;

      function writeNext() {
        let ok = true;
        while (ok && sent < totalBytes) {
          const slice = body.subarray(sent, sent + CHUNK);
          sent += slice.length;
          if (opts?.onProgress) opts.onProgress(sent, totalBytes);
          ok = req.write(slice);
        }
        if (sent < totalBytes) {
          req.once('drain', writeNext);
        } else {
          req.end();
        }
      }

      writeNext();
    },
  });
  // A legacy write refused at a registered cut is a partial response.
  // Other tools, sessions, activity and guarded writes can all have landed.
  if ([400, 409, 413].includes(res.statusCode)) {
    let reply;
    try { reply = JSON.parse(res.body.toString()); } catch { /* ordinary HTTP error */ }
    if (res.statusCode === 409 && reply?.code === 'window_guard_required'
      && Number.isSafeInteger(reply.refused?.buckets) && reply.refused.buckets > 0 && reply.refused.buckets <= buckets.length
      && Number.isSafeInteger(reply.ingested) && reply.ingested >= 0) return reply;
    if (opts?.windowGuard) {
      const code = res.statusCode === 413 ? 'window_too_large'
        : res.statusCode === 409 && reply?.code === 'unsupported_window_guard_version'
          ? 'unsupported_window_guard_version' : 'invalid_window_guard';
      throw Object.assign(new Error(code), { statusCode: res.statusCode, guardCode: code });
    }
  }
  if (opts?.windowGuard && res.statusCode !== 401) {
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw Object.assign(new Error('HTTP ' + res.statusCode), { statusCode: res.statusCode });
    }
    // The server response is untrusted. Never echo it in the guard warning.
    let reply;
    try { reply = JSON.parse(res.body.toString()); } catch { /* handled below */ }
    if (!reply || typeof reply !== 'object' || Array.isArray(reply)) {
      throw Object.assign(new Error('Invalid JSON response'), { guardCode: 'invalid_receipt' });
    }
    return reply;
  }
  return jsonFromResponse(res, { unauthorized: true });
}

/**
 * DELETE usage data for the authenticated user.
 * @param {string} apiUrl
 * @param {string} apiKey
 * @param {{hostname?: string}} [opts]
 * @returns {Promise<{deleted: number}>}
 */
export async function deleteAllData(apiUrl, apiKey, opts) {
  const url = new URL('/api/usage/ingest', apiUrl);
  if (opts?.hostname) url.searchParams.set('hostname', opts.hostname);

  const res = await sendRequest(url, {
    method: 'DELETE',
    timeout: 60_000,
    headers: {
      'Authorization': `Bearer ${apiKey}`,
    },
  }, {
    timeoutMessage: 'Request timed out (60s)',
    write: (req) => req.end(),
  });
  return jsonFromResponse(res, { unauthorized: true });
}

/**
 * Start a device authorization flow.
 * Returns the deviceCode (for polling) + userCode + URLs (for the user).
 */
export function requestDeviceCode(apiUrl, { clientName, hostname }) {
  return _jsonRequest(apiUrl, '/api/usage/device/code', 'POST', { clientName, hostname }, 10_000);
}

/**
 * One poll iteration. Resolves with one of:
 *   { apiKey, apiUrl }                 — approved, key delivered
 *   { error: 'authorization_pending' } — keep polling
 *   { error: 'access_denied' }         — user pressed deny
 *   { error: 'expired_token' }         — code expired or already consumed
 *   { error: 'invalid_grant' | ... }   — unrecoverable
 * Rejects only on network/server errors.
 */
export function pollDeviceCode(apiUrl, deviceCode) {
  return _jsonRequest(apiUrl, '/api/usage/device/poll', 'POST', { deviceCode }, 15_000);
}

/**
 * Register this machine's Codex Ultrafast cut (see codex-ultrafast.js). The
 * server keeps the first registration and answers with the cut in force, so a
 * repeated or concurrent call is harmless. One attempt, no retry: a failure
 * only means this sync uploads the merged format once more.
 * @returns {Promise<{startAt: string, created: boolean}>}
 */
export function registerCodexUltrafastStart(apiUrl, apiKey, { hostname, proposedStartAt, client }) {
  return _jsonRequest(
    apiUrl, '/api/usage/codex-ultrafast-start', 'POST', { hostname, proposedStartAt, client }, 15_000,
    { Authorization: `Bearer ${apiKey}` },
  );
}

async function _jsonRequest(apiUrl, path, method, body, timeoutMs, headers = {}) {
  const url = new URL(path, apiUrl);
  const raw = Buffer.from(JSON.stringify(body));

  const res = await sendRequest(url, {
    method,
    timeout: timeoutMs,
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': raw.length,
      ...headers,
    },
  }, {
    timeoutMessage: `Request timed out (${timeoutMs}ms)`,
    write: (req) => {
      req.write(raw);
      req.end();
    },
  });
  return jsonFromResponse(res);
}

/**
 * Authenticated GET returning parsed JSON. Shared by summary and settings so
 * callers don't hand-roll their own https request + error mapping.
 * - 401 → Error('UNAUTHORIZED') with statusCode 401
 * - other non-2xx / timeout / bad JSON → Error with statusCode
 * @param {string} apiUrl
 * @param {string} apiKey
 * @param {string} path
 * @param {{timeoutMs?: number}} [opts]
 * @returns {Promise<any>}
 */
export async function getJson(apiUrl, apiKey, path, { timeoutMs = 15_000 } = {}) {
  const url = new URL(path, apiUrl);

  const res = await sendRequest(url, {
    method: 'GET',
    timeout: timeoutMs,
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Accept-Encoding': 'gzip',
    },
  }, {
    timeoutMessage: `Request timed out (${timeoutMs}ms)`,
    write: (req) => req.end(),
  });

  // The status decides before the body is decoded: an error body may have
  // been cut off mid-stream (see sendRequest), and a gzip stream cut short
  // does not decode, but the status is still the server's answer.
  if (res.statusCode === 401) {
    const err = new Error('UNAUTHORIZED');
    err.statusCode = 401;
    throw err;
  }
  const ok = res.statusCode >= 200 && res.statusCode < 300;
  const encodings = String(res.headers['content-encoding'] ?? '')
    .toLowerCase()
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  let data;
  try {
    data = (encodings.includes('gzip') && res.body.length > 0 ? gunzipSync(res.body) : res.body).toString('utf8');
  } catch {
    if (ok) throw new Error('Invalid gzip response');
    data = '';
  }
  if (!ok) {
    const err = new Error(`HTTP ${res.statusCode}: ${data.slice(0, 200)}`);
    err.statusCode = res.statusCode;
    throw err;
  }
  try {
    return JSON.parse(data);
  } catch {
    throw new Error('Invalid JSON response');
  }
}

/**
 * Which vibecafe account this API key is bound to.
 *
 * Exists because a key minted against the wrong account is otherwise invisible
 * from the client side: ingest and this endpoint both answer 200 for it, so the
 * user sees a healthy CLI and a healthy desktop app while their uploads pile up
 * on an account they never look at. Ask the backend whose data it is and say so.
 *
 * Returns null when the backend is too old to send `account`, or on any
 * transient failure — identity is a nicety, never a reason to fail a command.
 * UNAUTHORIZED still propagates: that one the caller must not swallow.
 *
 * @param {string} apiUrl
 * @param {string} apiKey
 * @returns {Promise<{handle: string, name: string | null} | null>}
 */
export async function fetchAccount(apiUrl, apiKey) {
  let data;
  try {
    // bucketsOnly keeps the response to the aggregate we throw away; days=1
    // keeps the window (and the scan) small.
    data = await getJson(apiUrl, apiKey, '/api/usage?days=1&bucketsOnly=true', { timeoutMs: 10_000 });
  } catch (err) {
    // A route the user's proxy cannot give (#261, #290) is said, not hidden.
    if (err.message === 'UNAUTHORIZED' || err.code === 'EPROXYUNRESOLVED') throw err;
    return null;
  }
  const account = data?.account;
  if (account && typeof account.handle === 'string') {
    return { handle: account.handle, name: account.name ?? null };
  }
  return null;
}

/**
 * GET user settings from the vibecafe API.
 * Returns null after transient failures are exhausted. A 401 remains distinct
 * so callers can surface invalid credentials instead of calling it an outage.
 * @param {string} apiUrl
 * @param {string} apiKey
 * @returns {Promise<{uploadProject: boolean} | null>}
 */
export async function fetchSettings(apiUrl, apiKey, retry = {}) {
  const wait = retry.sleep ?? sleep;
  const random = retry.random ?? Math.random;

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      return await fetchSettingsOnce(apiUrl, apiKey, retry.hostname);
    } catch (err) {
      if (err.message === 'UNAUTHORIZED' || err.code === 'EPROXYUNRESOLVED') throw err;
      // Retrying a permanent client response cannot make it valid. 429 is the
      // exception: it is transient load shedding and benefits from backoff.
      if (err.statusCode >= 400 && err.statusCode < 500 && err.statusCode !== 429) {
        return null;
      }
      if (attempt < MAX_RETRIES - 1) {
        await wait(retryDelayMs(attempt, random));
      }
    }
  }
  return null;
}

// Naming the upload hostname makes the server add that machine's Codex
// Ultrafast cut (`codexUltrafast: { startAt }`) to the same response, so the
// cut costs no extra request per sync. Servers that predate it ignore the
// parameter.
async function fetchSettingsOnce(apiUrl, apiKey, hostname) {
  const path = hostname
    ? `/api/usage/settings?hostname=${encodeURIComponent(hostname)}&windowGuard=1`
    : '/api/usage/settings';
  const settings = await getJson(apiUrl, apiKey, path, { timeoutMs: 10_000 });
  if (typeof settings?.uploadProject !== 'boolean') {
    throw new Error('Invalid settings response');
  }
  return settings;
}
