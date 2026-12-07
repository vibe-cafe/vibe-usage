import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { gunzipSync, gzipSync } from 'node:zlib';
import { encodeIngestBody, fetchAccount, fetchSettings, getJson, retryDelayMs } from '../src/api.js';

async function withServer(handler, run) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}`;
  try {
    return await run(url);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test('ingest encodes client metadata in the gzipped JSON body', () => {
  const client = {
    collectorVersion: '0.10.2',
    surface: 'windows-app',
    surfaceVersion: '0.5.10',
    syncId: '00000000-0000-4000-8000-000000000000',
    batchIndex: 0,
    batchCount: 1,
  };

  const { body, useGzip } = encodeIngestBody([{ source: 'codex' }], { client });
  const received = JSON.parse(gunzipSync(body).toString('utf-8'));

  assert.equal(useGzip, true);
  assert.deepEqual(received.client, client);
  assert.deepEqual(received.buckets, [{ source: 'codex' }]);
});

test('retry delay uses equal jitter instead of synchronized fixed boundaries', () => {
  assert.equal(retryDelayMs(0, () => 0), 500);
  assert.equal(retryDelayMs(0, () => 1), 1000);
  assert.equal(retryDelayMs(1, () => 0), 1000);
  assert.equal(retryDelayMs(1, () => 1), 2000);
});

test('fetchSettings retries transient failures and preserves explicit false', async () => {
  let requests = 0;
  const delays = [];
  await withServer((_req, res) => {
    requests++;
    if (requests < 3) {
      res.writeHead(500).end('temporary');
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ uploadProject: false }));
    }
  }, async url => {
    const result = await fetchSettings(url, 'vbu_test', {
      sleep: async ms => { delays.push(ms); },
      random: () => 0,
    });
    assert.deepEqual(result, { uploadProject: false });
  });
  assert.equal(requests, 3);
  assert.deepEqual(delays, [500, 1000]);
});

test('fetchSettings returns null only after transient retries are exhausted', async () => {
  let requests = 0;
  await withServer((_req, res) => {
    requests++;
    res.writeHead(500).end('temporary');
  }, async url => {
    const result = await fetchSettings(url, 'vbu_test', {
      sleep: async () => {},
      random: () => 0,
    });
    assert.equal(result, null);
  });
  assert.equal(requests, 3);
});

test('fetchSettings does not retry an invalid API key', async () => {
  let requests = 0;
  await withServer((_req, res) => {
    requests++;
    res.writeHead(401).end('nope');
  }, async url => {
    await assert.rejects(
      fetchSettings(url, 'vbu_bad', { sleep: async () => {} }),
      /UNAUTHORIZED/,
    );
  });
  assert.equal(requests, 1);
});

test('fetchAccount names the account a key is bound to', async () => {
  let seenPath = null;
  const account = await withServer((req, res) => {
    seenPath = req.url;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ account: { handle: 'milky2018', name: '布丁大魔王' }, buckets: [] }));
  }, url => fetchAccount(url, 'vbu_test'));

  assert.deepEqual(account, { handle: 'milky2018', name: '布丁大魔王' });
  // Cheapest shape of the call: one day, aggregate only.
  assert.equal(seenPath, '/api/usage?days=1&bucketsOnly=true');
});

test('fetchAccount stays null against an older backend or a transient failure', async () => {
  const missingField = await withServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ buckets: [] }));
  }, url => fetchAccount(url, 'vbu_test'));
  assert.equal(missingField, null);

  const serverError = await withServer((_req, res) => {
    res.writeHead(500).end('boom');
  }, url => fetchAccount(url, 'vbu_test'));
  assert.equal(serverError, null);
});

test('fetchAccount still surfaces an invalid key', async () => {
  await withServer((_req, res) => {
    res.writeHead(401).end('nope');
  }, async url => {
    await assert.rejects(() => fetchAccount(url, 'vbu_bad'), /UNAUTHORIZED/);
  });
});

test('getJson advertises Accept-Encoding: gzip and decodes gzip JSON and error bodies', async () => {
  let seenAcceptEncoding = null;
  const payload = { days: 7, totals: { tokens: 12345 } };
  const okBody = await withServer((req, res) => {
    seenAcceptEncoding = req.headers['accept-encoding'];
    res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
    res.end(gzipSync(Buffer.from(JSON.stringify(payload))));
  }, url => getJson(url, 'vbu_test', '/api/usage?days=7'));

  assert.equal(seenAcceptEncoding, 'gzip');
  assert.deepEqual(okBody, payload);

  const plainBody = await withServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  }, url => getJson(url, 'vbu_test', '/api/usage?days=7'));
  assert.deepEqual(plainBody, payload);

  await withServer((_req, res) => {
    res.writeHead(401, { 'content-encoding': 'gzip' });
    res.end(gzipSync(Buffer.from('{"error":"Unauthorized"}')));
  }, async url => {
    await assert.rejects(() => getJson(url, 'vbu_bad', '/api/usage'), /UNAUTHORIZED/);
  });

  await withServer((_req, res) => {
    res.writeHead(500, { 'content-encoding': 'gzip' });
    res.end(gzipSync(Buffer.from('upstream exploded')));
  }, async url => {
    await assert.rejects(() => getJson(url, 'vbu_test', '/api/usage'), /HTTP 500: upstream exploded/);
  });

  await withServer((_req, res) => {
    res.writeHead(200, { 'content-encoding': 'gzip' });
    res.end(Buffer.from('not-gzip-bytes'));
  }, async url => {
    await assert.rejects(() => getJson(url, 'vbu_test', '/api/usage'), /Invalid gzip response/);
  });
});
