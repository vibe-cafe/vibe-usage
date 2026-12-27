import { loadConfig, saveConfig, getConfigPath } from './config.js';
import { currentApiUrl } from './api-url.js';
import { detectInstalledTools, hasTraeIdeData, TOOLS, TRAE_IDE_NOTICE } from './tools.js';
import { existsSync } from 'node:fs';
import { validateExtraCodexHome } from './codex-roots.js';
import {
  EXTRA_ROOT_SOURCES,
  extraRootList,
  normalizeExtraRoot,
  validateExtraRoot,
} from './extra-roots.js';
import { dim as dimText, failure, hint, smallHeader, warn } from './output.js';
import { inspectStateIdentity, loadState, stateIdentity } from './state.js';
import { fetchAccount } from './api.js';
import { COLLECTOR_VERSION } from './client-meta.js';
import { kikiStartTime } from './kiki-migration.js';
import { magpieStartTime } from './magpie-migration.js';
import { cursorCoversGrok, ENCRYPTED_TOKEN_NOTICE, localCursorTokenEncrypted, recentAppRecord } from './parsers/cursor.js';
import { KIRO_CREDITS_NOTICE, kiroOnCredits } from './parsers/kiro.js';
import { setupEnvProxy } from './env-proxy.js';
import { setupSystemProxy } from './system-route.js';
import { cursorLoginStatusLine, readStoredCursorLogin, setProvidedCursorLogin } from './cursor-login.js';
import { readSyncHistory, retainedHistorySummary, windowSummary } from './sync-history.js';

function printSmallHeader() {
  console.log();
  console.log(smallHeader());
  console.log();
}

/**
 * Per-source counts of everything `state.json` records as uploaded. Keys are
 * `${source}|…` (see state.js), so the source is the first segment.
 */
function uploadedItemCounts(state) {
  const countBySource = keys => {
    const counts = new Map();
    for (const key of keys) {
      const source = key.split('|')[0];
      counts.set(source, (counts.get(source) || 0) + 1);
    }
    return counts;
  };
  return {
    buckets: countBySource(Object.keys(state.buckets || {})),
    sessions: countBySource(Object.keys(state.sessions || {})),
  };
}

function grokUsesCursor(config, cursorInfo) {
  // Status counts all saved uploads, but only this target's Cursor account
  // affects the next sync. A new target can still have a local sign-in.
  if (cursorInfo?.account && config?.apiKey) {
    const identity = stateIdentity({ apiUrl: currentApiUrl(config.apiUrl), apiKey: config.apiKey });
    if (inspectStateIdentity(identity) === 'mismatch') cursorInfo = undefined;
  }
  return cursorCoversGrok(cursorInfo, extraRootList(config?.extraRoots?.grok), { requireLedger: true });
}

async function showStatus() {
  const config = loadConfig();
  console.log('\nvibe-usage status\n');

  if (!config?.apiKey) {
    console.log('  Config: not configured');
    console.log(`  Run \`npx @vibe-cafe/vibe-usage\` to set up.\n`);
  } else {
    console.log(`  Config: ${getConfigPath()}`);
    console.log(`  API key: ${config.apiKey.slice(0, 8)}...`);
    console.log(`  API URL: ${currentApiUrl(config.apiUrl)}`);
    // 数据算在谁名下,是这里最该回答、以前偏偏答不出的一件事。
    await printBoundAccount(currentApiUrl(config.apiUrl), config.apiKey);
    // The newest sync had no route to the server by the user's proxy settings
    // (#261, #290): say so, it is why nothing new arrived.
    const { entries } = readSyncHistory();
    for (const { id, name } of TOOLS) {
      const last = entries.find(e => e.tools[id] || (e.parsed && !e.pending.includes(id)));
      const stats = last?.tools[id]?.windowGuard;
      const retained = retainedHistorySummary(stats);
      if (retained) console.log(dimText(`  ${name} · ${retained}`));
      const summary = windowSummary(stats);
      if (summary) console.log(warn('  ' + id + ' ' + summary));
    }
    if (entries[0]?.failure?.code === 'proxy_unresolved') {
      console.log(warn('最近一次同步: 按代理设置找不到发往服务器的线路，本次未上传（下次自动重试；可在终端把 HTTPS_PROXY 和 HTTP_PROXY 都设成 http:// 代理地址）'));
    }
    if (config.codexExtraHome) {
      console.log(`  Extra Codex Home: ${config.codexExtraHome}`);
    }
    for (const source of EXTRA_ROOT_SOURCES) {
      for (const root of extraRootList(config.extraRoots?.[source])) {
        console.log(`  Extra ${source} Root: ${root}`);
      }
    }
  }

  console.log('\n  Detected tools:');
  const toolOptions = {
    codexExtraHome: config?.codexExtraHome,
    extraRoots: config?.extraRoots,
  };
  const detected = detectInstalledTools(toolOptions);
  if (detected.length === 0) {
    console.log('    (none)');
  } else {
    // "installed" alone cannot separate "syncing fine" from "never uploaded":
    // a tool whose data dir exists but whose buckets never reached the server
    // reads exactly like a healthy one, which is how a stale bundled CLI stayed
    // invisible (issue #100). state.json is the only local record of what was
    // actually uploaded, so count it per source.
    const state = loadState();
    const uploaded = uploadedItemCounts(state);
    const cursorInfo = state.parserMeta?.cursor;
    for (const tool of detected) {
      const buckets = uploaded.buckets.get(tool.id) || 0;
      const sessions = uploaded.sessions.get(tool.id) || 0;
      const grokOnCursor = tool.id === 'grok' && grokUsesCursor(config, cursorInfo);
      if (buckets || sessions) {
        console.log(`    ${tool.name}  ·  已上传 ${buckets} buckets / ${sessions} sessions`);
      } else {
        console.log(`    ${tool.name}  ·  尚未上传过数据`);
        if (!grokOnCursor) console.log(dimText('       本机检测到数据，但本地没有这条工具的上传记录：运行 `npx @vibe-cafe/vibe-usage` 同步'));
      }
      if (grokOnCursor) console.log(dimText('       Grok 2.x 的用量由 Cursor 账单计入'));
      if (tool.id === 'cursor' && cursorInfo) {
        const detail = [];
        if (cursorInfo.account) detail.push(`账号 ${cursorInfo.account}`);
        if (cursorInfo.latestEventAt) {
          detail.push(`最新事件 ${String(cursorInfo.latestEventAt).slice(0, 16).replace('T', ' ')}Z`);
        }
        if (Number.isFinite(cursorInfo.events)) detail.push(`本次读到 ${cursorInfo.events} 个事件`);
        if (detail.length > 0) console.log(dimText(`       ${detail.join(' · ')}`));
        const backfillBefore = cursorInfo.backfill?.before;
        if (typeof backfillBefore === 'string') {
          console.log(dimText(`       历史补到 ${backfillBefore.slice(0, 10)}（每次同步继续往前补）`));
        }
        const latest = Date.parse(cursorInfo.latestEventAt);
        if (Number.isFinite(latest) && Date.now() - latest > 48 * 60 * 60 * 1000) {
          // An encrypted token (issue #144) also stops new events, and then
          // checking the account is the wrong advice. Read only here, through
          // the parser's own read; only a yes/no comes back.
          // With a Vibe Usage sign-in (stored, or a desktop app's own) the
          // local token is not used, so neither its encryption nor Cursor's
          // account is the suspect.
          const signedIn = Boolean(readStoredCursorLogin()?.credential || recentAppRecord(cursorInfo));
          // Nor is it when the newest sync that ran Cursor paused it for a
          // proxy it cannot follow (a PAC system proxy, #218).
          const lastCursorSync = readSyncHistory().entries.find(entry => entry.tools?.cursor)?.tools.cursor;
          console.log(dimText(lastCursorSync?.warnings?.proxy_unsupported
            ? '       Cursor 最近一次同步因代理设置暂停（原因见同步时的提示），所以没有新事件；可在终端设置 HTTPS_PROXY，或交给桌面 App 同步'
            : signedIn
              ? '       已超过 48 小时没有新的 Cursor 事件；如最近用过 Cursor，请确认在 Vibe Usage 里登录的 Cursor 是这个账号'
              : localCursorTokenEncrypted()
                ? `       ${ENCRYPTED_TOKEN_NOTICE}`
                : '       已超过 48 小时没有新的 Cursor 事件；如最近用过 Cursor，请确认 Cursor 登录的是这个账号'));
        }
      }
      if (tool.id === 'kiro') {
        if (kiroOnCredits(Object.keys(state.buckets))) console.log(dimText(`       ${KIRO_CREDITS_NOTICE}`));
        // Printed by `sync` only when it starts (#294), so keep it findable here.
        const { withheld } = state.parserMeta?.kiro ?? {};
        if (withheld) console.log(dimText(`       ${withheld}`));
      }
      if (tool.id === 'cursor') {
        // The separate sign-in kept by the CLI (never the token itself).
        const line = cursorLoginStatusLine();
        if (line) console.log(dimText(`       ${line}`));
      }
    }
  }
  if (hasTraeIdeData()) console.log(dimText(`    Trae IDE  ·  ${TRAE_IDE_NOTICE}`));
  console.log();

  console.log('  All supported tools:');
  for (const tool of TOOLS) {
    const installed = (tool.detectDataDirs
      ? tool.detectDataDirs(toolOptions).length > 0
      : existsSync(tool.dataDir)) ? 'installed' : 'not found';
    console.log(`    ${tool.name}: ${installed}`);
  }
  console.log();
}

/**
 * Print the account this key uploads to. Never throws: an offline machine or an
 * older backend just means we cannot name the account, which must not make
 * `status` fail — but a revoked/invalid key is worth saying out loud.
 */
async function printBoundAccount(apiUrl, apiKey) {
  try {
    const account = await fetchAccount(apiUrl, apiKey);
    if (account) {
      const label = account.name ? `@${account.handle}(${account.name})` : `@${account.handle}`;
      console.log(`  账号: ${label}`);
      console.log(dimText(`        数据都记在这个账号名下,不是它就换个账号重新 init`));
    } else {
      console.log(dimText('  账号: 服务端未返回(后端版本较旧或网络异常)'));
    }
  } catch (err) {
    if (err.message === 'UNAUTHORIZED') {
      console.log(warn('账号: Key 已失效,请重新运行 `npx @vibe-cafe/vibe-usage init`'));
      return;
    }
    if (err.code === 'EPROXYUNRESOLVED') {
      console.log(warn(`账号: ${err.message}`));
      return;
    }
    console.log(dimText('  账号: 读取失败'));
  }
}

const VALID_CONFIG_KEYS = ['apiKey', 'apiUrl', 'hostname', 'codexExtraHome', 'kikiStartAt', 'magpieStartAt'];

function handleConfig(args) {
  const sub = args[0];

  switch (sub) {
    case 'get': {
      const key = args[1];
      if (!key) {
        console.error('Usage: vibe-usage config get <key>');
        process.exit(1);
      }
      const config = loadConfig();
      if (!config || !(key in config)) {
        // Output nothing — caller checks exit code or empty output
        process.exit(0);
      }
      // Output raw value (no formatting) for machine parsing
      console.log(config[key] ?? '');
      break;
    }
    case 'set': {
      const key = args[1];
      let value = args[2];
      if (!key || value === undefined) {
        console.error('Usage: vibe-usage config set <key> <value>');
        process.exit(1);
      }
      if (!VALID_CONFIG_KEYS.includes(key)) {
        console.error(`Unknown config key: ${key}`);
        console.error(`Valid keys: ${VALID_CONFIG_KEYS.join(', ')}`);
        process.exit(1);
      }
      if (key === 'codexExtraHome' && value !== '') {
        const validation = validateExtraCodexHome(value);
        if (!validation.ok) {
          console.error(failure(`额外 Codex Home 无效，需要包含 sessions/ 或 archived_sessions/: ${validation.path}`));
          process.exit(1);
        }
        value = validation.path;
      }
      const config = loadConfig() || {};
      if (key === 'magpieStartAt') {
        try {
          const time = magpieStartTime(value);
          if (value !== 'none' && config.magpieStartAt !== undefined
            && magpieStartTime(config.magpieStartAt) !== time) {
            throw new Error('已保存的 Magpie 切点不能直接更改；如需重建这台电脑的历史，请先 `npx @vibe-cafe/vibe-usage reset --local`（只删这台电脑的云端数据并按本机日志重传）。');
          }
          value = value === 'none' ? 'none' : new Date(time).toISOString();
          if (value === 'none') console.error(warn('Magpie 将对全部历史还原模型；仅适合确认这台机器从未按原名上传过的人，否则可能双计。'));
        } catch (err) {
          console.error(failure(err.message));
          process.exit(1);
        }
      }
      if (key === 'kikiStartAt') {
        // `none` is the documented escape hatch for a user who asserts no
        // compatibility collector ever ran. It clears the cut (deleting the
        // key so nothing ever stores or prints the literal) and is allowed at
        // any time, unlike changing to a different time once `kiki|` state
        // exists — otherwise a user who set a cut could never back it out.
        if (value === 'none') {
          if ('kikiStartAt' in config) delete config.kikiStartAt;
          saveConfig(config);
          console.log(warn('已清除 Kiki 切点：早于原切点的 Kiki 历史现在会作为 kiki 上传。若实际上运行过把 Kiki 记为 kimi-code 的兼容采集器，这会与原记录双计，请自行确认。'));
          break;
        }
        try {
          const time = kikiStartTime(value);
          const state = loadState();
          const hasKikiState = [...Object.keys(state.buckets), ...Object.keys(state.sessions)].some(key => key.startsWith('kiki|'));
          if (hasKikiState && kikiStartTime(config.kikiStartAt) !== time) {
            throw new Error('已保存的 Kiki 切点不能直接更改；请先与服务端维护者协调历史迁移。');
          }
          value = new Date(time).toISOString();
        } catch (err) {
          console.error(failure(err.message));
          process.exit(1);
        }
      }
      config[key] = value;
      saveConfig(config);
      break;
    }
    case 'show': {
      const config = loadConfig();
      if (!config) {
        console.log('{}');
      } else {
        console.log(JSON.stringify(config, null, 2));
      }
      break;
    }
    case 'add-root': {
      const source = args[1];
      const value = args[2];
      if (!source || value === undefined) {
        console.error(`Usage: vibe-usage config add-root <${EXTRA_ROOT_SOURCES.join('|')}> <path>`);
        process.exit(1);
      }
      const validation = validateExtraRoot(source, value);
      if (!validation.ok) {
        console.error(failure(`额外 ${source} 根目录无效（${validation.reason}）: ${validation.path}`));
        process.exit(1);
      }
      const config = loadConfig() || {};
      if (!config.extraRoots || typeof config.extraRoots !== 'object' || Array.isArray(config.extraRoots)) {
        config.extraRoots = {};
      }
      const roots = extraRootList(config.extraRoots[source]);
      config.extraRoots[source] = [...new Set([...roots, validation.path])];
      saveConfig(config);
      break;
    }
    case 'remove-root': {
      const source = args[1];
      const value = args[2];
      if (!EXTRA_ROOT_SOURCES.includes(source) || value === undefined) {
        console.error(`Usage: vibe-usage config remove-root <${EXTRA_ROOT_SOURCES.join('|')}> <path>`);
        process.exit(1);
      }
      const config = loadConfig() || {};
      const path = normalizeExtraRoot(value);
      const roots = extraRootList(config.extraRoots?.[source])
        .filter(root => normalizeExtraRoot(root) !== path);
      if (config.extraRoots && typeof config.extraRoots === 'object' && !Array.isArray(config.extraRoots)) {
        if (roots.length > 0) config.extraRoots[source] = roots;
        else delete config.extraRoots[source];
        if (Object.keys(config.extraRoots).length === 0) delete config.extraRoots;
      }
      saveConfig(config);
      break;
    }
    case 'roots': {
      const config = loadConfig();
      const roots = config?.extraRoots;
      console.log(JSON.stringify(
        roots && typeof roots === 'object' && !Array.isArray(roots) ? roots : {},
        null,
        2,
      ));
      break;
    }
    default:
      console.error(`Unknown config subcommand: ${sub || '(none)'}`);
      console.error('Usage: vibe-usage config <get|set|show|add-root|remove-root|roots>');
      process.exit(1);
  }
}

function extractOption(args, name) {
  const flag = `--${name}`;
  const idx = args.findIndex(a => a === flag);
  if (idx === -1) return { args, value: undefined };
  const value = args[idx + 1];
  if (value === undefined || value.startsWith('--')) {
    console.error(`Option ${flag} requires a value.`);
    process.exit(1);
  }
  return { args: [...args.slice(0, idx), ...args.slice(idx + 2)], value };
}

// `--cursor-login-stdin`: the whole of stdin, bounded.
async function readStdin(limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > limit) throw new Error('stdin too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// Boolean global flag: present anywhere in argv → true, removed from args.
function extractFlag(args, name) {
  const flag = `--${name}`;
  const idx = args.findIndex(a => a === flag);
  if (idx === -1) return { args, value: false };
  return { args: [...args.slice(0, idx), ...args.slice(idx + 1)], value: true };
}

const BARE = 'npx @vibe-cafe/vibe-usage';

// The one command we advertise. Everything else stays supported (see
// `help --all`) but the default help must not read like a matrix.
const SHORT_HELP = `
  vibe-usage - Vibe Usage Tracker by VibeCafé

  用法:
    ${BARE}
        首次运行: 浏览器登录 → 同步 → 自动开启后台同步(每 30 分钟一次)
        之后运行: 手动同步一次

  常用:
    ${BARE} daemon status      查看后台同步
    ${BARE} daemon uninstall   关闭后台同步
    ${BARE} summary [--days N] 最近 N 天用量(默认 7)
    ${BARE} doctor             生成诊断报告(不含 Key、项目名和目录，可直接贴到群里)
    ${BARE} help --all         全部命令与选项

  旧命令(sync、init、daemon install …)仍可用，见 help --all。
`;

const FULL_HELP = `
  vibe-usage - Vibe Usage Tracker by VibeCafé

  Usage:
    ${BARE}              Init (first run, browser login, then background sync) or sync
    ${BARE} --no-daemon  Same, but do not install the background service on first run
    ${BARE} init         Set up via browser login (default)
    ${BARE} init --manual-key <vbu_...>   Skip browser, use a pre-issued key (CI/headless)
    ${BARE} sync         Manually sync usage data
    ${BARE} sync --extra-codex-home <path>  Use another Codex Home for this run
    ${BARE} summary       Print last 7 days as markdown (cost/tokens/tool/model/project)
    ${BARE} summary --days N   Same, but over the last N days (1-90)
    ${BARE} daemon       Continuous sync (every 30m, foreground)
    ${BARE} daemon install    Install background service (systemd/launchd/Task Scheduler)
    ${BARE} daemon uninstall  Remove background service
    ${BARE} daemon status     Show background service status
    ${BARE} daemon stop       Stop background service
    ${BARE} daemon restart    Restart background service
    ${BARE} reset        Delete all data and re-upload
    ${BARE} reset --local  Delete data for this host only and re-upload (--host is a legacy alias)
    ${BARE} skill         Install skill for AI coding tools
    ${BARE} skill --remove  Remove installed skills
    ${BARE} status       Show config and detected tools
    ${BARE} doctor       Diagnostic report to paste when asking for help (fixed fields and codes only)
    ${BARE} doctor --json  Same report as versioned JSON (schemaVersion 1) for the desktop apps
    ${BARE} source discover --json  Detect usage sources locally
    ${BARE} quota discover --json  Detect subscription-quota products locally
    ${BARE} quota fetch --product <id> --json  Fetch only selected subscription quotas
    ${BARE} login cursor  Sign in to Cursor for Vibe Usage (as Cursor's CLI; used only to read usage)
    ${BARE} logout cursor  Forget that Cursor sign-in
    ${BARE} config show  Show full config as JSON
    ${BARE} config get <key>   Get a config value
    ${BARE} config set <key> <value>  Set a config value
    ${BARE} config set codexExtraHome <path>  Persist another Codex Home
    ${BARE} config add-root <tool> <path>  Add a Claude Code, Codex, Grok, OpenCode, Antigravity, Pi, Hermes, or Kiki data root
    ${BARE} config remove-root <tool> <path>  Remove an added data root
    ${BARE} config roots  Show added data roots as JSON
    ${BARE} help         Show the short help
    ${BARE} help --all   Show this full list
    ${BARE} --version    Print the installed CLI version
`;

export async function run(rawArgs) {
  // Before anything can reach the network: follow the environment's proxy,
  // or remember why requests carrying a vendor account must not be sent.
  setupEnvProxy();
  // Without proxy variables, a terminal or the background service follows the
  // system proxy for every other request, our server's first (#261).
  setupSystemProxy();
  // --key and --manual-key both mean "skip device flow, take this vbu_ key".
  // --manual-key is the documented name; --key is kept as a legacy alias so
  // existing scripts/docs don't break when device flow becomes the default.
  let stripped;
  let apiKey;
  ({ args: stripped, value: apiKey } = extractOption(rawArgs, 'manual-key'));
  if (apiKey === undefined) {
    ({ args: stripped, value: apiKey } = extractOption(stripped, 'key'));
    if (apiKey !== undefined) hint('--key 已改名 --manual-key，旧写法仍可用');
  }
  let noDaemon;
  ({ args: stripped, value: noDaemon } = extractFlag(stripped, 'no-daemon'));
  let codexExtraHome;
  ({ args: stripped, value: codexExtraHome } = extractOption(stripped, 'extra-codex-home'));
  if (codexExtraHome !== undefined) {
    const validation = validateExtraCodexHome(codexExtraHome);
    if (!validation.ok) {
      console.error(failure(`额外 Codex Home 无效，需要包含 sessions/ 或 archived_sessions/: ${validation.path}`));
      process.exit(1);
    }
    codexExtraHome = validation.path;
  }

  // A desktop app hands over the Cursor sign-in it keeps (cursor-login.js):
  // read from stdin, kept in memory for this run only.
  let cursorLoginStdin;
  ({ args: stripped, value: cursorLoginStdin } = extractFlag(stripped, 'cursor-login-stdin'));
  if (cursorLoginStdin) {
    if (process.stdin.isTTY) {
      console.error(failure('--cursor-login-stdin 只给桌面 App 用：Cursor 登录要从标准输入传入。'));
      process.exit(1);
    }
    let text = '';
    try {
      text = await readStdin(64 * 1024);
    } catch {
      // Remembered as unusable below: Cursor is skipped, other tools sync.
    }
    if (!setProvidedCursorLogin(text)) console.error(warn('App 传入的 Cursor 登录无法识别，本次不读 Cursor。'));
  }

  const args = stripped;
  const command = args[0];

  switch (command) {
    case 'init': {
      // Re-running init on a configured machine is the account re-bind path;
      // only a genuine first setup gets nudged toward the bare command.
      const firstSetup = !loadConfig()?.apiKey;
      const { runInit } = await import('./init.js');
      await runInit({ apiKey, codexExtraHome, noDaemon });
      if (firstSetup) hint(`以后直接运行 ${BARE} 即可：首次登录，之后同步`);
      break;
    }
    case 'sync': {
      printSmallHeader();
      const { runSync } = await import('./sync.js');
      await runSync({ codexExtraHome });
      hint(`以后直接运行 ${BARE} 就是同步，不用再加 sync`);
      break;
    }
    case 'summary': {
      const { runSummary } = await import('./summary.js');
      await runSummary(args.slice(1));
      break;
    }
    case 'source': {
      const { runSource } = await import('./sources.js');
      try {
        await runSource(args.slice(1));
      } catch (error) {
        console.error(error?.message || String(error));
        process.exitCode = 1;
      }
      break;
    }
    case 'quota': {
      const { runQuota } = await import('./quotas/index.js');
      try {
        await runQuota(args.slice(1));
      } catch (error) {
        console.error(error?.message || String(error));
        process.exitCode = 1;
      }
      break;
    }
    case 'login':
    case 'logout': {
      if (args[1] !== 'cursor') {
        console.error(`Usage: ${BARE} ${command} cursor`);
        process.exit(1);
      }
      const { runCursorLogin, runCursorLogout } = await import('./cursor-login.js');
      if (command === 'logout') {
        await runCursorLogout(args.slice(2));
      } else {
        const { browserCommand, runBrowserCommand } = await import('./login-page.js');
        await runCursorLogin(args.slice(2), {
          openBrowser: url => {
            const launch = browserCommand(url);
            if (launch) runBrowserCommand(launch);
          },
        });
      }
      break;
    }
    case 'reset': {
      printSmallHeader();
      if (args.includes('--host')) hint('reset --host 已改名 reset --local，旧写法仍可用');
      const { runReset } = await import('./reset.js');
      await runReset(args.slice(1));
      break;
    }
    case 'daemon':
    case '--daemon': {
      if (command === '--daemon') hint('--daemon 已改名 daemon，旧写法仍可用');
      const sub = args[1];
      if (sub === undefined) {
        // Foreground daemon loop — no header, just start syncing
        hint(`首次运行 ${BARE} 会自动开启后台同步，不用手动跑 daemon`);
        const { runDaemon } = await import('./daemon.js');
        await runDaemon({ codexExtraHome });
      } else {
        if (codexExtraHome !== undefined) {
          console.error(failure('后台 daemon 不接受临时 Codex Home，请先运行 `config set codexExtraHome <path>`。'));
          process.exit(1);
        }
        // manageDaemon validates the subcommand and exits 1 on unknown ones —
        // a typo (e.g. `daemon stauts`) must never fall through to the
        // infinite foreground loop.
        printSmallHeader();
        const { manageDaemon } = await import('./daemon-service.js');
        await manageDaemon(sub);
        if (sub === 'install') hint(`首次运行 ${BARE} 会自动开启后台同步，不用单独装`);
      }
      break;
    }
    case 'skill': {
      printSmallHeader();
      const { runSkill } = await import('./skill.js');
      await runSkill(args.slice(1));
      break;
    }
    case 'config': {
      handleConfig(args.slice(1));
      break;
    }
    case '--version':
    case '-v': {
      console.log(COLLECTOR_VERSION);
      break;
    }
    case 'status': {
      await showStatus();
      break;
    }
    case 'doctor': {
      const { runDoctor } = await import('./doctor.js');
      await runDoctor(args.slice(1));
      break;
    }
    case 'help':
    case '--help':
    case '-h': {
      console.log(args.includes('--all') ? FULL_HELP : SHORT_HELP);
      break;
    }
    case undefined: {
      // Bare invocation (no command): first run OR a one-shot --key setup →
      // init; already configured → sync.
      const config = loadConfig();
      if (!config?.apiKey || apiKey) {
        // First run OR user passed --key for a one-shot setup — init.js prints the big header
        const { runInit } = await import('./init.js');
        await runInit({ apiKey, codexExtraHome, noDaemon });
      } else {
        // Already configured: small header + sync
        printSmallHeader();
        const { runSync } = await import('./sync.js');
        await runSync({ codexExtraHome });
      }
      break;
    }
    default: {
      // Compatibility is explicit above: --key, --daemon, reset --host, and
      // the no-command init/sync behavior remain supported. Unknown words were
      // never public commands; failing them avoids typo-triggered side effects.
      console.error(`Unknown command: ${command}`);
      console.error('Run `vibe-usage help` to see available commands.');
      process.exit(1);
    }
  }
}
