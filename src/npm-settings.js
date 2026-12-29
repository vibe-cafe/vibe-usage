// The registry and the proxy npm itself would use for this package, read from
// `~/.npmrc` for the background service's update check (daemon-update.js).
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseProxy } from './proxy-tunnel.js';

const SCOPE = '@vibe-cafe';
const DEFAULT_REGISTRY = 'https://registry.npmjs.org';
const CREDENTIAL_FIELDS = new Set(['_auth', '_authToken', '_password', 'username', 'certfile', 'keyfile']);

/**
 * An unquoted value ends at the first `#` or `;` not escaped with `\`; `\#`,
 * `\;` and `\\` stand for the character itself, as npm's `ini` parser reads
 * them, so `registry=https://… # 国内镜像` is the address alone.
 */
function stripInlineComment(value) {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (c === '\\' && i + 1 < value.length) {
      const next = value[++i];
      out += '#;\\'.includes(next) ? next : c + next;
    } else if (c === '#' || c === ';') {
      break;
    } else {
      out += c;
    }
  }
  return out.trim();
}

/** `key=value` lines of an npmrc; the last assignment of a key wins, as in npm. */
function parseNpmrc(text) {
  const settings = new Map();
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim();
    const eq = line.indexOf('=');
    if (eq <= 0 || line.startsWith('#') || line.startsWith(';')) continue;
    const value = line.slice(eq + 1).trim();
    const quoted = value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0];
    settings.set(line.slice(0, eq).trim(), quoted ? value.slice(1, -1) : stripInlineComment(value));
  }
  return settings;
}

/** Whether the npmrc holds credentials for `host`, or unscoped ones, which npm sends to the configured registry. */
function hasCredentials(settings, host) {
  return [...settings.keys()].some(key => {
    const separator = key.lastIndexOf(':');
    if (!CREDENTIAL_FIELDS.has(key.slice(separator + 1))) return false;
    if (separator < 0) return true;
    try {
      return key.startsWith('//') && new URL(`https:${key.slice(0, separator)}`).host === host;
    } catch {
      return false;
    }
  });
}

/**
 * The same rule as the desktop apps' launcher (`cli-bootstrap.mjs`): the
 * scope's registry, else `registry`, when it is a plain https address without
 * credentials (a private registry would only answer 401 to a request that
 * carries none). Anything else means registry.npmjs.org.
 */
function registryBase(settings) {
  const configured = settings.get(`${SCOPE}:registry`) ?? settings.get('registry');
  if (!configured || configured.includes('${')) return DEFAULT_REGISTRY;
  let url;
  try {
    url = new URL(configured);
  } catch {
    return DEFAULT_REGISTRY;
  }
  const plain = url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash;
  return plain && !hasCredentials(settings, url.host) ? `${url.origin}${url.pathname}`.replace(/\/+$/, '') : DEFAULT_REGISTRY;
}

/** npm's settings in the environment: `npm_config_` in any case, `_` for `-`, an empty value unset. */
const environmentSettings = env => new Map(Object.entries(env)
  .filter(([name, value]) => /^npm_config_/i.test(name) && value)
  .map(([name, value]) => [name.slice('npm_config_'.length).replaceAll('_', '-').toLowerCase(), value]));

/**
 * `{ registry, proxy }`. `proxy` is the one npm sends its https requests
 * through whatever `HTTPS_PROXY` says -- `https-proxy`, else `proxy` -- or null
 * when neither `~/.npmrc` nor the environment names one. Throws when a proxy is
 * set that cannot be used here, or the file cannot be read: the request then
 * has no route.
 *
 * npm itself puts its variables before the file. Here the file comes first: npx
 * handed the variables down when the service started, weeks ago perhaps, and a
 * proxy the user has changed since is in the file. One switched off in the file
 * still leaves the variables', since only a request that no setting sends
 * through a proxy may go direct.
 */
export function npmSettings({ home = homedir(), env = process.env } = {}) {
  let settings = new Map();
  try {
    settings = parseNpmrc(readFileSync(join(home, '.npmrc'), 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  // `npm config set proxy null` is how many people switch it off.
  const proxy = [settings, environmentSettings(env)].flatMap(source => [source.get('https-proxy'), source.get('proxy')])
    .find(value => value && value !== 'null' && value !== 'false') ?? null;
  if (proxy !== null && (proxy.includes('${') || !parseProxy(proxy))) throw new Error('npm is set to a proxy that cannot be followed');
  return { registry: registryBase(settings), proxy };
}
