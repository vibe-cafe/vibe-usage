import { loadConfig } from './config.js';
import { runSync } from './sync.js';
import { log } from './daemon-cli.js';
import { createLauncher, isAutoUpdatingService } from './daemon-launcher.js';
import { failure } from './output.js';
import { systemProxyRoundTrouble } from './system-route.js';

const INTERVAL = 30 * 60_000; // 30 minutes

// After a sync that failed because of the system proxy, try again after 1, 2
// and 5 minutes before going back to every 30 minutes (#261, approved by the
// maintainer 2026-12-16): at login the background service often starts before
// the proxy software does. Only for that -- the route to our server could not
// be worked out, or a tunnel through the system proxy failed during the sync
// (`systemProxyRoundTrouble()`), whatever the sync finally reported (a held
// Codex, a settings outage) -- not for a server error, and not when the server
// rejected the key. Reset by a sync that
// succeeds; after the three, every 30 minutes until one does.
export const PROXY_RETRY_DELAYS_MS = Object.freeze([1, 2, 5].map(minutes => minutes * 60_000));

/** The short retry after a failed sync (`PROXY_RETRY_DELAYS_MS[quickRetries]`), or null. */
export function proxyRetryDelay({ quickRetries, trouble }) {
  return trouble && quickRetries < PROXY_RETRY_DELAYS_MS.length ? PROXY_RETRY_DELAYS_MS[quickRetries] : null;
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
  const sync = () => runSync({ throws: true, quiet: true, surface: 'daemon', codexExtraHome });
  await daemonLoop(codexExtraHome === undefined && isAutoUpdatingService() ? createLauncher({ syncInProcess: sync }) : { sync });
}

/**
 * Sync, wait, repeat. `sync`, `sleep`, `trouble`, `log` and `exit` are the
 * test hooks (`trouble`: `systemProxyRoundTrouble()`).
 */
export async function daemonLoop({
  sync, sleep: wait = sleep, trouble = systemProxyRoundTrouble, log: write = log, exit = code => process.exit(code),
}) {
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
      await sync();
      consecutiveAuthFailures = 0;
      quickRetries = 0;
    } catch (err) {
      if (err.message === 'UNAUTHORIZED') {
        consecutiveAuthFailures++;
        if (consecutiveAuthFailures >= MAX_AUTH_FAILURES) {
          write(`API key invalid for ${MAX_AUTH_FAILURES} consecutive syncs, exiting.`);
          exit(1);
          return;
        }
        write(`API key invalid (attempt ${consecutiveAuthFailures}/${MAX_AUTH_FAILURES}), retrying in 30m.`);
      } else if (!err.logged) {
        write(`sync error: ${err.message}`);
      }
      // A rejected key is the server's answer, not the proxy's: 30 minutes,
      // as the line above says, even when a tunnel also failed this round.
      const retry = err.message === 'UNAUTHORIZED' ? null : proxyRetryDelay({ quickRetries, trouble: trouble() });
      if (retry !== null) {
        quickRetries += 1;
        delay = retry;
        write(`system proxy: retrying in ${retry / 60_000}m`);
      }
    }
    await wait(delay);
  }
}
