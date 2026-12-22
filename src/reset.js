import { createInterface } from 'node:readline';
import { currentApiUrl } from './api-url.js';
import { hostname as getHostname } from 'node:os';
import { loadConfig, saveConfig } from './config.js';
import { deleteAllData } from './api.js';
import { runSync } from './sync.js';
import { clearState, loadState, saveState, stateIdentity } from './state.js';
import { success, failure, arrow, link, dim } from './output.js';

function prompt(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

// Nothing was sent: the proxy, the name lookup or the connection failed first.
const NOT_SENT_CODES = new Set(['EPROXYUNRESOLVED', 'EPROXY', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED']);

/**
 * Whether a delete that failed here may have gone through on the server: it
 * was sent and no answer came back (timeout, dropped connection, a gateway's
 * own 502 / 504). Any other status is the server's answer.
 */
function deleteMayHaveLanded(err) {
  if (err.statusCode) return err.statusCode === 502 || err.statusCode === 504;
  return !NOT_SENT_CODES.has(err.code);
}

/** Report a failed delete and exit 1. Upload state stays as it was. */
function exitDeleteFailed(err) {
  if (err.message === 'UNAUTHORIZED') {
    console.error(failure('API Key 无效，请运行 `npx @vibe-cafe/vibe-usage init` 重新配置。'));
  } else if (deleteMayHaveLanded(err)) {
    // state.json still says everything was uploaded, so ordinary syncs would
    // not send deleted history again; only another reset does (#264). No
    // command to copy: it would lose the caller's environment (VIBE_USAGE_DEV).
    console.error(failure(`没有收到删除结果，云端数据可能已经删除；请再运行一次刚才的 reset 命令，否则删掉的历史不会重新上传: ${err.message || err.code}`));
  } else {
    console.error(failure(`删除云端数据失败: ${err.message}`));
  }
  process.exit(1);
}

export async function runReset(args = [], deps = {}) {
  // Injectable for tests — the production defaults hit readline, the network,
  // and the real sync pipeline.
  const ask = deps.prompt ?? prompt;
  const deleteRemote = deps.deleteAllData ?? deleteAllData;
  const resync = deps.runSync ?? runSync;

  // --host was the original public spelling before --local replaced it.
  // Keep the old flag as an alias so existing reset scripts stay safe: losing
  // the filter would turn a host-only reset into a destructive account-wide
  // reset.
  const hostOnly = args.includes('--local') || args.includes('--host');
  const config = loadConfig();
  if (!config?.apiKey) {
    console.error(failure('尚未配置，请先运行 `npx @vibe-cafe/vibe-usage`。'));
    process.exit(1);
  }

  // Target the hostname persisted at init — the same one sync.js uploads
  // under. A fresh os.hostname() can have drifted since (macOS mDNS adds -2
  // suffixes), which would delete zero rows, or another machine's rows.
  const currentHost = config.hostname || getHostname().replace(/\.local$/, '');
  const apiUrl = currentApiUrl(config.apiUrl);

  if (hostOnly) {
    const answer = await ask(`将删除当前机器（${currentHost}）的用量数据并从本地日志重新上传，继续? (y/N) `);
    if (answer.toLowerCase() !== 'y') {
      console.log(dim('已取消。'));
      return;
    }

    console.log(dim(`  正在删除 ${currentHost} 的云端数据...`));
    try {
      const result = await deleteRemote(apiUrl, config.apiKey, { hostname: currentHost });
      console.log(success(`已删除 ${result.deleted} buckets · ${result.sessions ?? 0} sessions`));
    } catch (err) {
      exitDeleteFailed(err);
    }
  } else {
    const answer = await ask('将删除所有用量数据并从本地日志重新上传，继续? (y/N) ');
    if (answer.toLowerCase() !== 'y') {
      console.log(dim('已取消。'));
      return;
    }

    console.log(dim('  正在删除所有云端数据...'));
    try {
      const result = await deleteRemote(apiUrl, config.apiKey);
      console.log(success(`已删除 ${result.deleted} buckets · ${result.sessions ?? 0} sessions`));
    } catch (err) {
      exitDeleteFailed(err);
    }
  }

  // The remote rows are gone, so every local item must count as "changed" on
  // the re-sync below. Without this, sync.js's incremental diff matches every
  // item against state.json and uploads zero bytes — the deleted data would
  // never come back.
  const identity = stateIdentity({ apiUrl, apiKey: config.apiKey });
  const rebuildMagpie = config.magpieStartAt !== undefined || loadState(identity).rebuildMagpie === true;
  // Record the reset before the settings request. Even a killed resync
  // must leave the next ordinary run with empty hashes and a pending rebuild.
  if (rebuildMagpie) saveState({ rebuildMagpie: true }, identity);
  else clearState();
  // The Codex Ultrafast cut is not cleared here: it lives on the server, and
  // the delete above already rewound it (to "all history") in the same
  // transaction that removed the rows -- only when that delete succeeded.
  if (config.magpieStartAt !== undefined) {
    delete config.magpieStartAt;
    saveConfig(config);
  }

  console.log();
  console.log(dim('  从本地日志重新同步...'));
  await resync();

  console.log();
  console.log(`${arrow('Dashboard')} ${link(`${apiUrl}/usage`)}`);
}
