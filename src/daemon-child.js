// The commands the npx-mode background service starts for itself
// (daemon-launcher.js), not listed in the help:
//   daemon run-once            one sync, its outcome sent to the service
//   daemon run-once --probe    can this version start here? No config, no network, no files
//   daemon check-update [--now]  look for a newer release and prepare it
// A service started by an older release calls them, so their names, arguments
// and the message below never change; see "npx launcher mode" in AGENTS.md.
import { COLLECTOR_VERSION } from './client-meta.js';
import { DAEMON_PROTOCOL, log, syncReport } from './daemon-cli.js';
import { failure } from './output.js';
import { systemProxyRoundTrouble } from './system-route.js';

async function probe() {
  await import('./sync.js');
  await import('./daemon-update.js');
  console.log(JSON.stringify({ protocol: DAEMON_PROTOCOL, version: COLLECTOR_VERSION }));
}

/** One sync, worded in the log as the service has always worded it; a rejected key is counted and logged by the service. */
async function syncOnce() {
  let result = 'ok';
  try {
    const { runSync } = await import('./sync.js');
    await runSync({ throws: true, quiet: true, surface: 'daemon' });
  } catch (err) {
    result = err.message === 'UNAUTHORIZED' ? 'unauthorized' : 'failed';
    if (result === 'failed') log(`sync error: ${err.message}`);
  }
  await new Promise(resolve => process.send(syncReport(result, systemProxyRoundTrouble()), resolve));
  return result === 'ok' ? 0 : 1;
}

export async function runDaemonChild([command, ...flags]) {
  if (command === 'run-once' && flags.includes('--probe')) {
    await probe();
    return;
  }
  if (!process.send) {
    console.error(failure('这条命令由后台服务自己调用，不用手动运行。'));
    process.exit(1);
  }
  // The service is gone (stopped, restarted, uninstalled, killed): stop at
  // once, or two syncs could run side by side.
  process.on('disconnect', () => process.exit(1));
  if (!process.connected) process.exit(1);
  let code = 0;
  if (command === 'run-once') {
    code = await syncOnce();
  } else {
    const { checkForUpdate } = await import('./daemon-update.js');
    await checkForUpdate({ now: flags.includes('--now') });
  }
  // The listener above keeps the channel, and with it this process, open.
  process.exit(code);
}
