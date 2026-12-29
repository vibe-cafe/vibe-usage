// Copies of this package under made-up versions, a registry that offers them
// and the server they sync with, for the tests of the background service's
// automatic updates. Everything is on loopback and in temporary directories.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

// One parser that says who runs it and hands over the usage the test sets.
// `behavior`: what this version does instead ('exit', 'hang').
const stubParsers = behavior => `
import { appendFileSync } from 'node:fs';
import { COLLECTOR_VERSION } from '../client-meta.js';
export const parsers = {
  'daemon-test': async () => {
    appendFileSync(process.env.TEST_TRACE, JSON.stringify({
      version: COLLECTOR_VERSION, args: process.argv.slice(2), pid: process.pid, ppid: process.ppid,
    }) + '\\n');
    if (${JSON.stringify(behavior)} === 'exit') process.exit(3);
    if (${JSON.stringify(behavior)} === 'hang') await new Promise(resolve => setTimeout(resolve, 600_000));
    const tokens = Number(process.env.TEST_TOKENS || 1);
    return { sessions: [], buckets: [{ source: 'daemon-test', model: 'model', project: 'project',
      bucketStart: '2026-12-29T00:00:00.000Z', inputTokens: tokens, outputTokens: 0, cachedInputTokens: 0,
      reasoningOutputTokens: 0, totalTokens: tokens }] };
  },
};
`;

const CHECKS_LINE = /^const CHECKS_ENABLED = (?:true|false);/m;

/**
 * This package as `version` at `root`. `checks`: whether it makes the daily
 * checks, whatever the source says now, so that the release which calls them
 * off passes these tests too. `edit` changes sources, `{ path: text => text }`.
 */
export function writePackage(root, version, { behavior = null, engines, checks = true, edit = {} } = {}) {
  mkdirSync(root, { recursive: true });
  for (const part of ['bin', 'src']) cpSync(join(ROOT, part), join(root, part), { recursive: true });
  const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ ...manifest, version, ...(engines ? { engines: { node: engines } } : {}) }));
  writeFileSync(join(root, 'src', 'parsers', 'index.js'), stubParsers(behavior));
  const update = join(root, 'src', 'daemon-update.js');
  const text = readFileSync(update, 'utf8');
  if (!CHECKS_LINE.test(text)) throw new Error('CHECKS_ENABLED is not where writePackage() looks for it');
  writeFileSync(update, text.replace(CHECKS_LINE, `const CHECKS_ENABLED = ${checks};`));
  for (const [file, change] of Object.entries(edit)) {
    const before = readFileSync(join(root, file), 'utf8');
    const after = change(before);
    if (after === before) throw new Error(`the edit of ${file} changed nothing`);
    writeFileSync(join(root, file), after);
  }
  return root;
}

/** One version as `daemon check-update` leaves it. */
export function writePrepared(dir, version, options) {
  writePackage(join(dir, version, 'package'), version, options);
  writeFileSync(join(dir, version, 'complete'), '');
}

function tarHeader(name, size, type) {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100);
  header.write('0000644\0', 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write(`${size.toString(8).padStart(11, '0')} `, 124);
  header.write('00000000000 ', 136);
  header.write('        ', 148);
  header.write(type, 156);
  header.write('ustar\u000000', 257);
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return header;
}

/** A gzipped tar of `[name, content, type]` entries. */
export function tarball(entries) {
  const blocks = entries.flatMap(([name, content = '', type = '0']) => {
    const body = Buffer.from(content);
    return [tarHeader(name, body.length, type), body, Buffer.alloc((512 - body.length % 512) % 512)];
  });
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

/** The tarball `npm pack` would make of the package at `root`. */
export function packPackage(root) {
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath ?? entry.path, entry.name));
  return tarball(files.map(file => [`package/${relative(root, file).split(sep).join('/')}`, readFileSync(file)]));
}

export const sha512 = bytes => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

/**
 * A registry on loopback offering `registry.latest` (`{ version, bytes,
 * manifest }`; `manifest` overrides fields). `registry.answer(req, res)`
 * may answer a request itself by returning true. `requests` keeps method,
 * path and headers of every request.
 */
export async function fakeRegistry(t) {
  const registry = { requests: [], latest: null, answer: null };
  const server = http.createServer((req, res) => {
    registry.requests.push({ method: req.method, path: req.url, headers: req.headers });
    if (registry.answer?.(req, res)) return;
    const { version, bytes, manifest } = registry.latest;
    if (req.url.endsWith('/latest')) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ name: '@vibe-cafe/vibe-usage', version, engines: { node: '>=20' },
        dist: { tarball: `${registry.url}/tarball/${version}.tgz`, integrity: sha512(bytes) }, ...manifest }));
    } else {
      res.end(bytes);
    }
  });
  registry.url = await listen(t, server);
  registry.paths = () => registry.requests.splice(0).map(({ path }) => path);
  return registry;
}

/** Our server: settings and ingest. `uploads` keeps the collector version and tokens of every upload. */
export async function fakeServer(t) {
  const usage = { uploads: [], status: 200, requests: 0 };
  usage.url = await listen(t, http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      usage.requests += 1;
      res.setHeader('content-type', 'application/json');
      res.statusCode = usage.status;
      if (usage.status !== 200) return res.end('{}');
      if (req.url.startsWith('/api/usage/settings')) return res.end(JSON.stringify({ uploadProject: true, codexUltrafast: { startAt: null } }));
      if (req.url.startsWith('/api/usage/ingest')) {
        const body = JSON.parse(gunzipSync(Buffer.concat(chunks)));
        usage.uploads.push({ version: body.client.collectorVersion, surface: body.client.surface, tokens: body.buckets.map(b => b.totalTokens) });
        return res.end(JSON.stringify({ ingested: body.buckets.length, sessions: 0 }));
      }
      return res.end('{}');
    });
  }));
  return usage;
}

/**
 * A temporary home with a linked account: `env` for child processes (nothing
 * of the developer's own configuration, proxies or tools), `dir` the
 * `daemon-cli` directory, `trace()` the syncs that ran since the last call.
 */
export function daemonHome(t, { apiUrl = 'http://127.0.0.1:9' } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vibe-usage-daemon-')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const config = join(root, '.vibe-usage');
  mkdirSync(config);
  writeFileSync(join(config, 'config.json'), JSON.stringify({ apiKey: 'vbu_daemon_test', apiUrl, hostname: 'daemon-test-host' }));
  const trace = join(root, 'trace.jsonl');
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !/^(https?|all|no)_proxy$|^npm_|^VIBE_USAGE_|^NODE_(OPTIONS|ENV|USE_ENV_PROXY|TEST_CONTEXT)$|^XDG_/i.test(key))),
    HOME: root, USERPROFILE: root, VIBE_USAGE_SYSTEM_PROXY: '0', TEST_TRACE: trace,
  };
  return {
    root, config, env,
    dir: join(config, 'daemon-cli'),
    switchFile: join(config, 'daemon-auto-update'),
    trace: () => {
      if (!existsSync(trace)) return [];
      const lines = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      rmSync(trace);
      return lines;
    },
    check: () => JSON.parse(readFileSync(join(config, 'daemon-cli', 'check.json'), 'utf8')),
    writeFile: (name, text) => {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), text);
    },
  };
}
