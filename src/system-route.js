// How a terminal run or the background service sends a request when its
// environment names no proxy: the way the system proxy sends it, or not at
// all (network-privacy principle rules 1 and 2, workspace AGENTS.md). The
// desktop apps turn the system proxy and PAC into proxy variables before they
// start the CLI, so their runs never get here.
//
// First written for Cursor (`cursorRoute()` in cursor-login.js; #218, plan B
// approved by the maintainer 2026-12-14). The part that does not depend on
// Cursor's sign-in lives here and also routes the Kimi, ZCode and OpenCode Go
// quota reads (`vendorRoute()`; #260, approved 2026-12-16).
import { chosenProxies, envProxyBlockFor } from './env-proxy.js';
import { proxyFetch } from './proxy-tunnel.js';
import { systemProxyConfigFor, systemProxyRoute, systemProxyRouteFor, systemProxySettings } from './system-proxy.js';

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
 *   `{ fetch, proxied }` -- send with this fetch, which follows a fixed system
 *                  proxy and its bypass list (on macOS the settings the system
 *                  itself picks for each host) through `proxy-tunnel.js`;
 *                  `proxied(url)` tells whether a request to `url` goes through
 *                  a proxy or direct, as the system sends it.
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
  };
}

// A vendor request a terminal or background run cannot route by the system
// proxy. Not tied to one vendor; Cursor keeps its own wording (cursor-login.js).
const vendorBlock = (stop, message, cause) => Object.freeze({
  reason: `systemProxy${stop[0].toUpperCase()}${stop.slice(1)}`,
  message: `${message}; not sent, to avoid a direct connection. Set HTTPS_PROXY in the terminal, or let the desktop app read it.`,
  notice: `${cause}（可在终端设置 HTTPS_PROXY，或交给桌面端读取），为避免直连已跳过`,
});
export const VENDOR_SYSTEM_PROXY_BLOCKS = Object.freeze({
  pac: vendorBlock('pac', 'The system proxy uses a PAC script, which only the system can evaluate',
    '系统代理用的是 PAC 脚本，命令行算不出该走哪条线'),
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
});

/**
 * How a request carrying a vendor account goes out (#260): `{ block }` (not
 * sent; `reason`, English `message`, Chinese `notice`), `{ fetch, proxied }`
 * or `{}` (the caller's own fetch), as `followSystemProxy()`. An environment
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
