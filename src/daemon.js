import { loadConfig } from './config.js';
import { runSync } from './sync.js';
import { failure, dim } from './output.js';
import { syncFailureFromError } from './sync-history.js';
import { systemProxyRoundProxied } from './system-route.js';

const INTERVAL = 30 * 60_000; // 30 minutes

// After a sync that failed because of the system proxy, try again after 1, 2
// and 5 minutes before going back to every 30 minutes (#261, approved by the
// maintainer 2026-12-16): at login the background service often starts before
// the proxy software does. Only for that: the route could not be worked out,
// or the server was reached through the system proxy and the connection
// failed. Reset by a sync that succeeds.
export const PROXY_RETRY_DELAYS_MS = Object.freeze([1, 2, 5].map(minutes => minutes * 60_000));

/** How long to wait after a failed sync: a short retry (`PROXY_RETRY_DELAYS_MS[quickRetries]`) or null. */
export function proxyRetryDelay(err, { quickRetries, proxied }) {
  if (quickRetries >= PROXY_RETRY_DELAYS_MS.length) return null;
  const { code } = syncFailureFromError(err);
  const proxyTrouble = code === 'proxy_unresolved' || (proxied && (code === 'network_failed' || code === 'settings_unavailable'));
  return proxyTrouble ? PROXY_RETRY_DELAYS_MS[quickRetries] : null;
}

function log(msg) {
  const ts = new Date().toLocaleTimeString('en-US', { hour12: false });
  process.stdout.write(dim(`[${ts}] ${msg}\n`));
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function runDaemon({ codexExtraHome } = {}) {
  const config = loadConfig();
  if (!config?.apiKey) {
    console.error(failure('尚未配置，请先运行 `npx @vibe-cafe/vibe-usage`。'));
    process.exit(1);
  }

  log('daemon started (sync every 30m, Ctrl+C to stop)');

  // Why we don't exit on the first 401: launchd KeepAlive / systemd
  // Restart=on-failure relaunch in ~10s, which used to turn a single bad/
  // revoked key into ~360 ingest-401s per hour per machine. Sleeping a full
  // INTERVAL between auth retries collapses that storm to the daemon's normal
  // 30m cadence; only after MAX_AUTH_FAILURES consecutive 401s do we hand
  // off to the supervisor, which by then can't relaunch fast enough to matter.
  const MAX_AUTH_FAILURES = 5;
  let consecutiveAuthFailures = 0;
  let quickRetries = 0;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    let delay = INTERVAL;
    try {
      await runSync({ throws: true, quiet: true, surface: 'daemon', codexExtraHome });
      consecutiveAuthFailures = 0;
      quickRetries = 0;
    } catch (err) {
      if (err.message === 'UNAUTHORIZED') {
        consecutiveAuthFailures++;
        if (consecutiveAuthFailures >= MAX_AUTH_FAILURES) {
          log(`API key invalid for ${MAX_AUTH_FAILURES} consecutive syncs, exiting.`);
          process.exit(1);
        }
        log(`API key invalid (attempt ${consecutiveAuthFailures}/${MAX_AUTH_FAILURES}), retrying in 30m.`);
      } else {
        log(`sync error: ${err.message}`);
      }
      const retry = proxyRetryDelay(err, { quickRetries, proxied: systemProxyRoundProxied() });
      if (retry !== null) {
        quickRetries += 1;
        delay = retry;
        log(`system proxy: retrying in ${retry / 60_000}m`);
      }
    }
    await sleep(delay);
  }
}
