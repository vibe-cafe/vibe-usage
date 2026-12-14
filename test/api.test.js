import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  deleteAllData, encodeIngestBody, fetchAccount, fetchSettings, getJson, ingest, pollDeviceCode,
  registerCodexUltrafastStart, requestDeviceCode, retryDelayMs,
} from '../src/api.js';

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

// #243: a connection that drops after the response headers, before the body
// is complete. Node reports it on the response, not the request; every
// request here used to wait for an 'end' that never came.
function cutAfterHeaders({ chunked = false, status = 200 } = {}) {
  return (req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(status, {
        'content-type': 'application/json',
        ...(chunked ? {} : { 'content-length': '100' }),
      });
      res.write('{"uploadProject":');
      setTimeout(() => res.socket.destroy(), 20);
    });
  };
}

const CUT_REQUESTS = {
  getJson: url => getJson(url, 'vbu_test', '/api/usage/settings', { timeoutMs: 10_000 }),
  ingest: url => ingest(url, 'vbu_test', [], { client: { syncId: 'test' } }),
  deleteAllData: url => deleteAllData(url, 'vbu_test', { hostname: 'host' }),
  requestDeviceCode: url => requestDeviceCode(url, { clientName: 'test', hostname: 'host' }),
  pollDeviceCode: url => pollDeviceCode(url, 'device-code'),
  registerCodexUltrafastStart: url => registerCodexUltrafastStart(url, 'vbu_test', {
    hostname: 'host', proposedStartAt: '2026-12-01T00:00:00.000Z', client: {},
  }),
};

for (const chunked of [false, true]) {
  const framing = chunked ? 'chunked' : 'content-length';
  for (const [name, call] of Object.entries(CUT_REQUESTS)) {
    test(`${name} rejects as a network failure when the ${framing} body is cut off (#243)`, { timeout: 10_000 }, async () => {
      await withServer(cutAfterHeaders({ chunked }), async url => {
        await assert.rejects(call(url), err => {
          assert.equal(err.code, 'ECONNRESET');
          assert.equal(err.statusCode, undefined);
          assert.match(err.message, /before the response was complete/);
          return true;
        });
      });
    });
  }
}

test('fetchSettings retries a cut-off body and fetchAccount falls back to null (#243)', { timeout: 10_000 }, async () => {
  let requests = 0;
  const cut = cutAfterHeaders();
  await withServer((req, res) => {
    requests++;
    if (requests < 3) return cut(req, res);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ uploadProject: true }));
  }, async url => {
    const delays = [];
    const settings = await fetchSettings(url, 'vbu_test', {
      sleep: async ms => { delays.push(ms); },
      random: () => 0,
    });
    assert.deepEqual(settings, { uploadProject: true });
    assert.deepEqual(delays, [500, 1000]);
  });
  assert.equal(requests, 3);

  const account = await withServer(cutAfterHeaders(), url => fetchAccount(url, 'vbu_test'));
  assert.equal(account, null);
});

test('ingest retries a batch whose response body was cut off (#243)', { timeout: 10_000 }, async () => {
  let requests = 0;
  const cut = cutAfterHeaders();
  await withServer((req, res) => {
    requests++;
    if (requests === 1) return cut(req, res);
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  }, async url => {
    assert.deepEqual(await ingest(url, 'vbu_test', []), { ok: true });
  });
  assert.equal(requests, 2);
});

test('response bodies decode a multi-byte character split across chunks', { timeout: 10_000 }, async () => {
  const text = JSON.stringify({ error: '服务端说明' });
  const bytes = Buffer.from(text);
  const split = bytes.indexOf(Buffer.from('务')) + 1; // inside the 3-byte character
  const twoChunks = (req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write(bytes.subarray(0, split));
      setTimeout(() => res.end(bytes.subarray(split)), 20);
    });
  };
  for (const call of [
    url => requestDeviceCode(url, { clientName: 'test', hostname: 'host' }),
    url => ingest(url, 'vbu_test', []),
    url => deleteAllData(url, 'vbu_test'),
    url => getJson(url, 'vbu_test', '/api/usage'),
  ]) {
    assert.deepEqual(await withServer(twoChunks, call), { error: '服务端说明' });
  }
});
