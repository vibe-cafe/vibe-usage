// Local stand-ins for the system-proxy tests: a vendor or our server that only
// a proxy can reach, the same server on loopback for direct routes, an HTTP
// proxy (CONNECT and absolute-form) and a SOCKS5 proxy. Every request each one
// receives is recorded. Nothing here reads or changes the machine's own proxy
// settings; tests hand the CLI a recorded answer through
// `VIBE_USAGE_SYSTEM_PROXY` (`scutil:<file>` / `reg:<file>`).
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FIXTURE = new URL('../test/fixtures/proxy-tunnel/', import.meta.url);
// The only name the test certificate is valid for; `.invalid` never resolves,
// so a direct attempt cannot reach it.
export const SECURE_HOST = 'tunnel-target.vibe-usage-proxy-test.invalid';
/**
 * `NODE_OPTIONS` for a child process in which the made-up name resolves to
 * this machine. With the stand-in's own port in the address
 * (`secureDirectBase`), a request sent direct is then received and recorded
 * instead of failing unseen.
 */
export const RESOLVE_SECURE_HOST = `--import=data:text/javascript,${encodeURIComponent(`
  import dns from 'node:dns';
  const lookup = dns.lookup;
  dns.lookup = (host, ...rest) => lookup(host === '${SECURE_HOST}' ? '127.0.0.1' : host, ...rest);
`)}`;
/** For `NODE_EXTRA_CA_CERTS` in a child process. */
export const TEST_CA_FILE = fileURLToPath(new URL('cert.pem', FIXTURE));

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  return server.address().port;
}

function pipeBoth(socket, upstream, greeting) {
  upstream.once('connect', () => {
    socket.write(greeting);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
}

/** A port nothing listens on. */
export async function deadPort() {
  const server = net.createServer();
  const port = await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
  await new Promise(resolve => server.close(resolve));
  return port;
}

/**
 * `handler(req, res, body)` (the request body as bytes) answers on both servers: `secure` at
 * `https://SECURE_HOST` (proxies only) and `plain` at `http://127.0.0.1:<port>`.
 * `seen.secure` / `seen.plain` hold `{ method, path, authorization }` per
 * request, `seen.proxy` one line per proxied connection or request
 * (`http CONNECT host:port`, `http GET http://…`, `socks5 host:port`).
 */
export async function proxyStandIns(t, handler) {
  const seen = { secure: [], plain: [], proxy: [] };
  const serve = list => (req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url, 'http://stand-in');
      list.push({ method: req.method, path: url.pathname, authorization: req.headers.authorization ?? null });
      handler(req, res, Buffer.concat(chunks));
    });
  };
  const securePort = await listen(t, https.createServer({
    key: readFileSync(new URL('key.pem', FIXTURE)), cert: readFileSync(new URL('cert.pem', FIXTURE)),
  }, serve(seen.secure)));
  const plainPort = await listen(t, http.createServer(serve(seen.plain)));
  // Where a proxy delivers `host:port`: the made-up name to the HTTPS stand-in, anything else as asked.
  const target = (host, port) => (host === SECURE_HOST ? [securePort, '127.0.0.1'] : [port, host]);
  const httpProxy = http.createServer((req, res) => {
    seen.proxy.push(`http ${req.method} ${req.url}`);
    const url = new URL(req.url);
    const [port, host] = target(url.hostname, Number(url.port || 80));
    const upstream = http.request({ host, port, method: req.method, path: url.pathname + url.search,
      headers: req.headers, agent: new http.Agent() }, response => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  httpProxy.on('connect', (req, socket) => {
    seen.proxy.push(`http CONNECT ${req.url}`);
    const [host, port] = req.url.split(/:(?=\d+$)/);
    pipeBoth(socket, net.connect(...target(host, Number(port))), 'HTTP/1.1 200 Connection Established\r\n\r\n');
  });
  const httpProxyPort = await listen(t, httpProxy);
  const socks = net.createServer(socket => {
    socket.on('error', () => {});
    socket.once('data', () => {
      socket.write(Buffer.from([5, 0]));
      socket.once('data', request => {
        let host;
        let offset;
        if (request[3] === 3) { host = request.subarray(5, 5 + request[4]).toString(); offset = 5 + request[4]; }
        else if (request[3] === 1) { host = [...request.subarray(4, 8)].join('.'); offset = 8; }
        else { socket.destroy(); return; }
        const port = request.readUInt16BE(offset);
        seen.proxy.push(`socks5 ${host}:${port}`);
        pipeBoth(socket, net.connect(...target(host, port)), Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
      });
    });
  });
  const socksPort = await listen(t, socks);
  return {
    seen,
    secureBase: `https://${SECURE_HOST}`,
    secureDirectBase: `https://${SECURE_HOST}:${securePort}`,
    plainBase: `http://127.0.0.1:${plainPort}`,
    plainPort,
    httpProxy: `127.0.0.1:${httpProxyPort}`,
    socks: `127.0.0.1:${socksPort}`,
    clear: () => { for (const list of Object.values(seen)) list.length = 0; },
  };
}

/** `scutil --proxy` top-level settings as macOS prints them (no host line). */
export function scutilTop({ http: web, https: secure, socks, pac, discovery, exceptions } = {}) {
  const lines = ['<dictionary> {'];
  if (exceptions) lines.push('  ExceptionsList : <array> {', ...exceptions.map((entry, i) => `    ${i} : ${entry}`), '  }');
  for (const [name, server] of [['HTTP', web], ['HTTPS', secure]]) {
    lines.push(`  ${name}Enable : ${server ? 1 : 0}`);
    if (server) lines.push(`  ${name}Port : ${server.split(':').pop()}`, `  ${name}Proxy : ${server.split(':')[0]}`);
  }
  if (discovery) lines.push('  ProxyAutoDiscoveryEnable : 1');
  lines.push(`  ProxyAutoConfigEnable : ${pac ? 1 : 0}`);
  if (pac) lines.push(`  ProxyAutoConfigURLString : ${pac}`);
  lines.push(`  SOCKSEnable : ${socks ? 1 : 0}`);
  if (socks) lines.push(`  SOCKSPort : ${socks.split(':').pop()}`, `  SOCKSProxy : ${socks.split(':')[0]}`);
  lines.push('}');
  return `${lines.join('\n')}\n`;
}

/** `reg query` of the Internet Settings key as Windows prints it. */
export function regQuery({ enable = true, server, override, pac } = {}) {
  const lines = ['', 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    '    DisableCachingOfSSLPages    REG_DWORD    0x0'];
  lines.push(`    ProxyEnable    REG_DWORD    ${enable ? '0x1' : '0x0'}`);
  if (server !== undefined) lines.push(`    ProxyServer    REG_SZ    ${server}`);
  if (override !== undefined) lines.push(`    ProxyOverride    REG_SZ    ${override}`);
  if (pac) lines.push(`    AutoConfigURL    REG_SZ    ${pac}`);
  lines.push('');
  return lines.join('\r\n');
}

/** A recorded answer in `dir`, as the value of `VIBE_USAGE_SYSTEM_PROXY`. */
let recorded = 0;
export function systemProxyHook(dir, kind, text) {
  const path = join(dir, `system-proxy-${recorded += 1}.txt`);
  writeFileSync(path, text);
  return `${kind}:${path}`;
}
