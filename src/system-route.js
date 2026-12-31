// How a terminal run or the background service sends a request when its
// environment names no proxy: the way the system proxy sends it, or not at
// all (network-privacy principle rules 1 and 2, workspace AGENTS.md). The
// desktop apps turn the system proxy and PAC into proxy variables before they
// start the CLI, so their runs never get here.
//
// First written for Cursor (`cursorRoute()` in cursor-login.js; #218, plan B
// approved by the maintainer 2026-12-14). The part that does not depend on
// Cursor's sign-in lives here and also routes the Kimi, ZCode and OpenCode Go
// quota reads (`vendorRoute()`; #260, approved 2026-12-16) and tells which
// proxy the official programs behind the Antigravity and Grok reads are handed
// (`programRoute()`; approved 2026-12-31). Every other
// request -- our own server above all -- follows the same route through the
// process's global agents (`setupSystemProxy()`; #261, approved 2026-12-16).
// A PAC script is evaluated by the system (`pac.js`), its first answer used.
import net from 'node:net';
import { chosenProxies, envProxyBlockFor } from './env-proxy.js';
import { resetPacRound } from './pac.js';
import { installRoutedTunnel, proxyFetch } from './proxy-tunnel.js';
import { prepareSystemProxy, systemProxyConfigFor, systemProxyRoute, systemProxyRouteFor, systemProxySettings } from './system-proxy.js';

/**
 * Why the route of a request cannot be worked out: the stops of
 * `systemProxyRouteFor()`, plus `bun` (a proxied route under Bun, which cannot
 * host the tunnel).
 */
export const SYSTEM_PROXY_STOPS = Object.freeze(['pac', 'autoDiscovery', 'unreadable', 'bypassUnsure', 'domainUnsure', 'scopedUnsure', 'bun']);
const known = reason => (SYSTEM_PROXY_STOPS.includes(reason) ? reason : 'unreadable');

/** A desktop app's run (`VIBE_USAGE_SURFACE` ending in `-app`): the app hands its proxy over as variables. */
export function isDesktopAppRun(env = process.env) {
  return /-app$/.test(env.VIBE_USAGE_SURFACE?.trim() || '');
}

/**
 * The route of requests to `urls` in a terminal or the background service:
 *   `{}`        -- send with the caller's own fetch: the environment names a
 *                  proxy (`env-proxy.js` follows it), or the system has no
 *                  proxy for any of them (the user's network as it is: TUN,
 *                  a router, no proxy at all);
 *   `{ stop }`  -- not sent; one of `SYSTEM_PROXY_STOPS`;
 *   `{ fetch, proxied, proxies }` -- send with this fetch, which follows a
 *                  fixed system proxy and its bypass list (on macOS the settings
 *                  the system itself picks for each host) through
 *                  `proxy-tunnel.js`; `proxied(url)` tells whether a request to
 *                  `url` goes through a proxy or direct, as the system sends it;
 *                  `proxies` holds the proxy of each of `urls`, null where direct.
 * The system proxy is read again on every call, never cached. Each hop,
 * redirects included, is routed again; one whose route cannot be worked out
 * fails with `stopError(stop)` instead of choosing a route.
 */
export function followSystemProxy(urls, {
  env = process.env, systemProxy = systemProxySettings, versions = process.versions,
  stopError = stop => new Error(`system proxy route cannot be worked out (${stop})`),
} = {}) {
  if (chosenProxies(env).https) return {};
  const settings = systemProxy({ env });
  if (urls.every(url => systemProxyConfigFor(url, settings).kind === 'none')) return {};
  // A PAC script: one system call for all of them.
  prepareSystemProxy(urls, settings);
  const routes = urls.map(url => systemProxyRoute(url, settings));
  const stop = routes.find(({ route }) => route === 'stop');
  if (stop) return { stop: known(stop.reason) };
  if (versions.bun) return routes.every(({ route }) => route === 'direct') ? {} : { stop: 'bun' };
  return {
    fetch: proxyFetch({
      route: (scheme, host) => {
        const hop = systemProxyRouteFor(scheme, host, settings);
        if (hop.route === 'stop') throw stopError(known(hop.reason));
        return hop.route === 'proxy' ? hop.proxy : null;
      },
    }),
    proxied: url => systemProxyRoute(url, settings).route === 'proxy',
    proxies: routes.map(({ proxy }) => proxy ?? null),
  };
}

// A vendor request a terminal or background run cannot route by the system
// proxy. Not tied to one vendor; Cursor keeps its own wording (cursor-login.js).
const vendorBlock = (stop, message, cause, httpOnly = false) => Object.freeze({
  reason: `systemProxy${stop[0].toUpperCase()}${stop.slice(1)}`,
  message: `${message}; not sent, to avoid a direct connection. Set HTTPS_PROXY${httpOnly ? ' to an HTTP proxy' : ''} in the terminal, or let the desktop app read it.`,
  notice: `${cause}（可在终端${httpOnly ? '把 HTTPS_PROXY 设为 HTTP 代理地址' : '设置 HTTPS_PROXY'}，或交给桌面端读取），为避免直连已跳过`,
});
export const VENDOR_SYSTEM_PROXY_BLOCKS = Object.freeze({
  pac: vendorBlock('pac', 'The system proxy uses a PAC script the system could not evaluate (unreachable or broken)',
    '系统代理用的是 PAC 脚本，系统这次没算出该走哪条线（PAC 读不到或写坏）'),
  autoDiscovery: vendorBlock('autoDiscovery', 'The system proxy is set to automatic discovery, which only the system can evaluate',
    '系统代理开了自动发现，命令行算不出该走哪条线'),
  unreadable: vendorBlock('unreadable', 'The system proxy settings could not be read', '读不懂系统代理设置'),
  bypassUnsure: vendorBlock('bypassUnsure', "The system proxy's bypass list may or may not cover one of these addresses",
    '系统代理的例外列表可能包含要访问的地址，命令行拿不准该不该直连'),
  domainUnsure: vendorBlock('domainUnsure', 'Several system proxy settings may apply to one of these addresses',
    '系统代理里有多份按域名生效的设置可能管到要访问的地址，命令行拿不准用哪一份'),
  scopedUnsure: vendorBlock('scopedUnsure', 'The system proxy is set for some network services or interfaces and not others',
    '系统代理只在部分网络服务或接口上开着，命令行拿不准该走哪条线'),
  bun: vendorBlock('bun', 'The system proxy cannot be followed under Bun', 'Bun 下无法按系统代理连接'),
  // Only for the official programs (`programRoute()`).
  splitRoute: vendorBlock('splitRoute', "The system proxy sends this product's addresses over different routes, which its own program cannot be told",
    '系统代理让这个产品的几个地址走不同的线路，没法照样交给它自己的程序'),
  programProxy: vendorBlock('programProxy', "The system proxy is of a kind this product's own program is not known to follow",
    '系统代理的类型，不确定这个产品自己的程序能不能照着走', true),
});

/**
 * How a request carrying a vendor account goes out (#260): `{ block }` (not
 * sent; `reason`, English `message`, Chinese `notice`), `{ fetch, proxied,
 * proxies }` or `{}` (the caller's own fetch), as `followSystemProxy()`. An environment
 * proxy this process cannot follow stops it first (`envProxyBlockFor()`); a
 * desktop app's run keeps the environment's route, unchanged.
 */
export function vendorRoute(urls, {
  env = process.env, blockFor = envProxyBlockFor, systemProxy = systemProxySettings, versions = process.versions,
} = {}) {
  const block = blockFor(urls, { env });
  if (block) return { block };
  if (isDesktopAppRun(env)) return {};
  const route = followSystemProxy(urls, {
    env, systemProxy, versions, stopError: stop => new Error(VENDOR_SYSTEM_PROXY_BLOCKS[stop].message),
  });
  return route.stop ? { block: VENDOR_SYSTEM_PROXY_BLOCKS[route.stop] } : route;
}

/**
 * How the official program a product is read through (`agy`, our own run of the
 * Antigravity desktop's engine, `grok`) goes out. It signs in by itself and
 * knows only the proxy its environment names, so a terminal run hands it the
 * system's (approved by the maintainer 2026-12-31):
 *   `{}`        -- started with the environment as it is: the system sends all
 *                  of `urls` direct, or proxy variables or a desktop app's run
 *                  already say the route, as in `vendorRoute()`;
 *   `{ proxy }` -- the one proxy the system sends all of them through, to be
 *                  its `HTTPS_PROXY`;
 *   `{ block }` -- not started: the route cannot be worked out, differs between
 *                  the addresses, or is a kind of proxy (`proxyKinds`, URL
 *                  protocols) the program is not known to follow.
 */
export function programRoute({ urls, proxyKinds }, { env = process.env, systemProxy = systemProxySettings } = {}) {
  // What this process could follow itself (its variables, Bun) plays no part.
  const { block, proxies = [] } = vendorRoute(urls, { env, systemProxy, blockFor: () => null, versions: {} });
  if (block) return { block };
  const [proxy] = proxies;
  if (proxies.some(other => other !== proxy)) return { block: VENDOR_SYSTEM_PROXY_BLOCKS.splitRoute };
  if (!proxy) return {};
  return proxyKinds.includes(new URL(proxy).protocol) ? { proxy } : { block: VENDOR_SYSTEM_PROXY_BLOCKS.programProxy };
}

// --- Every other request of a terminal or background run (#261) -----------

// How this process routes the requests that do not choose their own route
// (our server and `doctor`'s probes, through the default `https` / `http`
// agents; every `fetch` to a host other than loopback routes itself): 'off' (the environment's proxy, a desktop
// app's run, a system without proxy settings to read), 'routed' (the global
// agents follow the system proxy) or 'bun' (no tunnel: a request the system
// would send through a proxy is not sent).
let installed = { mode: 'off' };
// The system proxy as read for this round: one sync (the background service
// reads it again every 30 minutes) or one command. `trouble`: this round's
// route to a server could not be worked out, or a tunnel through the system
// proxy failed -- what the background service retries soon for.
let round = null;

const STOP_LABELS = Object.freeze({
  pac: 'PAC', autoDiscovery: '自动发现', unreadable: '设置读不懂', bypassUnsure: '例外列表拿不准',
  domainUnsure: '多份按域名生效的设置', scopedUnsure: '只在部分网络上开着', bun: 'Bun 下跟不了',
});

/**
 * The error a request fails with when the system proxy's route for it cannot
 * be worked out: `code` 'EPROXYUNRESOLVED', `stop`, `cause` and `hint` (the
 * Chinese clauses the sync prints) and a message with the remedy.
 */
export function proxyUnresolvedError(stop) {
  const cause = `读不到系统代理（${STOP_LABELS[stop] ?? STOP_LABELS.unreadable}）的线路`;
  const hint = '可在终端设置 HTTPS_PROXY';
  const remedy = stop === 'pac' ? `${hint}，或先打开代理软件` : hint;
  return Object.assign(new Error(`${cause}，没有连接服务器；${remedy}`), { code: 'EPROXYUNRESOLVED', stop, cause, hint });
}

/**
 * The same error for a proxy the environment names and this process cannot
 * follow (SOCKS4, an address it does not recognise, some cases under Bun;
 * #290), or null. As for a vendor account, a host on the user's `NO_PROXY`
 * goes direct by the user's own rule, and loopback always does.
 */
function envProxyServerBlock(url) {
  let target;
  try {
    target = new URL(url);
  } catch {
    return null;
  }
  const block = isLoopback(target.hostname) ? null : envProxyBlockFor([target.href]);
  if (!block) return null;
  const hint = '请把 HTTPS_PROXY 和 HTTP_PROXY 都设成 http:// 代理地址';
  return Object.assign(new Error(`${block.cause}，没有连接服务器；${hint}`), {
    code: 'EPROXYUNRESOLVED', stop: 'environment', cause: block.cause, hint,
  });
}

const isLoopback = host => {
  const name = String(host).toLowerCase().replace(/^\[|\]$/g, '');
  return name === 'localhost' || name.endsWith('.localhost') || name === '::1' || (net.isIPv4(name) && name.startsWith('127.'));
};

/**
 * A new round reads the system proxy again on its next request (a sync calls
 * this first): settings, PAC script and answers, and no connection kept from
 * the last round.
 */
export function beginSystemProxyRound() {
  round = null;
  resetPacRound();
  installed.uninstall?.flush?.();
}

/**
 * Whether this round's trouble was the system proxy: the route to a server
 * could not be worked out, or a tunnel through the system proxy failed (the
 * proxy tool not running yet). Kept whatever the sync finally reports (a held
 * Codex, a settings outage).
 */
export function systemProxyRoundTrouble() {
  return Boolean(round?.trouble);
}

const currentRound = (systemProxy, env) => (round ??= { settings: systemProxy({ env }), trouble: false });

/**
 * Turns on the system-proxy route for the rest of the process, once at start
 * (`run()` in index.js, after `setupEnvProxy()`), for a terminal or the
 * background service without proxy variables on macOS / Windows (or with the
 * `VIBE_USAGE_SYSTEM_PROXY` test hook). Each request is routed when it
 * connects, by the settings of the current round: loopback always direct;
 * none, a host surely on the bypass list or a PAC answer of DIRECT direct; a
 * fixed proxy or a PAC answer through `proxy-tunnel.js`; anything that cannot
 * be worked out fails with `proxyUnresolvedError()` and is not sent. A proxy
 * that is set but not running fails like any network failure, never direct.
 * Desktop apps hand their proxy over as variables and are left alone. Under
 * Bun nothing is installed; `systemProxyServerBlock()` keeps our server's
 * requests from going direct where the system would proxy them.
 */
export function setupSystemProxy({
  env = process.env, versions = process.versions, platform = process.platform,
  systemProxy = systemProxySettings, install = installRoutedTunnel,
} = {}) {
  installed.uninstall?.();
  installed = { mode: 'off' };
  round = null;
  resetPacRound();
  const hooked = Boolean(env.VIBE_USAGE_SYSTEM_PROXY?.trim());
  if (platform !== 'darwin' && platform !== 'win32' && !hooked) return installed;
  const { https, http } = chosenProxies(env);
  if (https || http || isDesktopAppRun(env)) return installed;
  const routeFor = (scheme, host) => {
    if (isLoopback(host)) return { route: 'direct' };
    const current = currentRound(systemProxy, env);
    const hop = systemProxyRouteFor(scheme, host, current.settings);
    if (hop.route === 'stop') current.trouble = true;
    return hop;
  };
  if (versions.bun) {
    installed = { mode: 'bun', routeFor };
    return installed;
  }
  const uninstall = install({
    route: (scheme, host) => {
      const hop = routeFor(scheme, host);
      if (hop.route === 'stop') throw proxyUnresolvedError(hop.reason);
      return hop.route === 'proxy' ? hop.proxy : null;
    },
    onTunnelError: () => { currentRound(systemProxy, env).trouble = true; },
  });
  installed = { mode: 'routed', routeFor, uninstall: typeof uninstall === 'function' ? uninstall : undefined };
  return installed;
}

/**
 * Why a request to `url` (our server) cannot be sent this round, as a
 * `proxyUnresolvedError()`, or null. Checked before the request, so a sync
 * that cannot reach the server says why and does nothing else.
 */
export function systemProxyServerBlock(url) {
  if (installed.mode === 'off') return null;
  let target;
  try {
    target = new URL(url);
  } catch {
    return null;
  }
  const scheme = { 'https:': 'https', 'http:': 'http' }[target.protocol];
  if (!scheme) return null;
  const hop = installed.routeFor(scheme, target.hostname);
  if (hop.route === 'stop') return proxyUnresolvedError(hop.reason);
  if (installed.mode === 'bun' && hop.route === 'proxy') return proxyUnresolvedError('bun');
  return null;
}

/**
 * Why a request to `url` (our server, `doctor`'s probes) must not be sent now,
 * or null: the proxy the environment names cannot be followed, or, without
 * one, the system proxy's route cannot be worked out. The error is the same
 * kind for both, so the sync line, the sync history (`proxy_unresolved`) and
 * `doctor` treat them alike.
 */
export function serverRouteBlock(url) {
  return envProxyServerBlock(url) ?? systemProxyServerBlock(url);
}

/** Test hook: undo `setupSystemProxy()`. */
export function resetSystemProxyForTests() {
  installed.uninstall?.();
  installed = { mode: 'off' };
  round = null;
  resetPacRound();
}
