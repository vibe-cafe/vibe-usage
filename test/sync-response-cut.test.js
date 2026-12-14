import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';

// #243: a response cut off after its headers used to leave the sync waiting
// forever. Now the upload fails like any network failure, so what reaches
// state.json must follow the usual rule: only batches the server confirmed
// are committed, and the next sync sends exactly the rest.

const execFileAsync = promisify(execFile);

async function withServer(handler, run) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  try {
    return await run(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
}

// Headers of a success, part of the body, then the connection goes.
function cut(res) {
  res.writeHead(200, { 'content-type': 'application/json', 'content-length': '100' });
  res.write('{"ingested":');
  setTimeout(() => res.socket.destroy(), 20);
}

function readBody(req) {
  return new Promise(resolve => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const body = req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw;
      resolve(JSON.parse(body.toString('utf8')));
    });
  });
}

// 101 buckets: two batches of 100 and 1.
const command = `
  import { parsers } from './src/parsers/index.js';
  for (const source of Object.keys(parsers)) delete parsers[source];
  parsers['sync-cut-test'] = async () => ({
    buckets: Array.from({ length: 101 }, (_, index) => ({
      source: 'sync-cut-test',
      model: 'model-' + index,
      project: 'project',
      bucketStart: '2026-08-15T00:00:00.000Z',
      inputTokens: index + 1,
      outputTokens: 0,
      cachedInputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: index + 1,
    })),
    sessions: [],
  });
  const { runSync } = await import('./src/sync.js');
  await runSync({ throws: true, quiet: true });
`;

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-sync-cut-'));
  const dirs = { root, config: join(root, 'config'), state: join(root, 'state'), home: join(root, 'home') };
  mkdirSync(dirs.config, { recursive: true });
  mkdirSync(dirs.home, { recursive: true });
  const env = {
    ...process.env,
    HOME: dirs.home,
    VIBE_USAGE_DEV: '0',
    VIBE_USAGE_CONFIG_DIR: dirs.config,
    VIBE_USAGE_STATE_DIR: dirs.state,
  };
  const run = () => execFileAsync(process.execPath, ['--input-type=module', '-e', command], { cwd: process.cwd(), env });
  const stateKeys = () => {
    const path = join(dirs.state, 'state.json');
    return existsSync(path) ? Object.keys(JSON.parse(readFileSync(path, 'utf8')).buckets || {}).length : 0;
  };
  const lastFailure = () => {
    const history = JSON.parse(readFileSync(join(dirs.state, 'sync-history.json'), 'utf8'));
    return history.entries.at(-1)?.failure?.code ?? null;
  };
  return { dirs, run, stateKeys, lastFailure };
}

test('upload responses cut off: confirmed batches stay committed and the next sync sends only the rest (#243)', { timeout: 60_000 }, async () => {
  const f = fixture();
  const received = [];
  let phase;
  try {
    await withServer(async (req, res) => {
      if (req.method === 'GET' && req.url.split('?')[0] === '/api/usage/settings') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ uploadProject: true }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/usage/ingest') {
        const payload = await readBody(req);
        received.push({ phase, buckets: payload.buckets.length });
        // 1: every response cut. 2: the first batch confirmed, the second cut.
        if (phase === 1 || (phase === 2 && payload.buckets.length === 1)) return cut(res);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ingested: payload.buckets.length, sessions: 0 }));
        return;
      }
      res.writeHead(404).end();
    }, async apiUrl => {
      writeFileSync(join(f.dirs.config, 'config.json'), JSON.stringify({
        apiKey: 'vbu_sync_cut_test',
        apiUrl,
        hostname: 'sync-cut-test',
      }));

      phase = 1;
      await assert.rejects(f.run(), err => /before the response was complete/.test(`${err.message}\n${err.stderr}`));
      assert.equal(f.stateKeys(), 0, 'nothing committed while the first batch is unconfirmed');
      assert.equal(f.lastFailure(), 'network_failed');

      phase = 2;
      await assert.rejects(f.run(), err => /before the response was complete/.test(`${err.message}\n${err.stderr}`));
      assert.equal(f.stateKeys(), 100, 'the confirmed first batch stays committed');
      assert.equal(f.lastFailure(), 'network_failed');

      phase = 3;
      await f.run();
      assert.equal(f.stateKeys(), 101);
      assert.equal(f.lastFailure(), null);

      phase = 4;
      await f.run();
      assert.equal(f.stateKeys(), 101);
    });

    const withBuckets = received.filter(r => r.buckets > 0);
    assert.deepEqual(withBuckets, [
      // ingest() tries a batch three times before the sync gives up.
      { phase: 1, buckets: 100 }, { phase: 1, buckets: 100 }, { phase: 1, buckets: 100 },
      { phase: 2, buckets: 100 },
      { phase: 2, buckets: 1 }, { phase: 2, buckets: 1 }, { phase: 2, buckets: 1 },
      // Only the batch that never got its answer, then nothing.
      { phase: 3, buckets: 1 },
    ]);
  } finally {
    rmSync(f.dirs.root, { recursive: true, force: true });
  }
});

test('settings responses cut off: without a cached answer nothing is uploaded, with one the sync completes (#243)', { timeout: 60_000 }, async () => {
  for (const cached of [false, true]) {
    const f = fixture();
    let settingsRequests = 0;
    let ingested = 0;
    try {
      await withServer(async (req, res) => {
        if (req.method === 'GET' && req.url.split('?')[0] === '/api/usage/settings') {
          settingsRequests++;
          cut(res);
          return;
        }
        if (req.method === 'POST' && req.url === '/api/usage/ingest') {
          const payload = await readBody(req);
          ingested += payload.buckets.length;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ingested: payload.buckets.length, sessions: 0 }));
          return;
        }
        res.writeHead(404).end();
      }, async apiUrl => {
        writeFileSync(join(f.dirs.config, 'config.json'), JSON.stringify({
          apiKey: 'vbu_sync_cut_test',
          apiUrl,
          hostname: 'sync-cut-test',
          ...(cached ? { lastUploadProject: false, lastUploadProjectApiUrl: apiUrl } : {}),
        }));
        if (cached) {
          await f.run();
          assert.equal(f.lastFailure(), null);
          // The cached answer for this server (projects hidden) stands in.
          assert.equal(ingested, 101);
        } else {
          await assert.rejects(f.run(), err => /SETTINGS_UNAVAILABLE/.test(`${err.message}\n${err.stderr}`));
          assert.equal(f.lastFailure(), 'settings_unavailable');
          assert.equal(ingested, 0);
        }
      });
      assert.equal(settingsRequests, 3, cached ? 'cached' : 'no cache');
    } finally {
      rmSync(f.dirs.root, { recursive: true, force: true });
    }
  }
});
