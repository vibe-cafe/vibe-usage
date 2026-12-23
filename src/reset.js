import { createInterface } from 'node:readline';
import { currentApiUrl, sameApiServer } from './api-url.js';
import { hostname as getHostname } from 'node:os';
import { loadConfig, patchConfig } from './config.js';
import { deleteAllData } from './api.js';
import { runSync } from './sync.js';
import { clearState, inspectStateIdentity, loadState, markStateReset, saveState, stateIdentity } from './state.js';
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

  // The question and the delete take a while. A desktop app that reset or
  // re-linked meanwhile must not get its new account deleted or uploaded to by
  // an answer given for the old one (#266).
  const stillLinked = latest => latest?.apiKey === config.apiKey
    && sameApiServer(currentApiUrl(latest.apiUrl), apiUrl);
  // The remedies name the scope: a plain `reset` after `reset --local` would
  // delete the whole account.
  const sameReset = `刚才的 ${hostOnly ? 'reset --local' : 'reset'} 命令`;
  const stopIfReplaced = () => {
    if (stillLinked(loadConfig())) return;
    console.error(failure(`等待确认期间配置被重置或换了账号，没有删除任何数据。请核对账号后，再运行一次${sameReset}。`));
    process.exit(1);
  };

  if (hostOnly) {
    const answer = await ask(`将删除当前机器（${currentHost}）的用量数据并从本地日志重新上传，继续? (y/N) `);
    if (answer.toLowerCase() !== 'y') {
      console.log(dim('已取消。'));
      return;
    }

    stopIfReplaced();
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

    stopIfReplaced();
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
  const latest = loadConfig();
  const replaced = !stillLinked(latest);
  const magpieStartAt = (replaced ? config : latest).magpieStartAt;
  const rebuildMagpie = magpieStartAt !== undefined || loadState(identity).rebuildMagpie === true;
  // Record the reset before the settings request. Even a killed resync
  // must leave the next ordinary run with empty hashes and a pending rebuild.
  // Progress an account linked meanwhile already saved is not touched: the
  // deleted account starts empty next to it anyway.
  const cleared = { buckets: {}, sessions: {}, ...(rebuildMagpie ? { rebuildMagpie: true } : {}) };
  if (!replaced || inspectStateIdentity(identity) !== 'mismatch') {
    if (rebuildMagpie) saveState(cleared, identity);
    else clearState();
    markStateReset();
  }
  if (replaced) {
    console.error(failure('删除期间配置被重置或换了账号，没有重新上传。'));
    console.error(`  已删除、还没有重新上传：原账号（API key ${config.apiKey.slice(0, 8)}...，${apiUrl}）${hostOnly ? `在当前机器（${currentHost}）` : ''}的云端数据。`);
    console.error(`  补传办法：重新链接原账号，下一次同步会从这台电脑的本地日志补传用量。没补全，或 Magpie 的模型名不对时，在原账号下再运行一次${sameReset}。`);
    process.exit(1);
  }
  // The Codex Ultrafast cut is not cleared here: it lives on the server, and
  // the delete above already rewound it (to "all history") in the same
  // transaction that removed the rows -- only when that delete succeeded.
  if (magpieStartAt !== undefined) patchConfig(config.apiKey, { magpieStartAt: undefined });

  console.log();
  console.log(dim('  从本地日志重新同步...'));
  // Handed over, not read back from the file: a background service that still
  // runs an older CLI may have written its copy of the old state there (#307).
  await resync({ uploadState: cleared });

  console.log();
  console.log(`${arrow('Dashboard')} ${link(`${apiUrl}/usage`)}`);
}
