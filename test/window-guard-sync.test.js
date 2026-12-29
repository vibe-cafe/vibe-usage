import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import fs, { mkdtempSync, rmSync, writeFileSync, mkdirSync, utimesSync } from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import zlib, { gunzipSync } from 'node:zlib';

const execFileAsync = promisify(childProcess.execFile);
const home = mkdtempSync(join(tmpdir(), 'window-guard-'));
const saved = { ...process.env };
for (const key of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'APPDATA', 'LOCALAPPDATA',
  'VIBE_USAGE_CONFIG_DIR', 'VIBE_USAGE_STATE_DIR', 'VIBE_USAGE_CACHE_DIR']) process.env[key] = home;
process.env.VIBE_USAGE_MAGPIE_TEST_FILE = join(home, 'ledger.jsonl');
process.env.VIBE_USAGE_SYSTEM_PROXY = '0';
const { parsers } = await import('../src/parsers/index.js');
const { createMagpieContext } = await import('../src/parsers/magpie.js');
const { runSync, DEFERRABLE_SOURCES } = await import('../src/sync.js');
const { runReset } = await import('../src/reset.js');
const { bucketHash, bucketKey, loadState, saveState, stateIdentity, clearState } = await import('../src/state.js');
const { readSyncHistory, sanitizeSyncEntry } = await import('../src/sync-history.js');
const { saveConfig, loadConfig } = await import('../src/config.js');
const { collectDoctorReport, renderDoctorText } = await import('../src/doctor.js');
const originals = { ...parsers };
const clearParsers = () => { for (const source of Object.keys(parsers)) delete parsers[source]; };
test.after(() => {
  clearParsers();
  Object.assign(parsers, originals);
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  rmSync(home, { recursive: true, force: true });
});

const epoch = '1970-01-01T00:00:00.000Z';
const start = '2026-11-05T09:00:00.000Z';
const next = '2026-11-05T09:30:00.000Z';
const ag = 'antigravity';
const tools = ['codex', 'claude-code', 'pi-coding-agent', 'omp', 'opencode'];
function bucket(model, inputTokens, bucketStart = start, project = 'project', source = ag) {
  return { source, model, inputTokens, bucketStart, project, totalTokens: inputTokens };
}
const history = () => readSyncHistory().entries[0];
const rowKey = row => JSON.stringify(row.slice(0, 2));
const sum = row => row.slice(2).reduce((a, b) => a + b, 0);

function isolate(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const before = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (before === undefined) delete process.env[key];
      else process.env[key] = before;
    });
  }
}

// Stand-in for the service's cumulative UPSERT and compare-before-write.
// No CLI digest or receipt implementation is shared with this server.
function reconcile(table, w, groupRenames) {
  const id = w.source + w.bucketStart;
  const original = table.get(id) || new Map();
  const after = new Map(original);
  const held = code => ({ id: w.id, status: 'held', code, written: 0 });
  let written = 0;
  for (const row of w.changed) {
    const old = original.get(rowKey(row));
    if (old && sum(old) > sum(row)) return held('row_regression');
    if (JSON.stringify(old) !== JSON.stringify(row)) written++;
    after.set(rowKey(row), row);
  }
  // The service drops a routing group only while each token kind keeps its sum
  // in every project.
  const total = rows => {
    const projects = {};
    for (const [project, , ...counts] of rows.values()) {
      projects[project] = counts.map((n, i) => n + (projects[project]?.[i] ?? 0));
    }
    return JSON.stringify(Object.entries(projects).sort());
  };
  const kept = new Map([...after].filter(([key, row]) => !/(^|\/)group\//.test(row[1])
    || !w.changed.some(changed => changed[0] === row[0]) || w.changed.some(changed => rowKey(changed) === key)));
  if (groupRenames && after.size > w.rowCount && total(kept) === total(original)) {
    for (const key of after.keys()) if (!kept.has(key)) after.delete(key);
  }
  if (after.size !== w.rowCount) return held(after.size > w.rowCount ? 'retained_rows' : 'missing_base');
  const cmp = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
  const rows = [...after.values()].sort((a, b) => cmp(a[0], b[0]) || cmp(a[1], b[1]));
  if (createHash('sha256').update(JSON.stringify(rows)).digest('hex') !== w.targetSha256) return held('snapshot_mismatch');
  table.set(id, after);
  return { id: w.id, status: 'accepted', code: written ? 'applied' : 'already_current', written };
}

async function fixture(t) {
  clearState();
  clearParsers();
  rmSync(process.env.VIBE_USAGE_MAGPIE_TEST_FILE, { force: true });
  const guard = { version: 1, hostname: 'machine', enrollmentEnabled: true, resetGeneration: 3,
    antigravity: { rule: 'ag-call-v1', enabled: false },
    magpie: { rule: 'mg-tier-v2', sources: Object.fromEntries(tools.map(tool =>
      [tool, { startAt: null, candidateStartAt: epoch }])) } };
  const table = new Map();
  const f = { table, guard, rows: [], bodies: [], settings: { uploadProject: true, windowGuard: guard,
    codexUltrafast: { startAt: epoch } }, queries: [], stderr: '', revision: 1 };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const reply = (value, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (url.pathname === '/api/usage/settings') {
      f.queries.push(url.search);
      f.onSettings?.();
      return reply(f.settings, f.settingsStatus);
    }
    if (url.pathname !== '/api/usage/ingest') return reply({}, 404);
    if (req.method === 'DELETE') {
      if (f.deleteFailed) return reply({}, 400);
      table.clear();
      guard.resetGeneration++;
      for (const item of Object.values(guard.magpie.sources)) if (item.startAt) item.startAt = epoch;
      return reply({ deleted: 1 });
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const body = JSON.parse(req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw);
    f.bodies.push(body);
    if (f.race) return f.race(body, reply);
    if (f.error) return reply(f.error.body, f.error.status);
    let refused = 0;
    for (const b of body.buckets) {
      if (b.source === ag ? guard.antigravity.enabled : guard.magpie.sources[b.source]?.startAt) {
        refused++;
        continue;
      }
      const key = b.source + b.bucketStart;
      const row = [b.project, b.model, b.inputTokens, b.outputTokens ?? 0, b.cachedInputTokens ?? 0,
        b.reasoningOutputTokens ?? 0, b.cacheCreation5mTokens ?? 0, b.cacheCreation1hTokens ?? 0];
      if (!table.has(key)) table.set(key, new Map());
      table.get(key).set(rowKey(row), row);
    }
    const result = { ingested: body.buckets.length - refused, sessions: body.sessions?.length || 0,
      ...(body.activity && { activity: body.activity.length }) };
    if (refused) Object.assign(result, { code: 'window_guard_required', refused: { buckets: refused } });
    if (body.windowGuard) {
      const { scopes, windows } = body.windowGuard;
      result.windowGuard = { version: 1, resetGeneration: guard.resetGeneration,
        scopes: scopes.map(({ source, rule, startAt }) => {
          if (source === ag) {
            guard.antigravity.enabled = true;
            return { source, rule, enabled: true };
          }
          guard.magpie.sources[source] = { startAt };
          return { source, rule, startAt };
        }),
        windows: windows.map(w => reconcile(table, w, f.groupRenames)) };
      for (const w of result.windowGuard.windows) result.ingested += w.written;
    }
    f.modify?.(result);
    reply(result, refused ? 409 : 200);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const apiUrl = 'http://127.0.0.1:' + server.address().port;
  saveConfig({ hostname: 'machine', apiUrl, apiKey: 'vbu_fixture', magpieStartAt: 'none' });
  // Keep CLI status lines out of node:test's output stream.
  t.mock.method(console, 'log', () => {});
  const stderr = process.stderr.write;
  process.stderr.write = s => { f.stderr += s; return true; };
  t.after(() => {
    process.stderr.write = stderr;
    server.closeAllConnections();
    server.close();
  });
  f.sync = () => runSync({ quiet: true, throws: true });
  f.fail = () => assert.rejects(f.sync(), { code: 'WINDOW_GUARD_HELD' });
  f.total = (source = ag, time = start) => [...table.get(source + time).values()].reduce((n, row) => n + sum(row), 0);
  parsers[ag] = async ({ callModels }) => {
    f.callModels = callModels;
    return { buckets: structuredClone(f.rows), sessions: f.sessions || [], info: { revision: f.revision }, ...f.extra };
  };
  return f;
}

for (const [before, after, code] of [
  [44095, [['unknown', 44095]], 'retained_rows'],
  [100, [['High', 60], ['unknown', 40]], 'row_regression'],
]) test('upgrade preserves ' + before + ' on ' + code + ' and advances an unrelated half hour', async t => {
  const f = await fixture(t);
  delete f.settings.windowGuard;
  f.rows = [bucket('High', before)];
  await f.sync();
  assert.equal(f.callModels, undefined);
  const hashes = rows => Object.fromEntries(rows.map(b => [bucketKey({ ...b, hostname: 'machine' }), bucketHash(b)]));
  const uploaded = hashes([...f.rows, bucket('Medium', 33, next)]);
  f.settings.windowGuard = f.guard;
  f.revision++;
  f.rows = [...after.map(([m, n]) => bucket(m, n)), bucket('Medium', 33, next)];
  const decisions = [];
  f.modify = result => decisions.push(result.windowGuard.windows[0].code);
  assert.equal(await f.sync(), 1);
  assert.equal(f.callModels, true);
  assert.deepEqual(decisions, [code]);
  assert.deepEqual([...f.table.get(ag + start).values()].map(row => row[1]), ['High']);
  assert.equal(f.total(), before);
  assert.equal(f.total(ag, next), 33);
  assert.equal(history().result, 'success');
  assert.equal(history().failure, null);
  assert.equal(history().uploaded.buckets, 1);
  assert.equal(history().tools[ag].warnings, undefined);
  assert.deepEqual(history().tools[ag].windowGuard, { accepted: 1, retainedHistory: 1, held: 0, rejected: 0, reasons: {} });
  assert.doesNotMatch(f.stderr, /暂未更新|部分完成|同步未完成/);
  const state = loadState();
  assert.equal(state.parserMeta[ag].revision, 2);
  assert.deepEqual(state.buckets, uploaded);
  const marker = () => ({ mode: 'retained', targetSha256: f.bodies.at(-1).windowGuard.windows[0].targetSha256 });
  assert.deepEqual(Object.values(state.windowRetries), [marker()]);
  assert.equal(f.bodies[1].buckets.length, 0);
  assert.equal(f.bodies[1].windowGuard.scopes[0].action, 'enroll');
  const doctor = () => collectDoctorReport({ probe: async () => ({ ok: true, latencyMs: 1 }),
    daemon: () => ({ installed: false, platform: 'test' }) });
  const report = await doctor();
  assert.deepEqual(report.tools.find(tool => tool.id === ag).lastSync.windowGuard, history().tools[ag].windowGuard);
  assert.equal(report.tools.find(tool => tool.id === ag).uploaded.buckets, 2);
  assert.match(renderDoctorText(report), /Antigravity.*云端沿用原值的时间段 1 个/);
  assert.doesNotMatch(renderDoctorText(report), /暂未更新|部分完成|upload_withheld/);
  assert.ok(f.queries.every(q => q === '?hostname=machine&windowGuard=1'));
  assert.equal(await f.sync(), 0);
  assert.equal(history().result, 'success');
  assert.equal(history().tools[ag].windowGuard, undefined);
  assert.deepEqual(loadState().buckets, uploaded);
  assert.equal(f.bodies.length, 2);

  // A late token in this half hour cannot land while the attribution conflicts.
  f.rows[0] = bucket(after[0][0], after[0][1] + 1);
  assert.equal(await f.sync(), 0);
  assert.equal(f.bodies[2].windowGuard.scopes[0].action, 'check');
  assert.deepEqual(f.bodies[2].windowGuard.windows.map(w => w.bucketStart), [start]);
  assert.deepEqual(decisions, [code, code]);
  assert.equal(f.total(), before, 'the extra token is missing from the retained cloud total');
  assert.deepEqual(loadState().buckets, uploaded);
  assert.deepEqual(Object.values(loadState().windowRetries), [marker()]);
  assert.notDeepEqual(loadState().windowRetries, state.windowRetries);
  assert.equal(history().result, 'success');
  assert.equal(history().tools[ag].windowGuard.retainedHistory, 1);
  await f.sync();
  assert.equal(f.bodies.length, 3);
  f.modify = null;
  await resetLocal();
  assert.equal(loadState().windowRetries, undefined);
  assert.deepEqual(loadState().buckets, hashes(f.rows));
  assert.deepEqual([...f.table.get(ag + start).values()].map(row => row[1]), after.map(([model]) => model));
  assert.equal(f.total(), before + 1);
  assert.equal(f.total(ag, next), 33);
});

// Until 2026-12 the server dropped such rows and the CLI recorded them anyway.
for (const guarded of [false, true]) test(`rows over the former server caps are sent once more, ${guarded ? 'as windows' : 'as buckets'}`, async t => {
  const f = await fixture(t);
  if (guarded) f.guard.antigravity.enabled = true;
  else delete f.settings.windowGuard;
  const small = bucket('small', 100);
  const later = bucket('small', 200, '2026-11-05T10:00:00.000Z');
  const output = { ...bucket('output', 1), outputTokens: 30_000_000, reasoningOutputTokens: 6_000_000, totalTokens: 36_000_001 };
  const cached = { ...bucket('cached', 1, next), cachedInputTokens: 6_700_000_000, totalTokens: 6_700_000_001 };
  f.rows = [small, output, cached, later];
  // state.json as 0.15.x left it: all four recorded, the large two never stored.
  const oldHash = b => createHash('sha256').update([b.inputTokens, b.outputTokens || 0, b.cachedInputTokens || 0,
    b.reasoningOutputTokens || 0, b.totalTokens, 0, 0].join('\u0000')).digest('hex').slice(0, 16);
  saveState({ buckets: Object.fromEntries(f.rows.map(b => [bucketKey({ ...b, hostname: 'machine' }), oldHash(b)])),
    sessions: {} }, stateIdentity(loadConfig()));
  for (const b of [small, later]) {
    const row = [b.project, b.model, b.inputTokens, 0, 0, 0, 0, 0];
    f.table.set(ag + b.bucketStart, new Map([[rowKey(row), row]]));
  }
  await f.sync();
  assert.equal(f.bodies.length, 1);
  const sent = guarded ? f.bodies[0].windowGuard.windows.flatMap(w => w.changed.map(row => row[1])) : f.bodies[0].buckets.map(b => b.model);
  assert.deepEqual(sent.sort(), ['cached', 'output']);
  assert.equal(f.total(), 36_000_101);
  assert.equal(f.total(ag, next), 6_700_000_001);
  await f.sync();
  assert.equal(f.bodies.length, 1, 'nothing is sent the second time');
});

test('a permanent Antigravity split exits cleanly on upgrade and three more CLI syncs', async t => {
  const f = await fixture(t);
  mkdirSync(join(home, '.gemini', ag), { recursive: true });
  delete f.settings.windowGuard;
  // Each invocation starts a new CLI process. Only the synthetic calls are visible.
  const command = `
    import { run } from './src/index.js';
    import { parsers } from './src/parsers/index.js';
    import { aggregateToBuckets } from './src/parsers/aggregate.js';
    import { mergeCascadeUsage } from './src/parsers/antigravity.js';
    for (const id of Object.keys(parsers)) delete parsers[id];
    parsers.antigravity = async ({ callModels }) => {
      const calls = mergeCascadeUsage([{ displayName: 'High', inputTokens: 60, responseId: 'a' }],
        { usages: [{ usage: { inputTokens: 40, responseId: 'b' }, retryUsages: [] }] }, callModels);
      return aggregateToBuckets(calls.map(call => ({ ...call, source: 'antigravity',
        project: 'p', timestamp: new Date('${start}') })));
    };
    await run(['sync']);
  `;
  const sync = () => execFileAsync(process.execPath, ['--input-type=module', '-e', command]);
  await sync();
  f.settings.windowGuard = f.guard;
  const { stderr } = await sync();
  assert.doesNotMatch(stderr, /暂未更新|部分完成|同步未完成/);
  assert.equal(history().tools[ag].windowGuard.retainedHistory, 1);
  const { stdout } = await execFileAsync(process.execPath, ['bin/vibe-usage.js', 'status']);
  assert.match(stdout, /Antigravity.*云端沿用原值的时间段 1 个/);
  assert.match(stdout, /Antigravity.*已上传 1 buckets \/ 0 sessions/);
  assert.equal(history().uploaded.buckets, 0);
  assert.doesNotMatch(stdout, /暂未更新|! .*Antigravity/);
  for (let i = 0; i < 3; i++) {
    await sync();
    assert.equal(history().result, 'success');
    assert.equal(history().tools[ag].windowGuard, undefined);
    assert.equal(f.bodies.length, 2);
    assert.equal(f.total(), 100);
  }
  const status = await execFileAsync(process.execPath, ['bin/vibe-usage.js', 'status']);
  assert.doesNotMatch(status.stdout, /云端沿用/);
  assert.match(status.stdout, /Antigravity.*已上传 1 buckets \/ 0 sessions/);
});

for (const [source, high, medium, corrected] of [
  [ag, 'High', 'Medium', 'unknown'],
  ['codex', 'group/lab', 'group/other', 'magpie/codex/lab'],
]) for (const scenario of ['split', 'split and rename', 'split and Cursor progress']) {
  test('0.15.18 daemon and current CLI share retained ' + source + ' history: ' + scenario, async t => {
    const f = await fixture(t);
    const rename = scenario === 'split and rename';
    const cursor = scenario === 'split and Cursor progress';
    const row = (model, tokens, at = start) => bucket(model, tokens, at, 'project', source);
    const original = [row(high, 100)];
    const target = [row(high, 60), row(corrected, 40)];
    if (rename) {
      original.push(row(medium, 23, next));
      target.push(row(corrected, 23, next));
    }
    // Optional real 0.15.18 checkout. Otherwise use the legacy sync path
    // and emulate the fields its state writer drops on an unrelated save.
    const older = process.env.VIBE_USAGE_AG_OLDER_CHECKOUT;
    async function sync(legacy, round) {
      if (legacy) delete f.settings.windowGuard;
      else f.settings.windowGuard = f.guard;
      const command = `
        import { parsers } from './src/parsers/index.js';
        import { runSync } from './src/sync.js';
        for (const id of Object.keys(parsers)) delete parsers[id];
        parsers['${source}'] = async () => ${JSON.stringify(legacy ? original : target)};
        if (${round > 0}) parsers.hermes = async () => Array.from({ length: 103 }, (_, i) => ({
          source: 'hermes', project: 'p', model: 'm' + i, bucketStart: '${start}', inputTokens: 1, totalTokens: 1,
        }));
        if (${legacy && cursor}) parsers.cursor = async () => ({ buckets: [], info: { revision: ${round} } });
        await runSync({ quiet: true, surface: '${legacy ? 'daemon' : 'cli'}' });
      `;
      await execFileAsync(process.execPath, ['--input-type=module', '-e', command], {
        cwd: legacy && older ? older : process.cwd(),
      });
      if (legacy && !older && (round === 1 || cursor)) {
        const state = loadState();
        delete state.windowRetries;
        saveState(state, stateIdentity(loadConfig()));
      }
      assert.equal(history().result, 'success');
    }
    await sync(true, 0);
    await sync(false, 0);
    assert.equal(history().tools[source].windowGuard.retainedHistory, original.length);
    for (let round = 1; round <= 4; round++) {
      const offset = f.bodies.length;
      await sync(true, round);
      const batches = f.bodies.slice(offset);
      assert.deepEqual(batches.map(b => b.buckets.length), round === 1 ? [100, 3] : []);
      assert.ok(batches.every(b => b.buckets.every(row => row.source === 'hermes')));
      assert.equal(f.total('hermes'), 103);
      const rewritten = round === 1 || cursor;
      assert.equal(loadState().windowRetries === undefined, rewritten);
      await sync(false, round);
      assert.equal(f.bodies.length, offset + batches.length + Number(rewritten));
      assert.equal(history().tools[source].windowGuard?.retainedHistory, rewritten ? original.length : undefined);
      assert.equal(history().uploaded.buckets, 0);
      for (const b of original) {
        assert.equal(f.total(source, b.bucketStart), b.totalTokens);
        assert.deepEqual([...f.table.get(source + b.bucketStart).values()].map(row => row[1]), [b.model]);
      }
    }
  });
}

test('growth in a split half hour is rechecked against the original cloud rows', async t => {
  const f = await fixture(t);
  f.rows = [bucket('High', 100)];
  await f.sync();
  const uploaded = loadState().buckets;
  for (const tokens of [40, 41]) {
    f.rows = [bucket('High', 60), bucket('unknown', tokens)];
    assert.equal(await f.sync(), 0);
    assert.equal(history().tools[ag].windowGuard.retainedHistory, 1);
    assert.deepEqual(loadState().buckets, uploaded);
    assert.equal(f.total(), 100);
  }
  f.rows[0] = bucket('High', 120);
  assert.equal(await f.sync(), 2);
  assert.equal(f.total(), 161);
  assert.equal(loadState().windowRetries, undefined);
  await f.sync();
  assert.equal(f.bodies.length, 4);
});

for (const [source, corrected] of [[ag, 'unknown'], ['codex', 'magpie/codex/lab']]) test(source
  + ': a retained half hour and a retryable delta in the same batch stay separate', async t => {
  const f = await fixture(t);
  const row = (model, tokens, at) => bucket(model, tokens, at, 'project', source);
  if (source !== ag) {
    f.guard.magpie.sources[source].startAt = epoch;
    parsers[source] = parsers[ag];
    delete parsers[ag];
  }
  f.rows = [row('High', 100), row('High', 60, next), row(corrected, 40, next)];
  await f.sync();
  // A separate writer grew High. Only the other row changed locally, so the
  // server detects the regression on the full retry after a digest mismatch.
  const cloud = f.table.get(source + next);
  cloud.get(rowKey(['project', 'High']))[2] = 100;
  f.rows[0] = row(corrected, 100);
  f.rows[2] = row(corrected, 41, next);
  f.revision++;
  await f.fail();
  assert.deepEqual(history().tools[source].windowGuard, {
    accepted: 0, retainedHistory: 1, held: 1, rejected: 0, reasons: { snapshot_mismatch: 1 },
  });
  assert.equal(history().tools[source].warnings.upload_withheld, 1);
  assert.equal(loadState().parserMeta[source].revision, 1);
  const modes = () => Object.values(loadState().windowRetries).map(hint => hint.mode).sort();
  assert.deepEqual(modes(), ['full', 'retained']);
  assert.match(f.stderr, /暂未更新的时间段 1 个/);
  assert.equal(await f.sync(), 0);
  const { windows } = f.bodies.at(-1).windowGuard;
  assert.deepEqual(windows.map(w => w.bucketStart), [next]);
  assert.equal(windows[0].changed.length, 2);
  assert.equal(history().tools[source].windowGuard.retainedHistory, 1);
  assert.equal(history().result, 'success');
  assert.equal(loadState().parserMeta[source].revision, 2);
  assert.deepEqual(modes(), ['retained', 'retained']);
  assert.equal(f.total(source, next), 140);
  await f.sync();
  assert.equal(f.bodies.length, 3);
});

test('a competing enrollment after settings changes the cut, rebind re-reads it before retry', async t => {
  const f = await fixture(t);
  const seen = [];
  parsers.omp = async ({ magpie }) => {
    magpie.sources.add('omp');
    const cut = magpie.tierCuts.get('omp');
    seen.push(cut);
    return [bucket(cut ? 'ordinary' : 'routed', 100, start, 'p', 'omp')];
  };
  f.race = (body, reply) => {
    f.guard.magpie.sources.omp = { startAt: next };
    reply({ ingested: 0, sessions: 0, windowGuard: { version: 1, resetGeneration: 3,
      scopes: [{ source: 'omp', rule: 'mg-tier-v2', startAt: next }],
      windows: [{ id: body.windowGuard.windows[0].id, status: 'held', code: 'cut_changed', written: 0 }] } });
  };
  await f.fail();
  assert.equal(history().tools.omp.windowGuard.reasons.cut_changed, 1);
  assert.deepEqual(loadState().buckets, {});
  f.race = null;
  saveConfig({ ...loadConfig(), apiKey: 'vbu_fixture_rotated' });
  await f.sync();
  assert.deepEqual(seen, [0, Date.parse(next)]);
  assert.equal(f.bodies[1].windowGuard.windows[0].format, 'mg-legacy');
  assert.equal(f.total('omp'), 100);
  assert.doesNotMatch(JSON.stringify([loadState(), loadConfig()]), /mg-tier-v2|candidateStartAt/);
});

test('already duplicated history gains no third row, real independent growth is allowed', async t => {
  const f = await fixture(t);
  delete f.settings.windowGuard;
  f.rows = [bucket('High', 44095), bucket('Medium', 44095), bucket('High', 100, next)];
  await f.sync();
  f.settings.windowGuard = f.guard;
  f.rows = [bucket('unknown', 44095), bucket('High', 100, next), bucket('Medium', 40, next)];
  await f.sync();
  assert.equal(history().tools[ag].windowGuard.retainedHistory, 1);
  assert.equal(f.total(), 88190);
  assert.equal(f.total(ag, next), 140);
  assert.equal(f.bodies[1].windowGuard.windows[1].changed.length, 1);
});

test('lost response, replay, missing base and full retry, then removal only', async t => {
  const f = await fixture(t);
  f.rows = [bucket('High', 100), bucket('Medium', 20)];
  f.modify = r => delete r.windowGuard;
  await f.fail();
  assert.deepEqual(loadState().buckets, {});
  assert.equal(history().tools[ag].windowGuard.reasons.invalid_receipt, 1);
  f.modify = null;
  assert.equal(await f.sync(), 0);
  assert.equal(Object.keys(loadState().buckets).length, 2);
  f.table.clear();
  f.rows[0] = bucket('High', 103);
  await f.fail();
  assert.equal(f.bodies.at(-1).windowGuard.windows[0].changed.length, 1);
  assert.equal(history().tools[ag].windowGuard.reasons.missing_base, 1);
  assert.equal(Object.values(loadState().windowRetries)[0].mode, 'full');
  await f.sync();
  assert.equal(f.bodies.at(-1).windowGuard.windows[0].changed.length, 2);
  assert.equal(loadState().windowRetries, undefined);
  const uploaded = loadState().buckets;
  f.rows.pop();
  await f.sync();
  assert.deepEqual(f.bodies.at(-1).windowGuard.windows[0].changed, []);
  assert.equal(history().tools[ag].windowGuard.retainedHistory, 1);
  assert.deepEqual(loadState().buckets, uploaded);
  assert.equal(f.total(), 123);
  await f.sync();
  assert.deepEqual(loadState().buckets, uploaded);
  assert.equal(history().tools[ag].windowGuard, undefined);
  f.extra = { skipped: true };
  f.rows = [];
  await f.fail();
  assert.deepEqual(loadState().buckets, uploaded);
  assert.equal(Object.values(loadState().windowRetries)[0].mode, 'retained');
  f.extra = {};
  await f.sync();
  assert.deepEqual(loadState().buckets, {});
  assert.equal(loadState().windowRetries, undefined);
});

for (const fault of ['legacy', 'T3', 'Orca', 'extra', 'missing', 'official']) {
  test('real Antigravity stores with read failure in ' + fault, async t => {
    let DatabaseSync;
    try { ({ DatabaseSync } = await import('node:sqlite')); }
    catch { return t.skip('node:sqlite unavailable'); }
    const f = await fixture(t);
    const root = mkdtempSync(join(home, 'antigravity-'));
    const official = join(root, '.gemini', 'antigravity-cli', 'conversations');
    const extra = join(root, 'configured', 'conversations');
    isolate(t, { ORCA_CONFIG_DIR: join(root, 'orca') });
    const dir = {
      T3: join(root, '.t3', 'userdata', 'providers', ag, 'profile', 'app', 'conversations'),
      Orca: join(root, 'orca', 'agy-sessions', 'one', 'conversations'), extra,
    }[fault] ?? official;
    mkdirSync(official, { recursive: true });
    mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(join(official, 'healthy.db'));
    // steps.metadata with source 2, timestamp=start, usage.inputTokens=777.
    db.exec("CREATE TABLE steps(idx INTEGER, metadata BLOB); CREATE TABLE gen_metadata(idx INTEGER, data BLOB);" +
      "INSERT INTO steps VALUES (1, x'0a0608908bb1d70618024a03108906')");
    db.close();
    if (fault === 'legacy') {
      const mock = t.mock.method(childProcess, 'execSync', () => '');
      syncBuiltinESMExports();
      t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
      writeFileSync(join(dir, 'old.pb'), 'opaque');
    } else if (fault !== 'missing') writeFileSync(join(dir, 'broken.db'), 'not sqlite');
    // A larger but corrupt duplicate must not displace the healthy copy.
    if (fault === 'T3') writeFileSync(join(dir, 'healthy.db'), Buffer.alloc(32768, 1));
    parsers[ag] = opts => originals[ag]({ ...opts, home: root,
      extraRoots: ['missing', 'extra'].includes(fault) ? [extra] : [] });
    if (fault === 'official') {
      await f.fail();
      assert.equal(f.table.size, 0);
      assert.equal(history().tools[ag].windowGuard.reasons.incomplete_read, 1);
      return;
    }
    await f.sync();
    assert.equal(f.total(), 777);
    assert.ok(f.stderr.includes('antigravity:'));
    await f.sync();
    assert.equal(f.bodies.length, 1);
  });
}

test('guard and client normalize the same host without rewriting local upload keys', async t => {
  const f = await fixture(t);
  saveConfig({ ...loadConfig(), hostname: ' machine ' });
  f.rows = [bucket('High', 777)];
  await f.sync();
  assert.equal(f.queries[0], '?hostname=machine&windowGuard=1');
  assert.equal(f.bodies[0].client.hostname, 'machine');
  assert.equal(f.bodies[0].windowGuard.hostname, 'machine');
  assert.deepEqual(Object.keys(loadState().buckets), [ag + '|High|project| machine |' + start]);
  await f.sync();
  assert.equal(f.bodies.length, 1);
});

test('privacy mapping precedes proof, no local evidence in body or diagnostics', async t => {
  const f = await fixture(t);
  f.settings.uploadProject = false;
  f.rows = [bucket('High', 60, start, 'private-A'), bucket('High', 40, start, 'private-B')];
  f.modify = r => { r.windowGuard.windows[0].code = 'private-server-text'; };
  await f.fail();
  const body = f.bodies[0];
  assert.deepEqual(Object.keys(body.windowGuard).sort(),
    ['hostname', 'resetGeneration', 'scopes', 'uploadProject', 'version', 'windows']);
  assert.deepEqual(body.windowGuard.scopes, [{ source: ag, rule: 'ag-call-v1', action: 'enroll' }]);
  assert.deepEqual(Object.keys(body.windowGuard.windows[0]).sort(),
    ['bucketStart', 'changed', 'format', 'id', 'rowCount', 'source', 'targetSha256']);
  assert.equal(body.windowGuard.uploadProject, false);
  assert.deepEqual(body.windowGuard.windows[0].changed, [['unknown', 'High', 100, 0, 0, 0, 0, 0]]);
  assert.doesNotMatch(JSON.stringify([body, history(), f.stderr]), /private-|response_id|tier_sent|ledger.jsonl|vbu_fixture/);
  const raw = structuredClone(history());
  raw.tools[ag].windowGuard = { accepted: -3, retainedHistory: 'private-value', held: 1, rejected: 'oops',
    reasons: { invalid_window: 1, 'private-code': 10, ledger_pending: -1 }, private: 'private-value' };
  for (const source of [...tools, 'grok']) raw.tools[source] = { windowGuard: { retainedHistory: 12 } };
  for (const source of tools) assert.equal(sanitizeSyncEntry(raw).tools[source].windowGuard.retainedHistory, 12);
  assert.equal(sanitizeSyncEntry(raw).tools.grok.windowGuard.retainedHistory, undefined);
  assert.deepEqual(sanitizeSyncEntry(raw).tools[ag].windowGuard,
    { accepted: 0, held: 1, rejected: 0, reasons: { invalid_window: 1 } });
});

test('no participating tools, no change to ordinary uploads or idle runs', async t => {
  const f = await fixture(t);
  parsers.omp = async () => [bucket('native', 50, start, 'p', 'omp')];
  await f.sync();
  assert.equal(f.bodies[0].windowGuard, undefined);
  assert.equal(f.bodies[0].buckets[0].model, 'native');
  await f.sync();
  assert.equal(f.bodies.length, 1);
});

test('a confirmed legacy response can still get 409 after enrollment, other data commits', async t => {
  const f = await fixture(t);
  f.rows = [bucket('High', 100)];
  await f.sync();
  const old = loadState().buckets;
  f.rows[0] = bucket('new-label', 103);
  parsers.grok = async () => [bucket('grok-4-fast', 17, start, 'x', 'grok')];
  f.sessions = [{ source: ag, sessionHash: 'session', project: 'p', activeSeconds: 5 }];
  delete f.settings.windowGuard;
  await f.fail();
  assert.equal(history().tools[ag].windowGuard.reasons.window_guard_required, 1);
  assert.equal(f.total(), 100);
  assert.equal(loadState().buckets[Object.keys(old)[0]], Object.values(old)[0]);
  assert.equal(Object.keys(loadState().sessions).length, 1);
  assert.ok(Object.keys(loadState().buckets).some(k => k.startsWith('grok|')));
  f.settings.windowGuard = f.guard;
  f.rows[0] = bucket('High', 103);
  await f.sync();
  assert.equal(f.total(), 103);
});

for (const uploadProject of [true, false]) {
  test('cached privacy counts changed windows only, uploadProject=' + uploadProject, async t => {
    const f = await fixture(t);
    f.settings.uploadProject = uploadProject;
    f.rows = [bucket('High', 60, start, 'a'), bucket('High', 40, start, 'b'), bucket('Medium', 25, next)];
    f.sessions = [{ source: ag, sessionHash: 'one', project: 'a', activeSeconds: 1 }];
    await f.sync();
    const before = loadState();
    f.settingsStatus = 400;
    f.revision++;
    f.sessions = [{ ...f.sessions[0], activeSeconds: 2 }];
    assert.equal(await f.sync(), 0);
    assert.equal(history().result, 'success');
    assert.equal(history().tools[ag].windowGuard, undefined);
    assert.equal(history().tools[ag].warnings, undefined);
    assert.deepEqual(loadState(), before);
    assert.equal(f.bodies.length, 1);

    f.rows[0] = bucket('High', 61, start, 'a');
    f.rows[1] = bucket('High', 41, start, 'b');
    await f.fail();
    assert.deepEqual(history().tools[ag].windowGuard.reasons, { invalid_settings: 1 });
    assert.match(f.stderr, /暂未更新的时间段 1 个（上传设置不可用 1）/);
    assert.deepEqual(loadState(), before);
    assert.equal(f.bodies.length, 1);

    f.settingsStatus = 200;
    await f.sync();
    assert.deepEqual(f.bodies[1].windowGuard.windows.map(w => w.bucketStart), [start]);
    assert.equal(f.total(), 102);
    assert.equal(f.bodies[1].sessions[0].activeSeconds, 2);
    assert.equal(loadState().parserMeta[ag].revision, 2);
    await f.sync();
    assert.equal(f.bodies.length, 2);
  });
}

test('a settled target stays quiet during a settings outage until it changes', async t => {
  const f = await fixture(t);
  f.rows = [bucket('High', 100)];
  await f.sync();
  f.rows = [bucket('High', 60), bucket('unknown', 40)];
  await f.sync();
  const before = loadState();
  f.settingsStatus = 400;
  await f.sync();
  assert.equal(history().tools[ag].windowGuard, undefined);
  assert.deepEqual(loadState(), before);
  f.rows[1] = bucket('unknown', 41);
  await f.fail();
  assert.deepEqual(history().tools[ag].windowGuard.reasons, { invalid_settings: 1 });
  assert.equal(f.bodies.length, 2);
  assert.deepEqual(loadState(), before);
  f.settingsStatus = 200;
  await f.sync();
  assert.equal(history().tools[ag].windowGuard.retainedHistory, 1);
  assert.equal(f.total(), 100);
});

test('cached privacy defers session-only changes without failing or advancing progress', async t => {
  const f = await fixture(t);
  await f.sync();
  const before = loadState();
  f.settingsStatus = 400;
  f.revision++;
  f.sessions = [{ source: ag, sessionHash: 'one', activeSeconds: 3 }];
  assert.equal(await f.sync(), 0);
  assert.equal(history().result, 'success');
  assert.equal(f.bodies.length, 0);
  assert.deepEqual(loadState(), before);
  f.settingsStatus = 200;
  await f.sync();
  assert.equal(f.bodies[0].sessions[0].activeSeconds, 3);
  assert.equal(loadState().parserMeta[ag].revision, 2);
});

for (const failIngest of [false, true]) {
  test('cached privacy holds enrolled Antigravity when ingest ' + (failIngest ? 'fails' : 'succeeds'), async t => {
    const f = await fixture(t);
    parsers[ag] = async ({ callModels }) => ({
      buckets: [bucket(callModels ? 'unknown' : 'High', 100), ...f.rows],
      sessions: [{ source: ag, sessionHash: 'one', activeSeconds: f.revision }],
      info: { revision: f.revision },
    });
    await f.sync();
    assert.equal(f.guard.antigravity.enabled, true);
    const before = loadState();
    assert.deepEqual(Object.keys(before.buckets), [ag + '|unknown|project|machine|' + start]);

    f.settingsStatus = 400;
    f.rows.push(bucket('Medium', 10, next));
    f.revision++;
    parsers.grok = async () => [bucket('grok-4-fast', 17, start, 'x', 'grok')];
    if (failIngest) {
      f.error = { status: 400, body: {} };
      await assert.rejects(f.sync(), /HTTP 400/);
    } else {
      await f.fail();
      assert.equal(history().result, 'partial');
      assert.equal(history().uploaded.buckets, 1);
    }
    assert.equal(f.bodies.length, 2);
    assert.deepEqual(f.bodies[1].buckets.map(b => b.source), ['grok']);
    assert.equal(f.bodies[1].windowGuard, undefined);
    assert.equal(f.bodies[1].sessions, undefined);
    assert.deepEqual(history().tools[ag].windowGuard.reasons, { invalid_settings: 2 });
    assert.doesNotMatch(f.stderr, /请升级采集器/);
    const during = loadState();
    const keys = Object.entries(during.buckets).filter(([key]) => key.startsWith(ag + '|'));
    assert.deepEqual(Object.fromEntries(keys), before.buckets);
    assert.deepEqual(during.sessions, before.sessions);
    assert.deepEqual(during.parserMeta, before.parserMeta);

    f.settingsStatus = 200;
    f.error = null;
    await f.sync();
    assert.deepEqual(f.bodies[2].windowGuard.windows.map(w => w.bucketStart), [next]);
    assert.deepEqual(f.bodies[2].buckets.map(b => b.source), failIngest ? ['grok'] : []);
    assert.equal(f.bodies[2].sessions[0].activeSeconds, 2);
    assert.equal(loadState().parserMeta[ag].revision, 2);
    await f.sync();
    assert.equal(f.bodies.length, 3);
  });
}

test('cached privacy holds both a current Magpie match and a previous local Magpie model', async t => {
  const f = await fixture(t);
  const write = claudeFiles(t);
  write('call', start, 'actual');
  priorityLedger('claude');
  parsers.omp = async () => [bucket('magpie/openai/actual', 10, start, 'p', 'omp')];
  await f.sync();
  const before = loadState();
  assert.ok(Object.keys(before.buckets).some(k => k.startsWith('claude-code|actual-priority|')));

  f.settingsStatus = 400;
  parsers.omp = async () => [bucket('native', 20, next, 'p', 'omp')];
  await f.fail();
  for (const source of ['claude-code', 'omp']) {
    assert.deepEqual(history().tools[source].windowGuard.reasons, { invalid_settings: 1 });
  }
  assert.deepEqual(loadState(), before);
  assert.equal(f.bodies.length, 1);

  // No live rows at all must not take the empty-pass pruning shortcut.
  delete parsers['claude-code'];
  parsers.omp = async () => [];
  await f.sync();
  assert.deepEqual(loadState(), before);
  f.settingsStatus = 200;
  parsers.omp = async () => [bucket('native', 20, next, 'p', 'omp')];
  await f.sync();
  assert.equal(f.total('omp', next), 20);
});

test('cached privacy leaves native Claude uploads and the separate Codex Ultrafast hold unchanged', async t => {
  const f = await fixture(t);
  const write = claudeFiles(t);
  parsers.codex = async () => [bucket('native', f.revision, start, 'p', 'codex')];
  await f.sync();
  assert.equal(f.bodies[0].windowGuard, undefined);
  f.revision++;
  write('direct', start, 'claude-sonnet-4-5');
  f.settingsStatus = 400;
  await assert.rejects(f.sync(), { code: 'CODEX_HELD' });
  assert.deepEqual(f.bodies[1].buckets.map(b => b.source), ['claude-code']);
  assert.equal(f.bodies[1].windowGuard, undefined);
  assert.equal(history().failure.code, 'codex_held');
  assert.equal(history().tools.codex.windowGuard, undefined);
  assert.equal(f.total('codex'), 1);
  f.settingsStatus = 200;
  await f.sync();
  assert.deepEqual(f.bodies[2].buckets.map(b => b.source), ['codex']);
  assert.equal(f.total('codex'), 2);
});

test('a rejected window does not advance progress or suppress the other window', async t => {
  const f = await fixture(t);
  f.rows = [bucket('High', 30), bucket('Medium', 20, next)];
  f.modify = r => {
    r.ingested--;
    r.windowGuard.windows[0] = { id: 0, status: 'rejected', code: 'future_window', written: 0 };
    f.table.delete(ag + start);
  };
  await f.fail();
  assert.equal(history().tools[ag].windowGuard.rejected, 1);
  assert.equal(history().tools[ag].windowGuard.reasons.future_window, 1);
  assert.equal(loadState().parserMeta?.[ag], undefined);
  assert.deepEqual(Object.keys(loadState().buckets), [[ag, 'Medium', 'project', 'machine', next].join('|')]);
  f.modify = null;
  await f.sync();
  assert.equal(f.bodies.at(-1).windowGuard.windows.length, 1);
  assert.equal(loadState().parserMeta[ag].revision, 1);
});

test('three batches preserve confirmations across a hold and a later HTTP failure', async t => {
  const f = await fixture(t);
  f.rows = [start, next, '2026-11-05T10:00:00.000Z'].flatMap(at =>
    Array.from({ length: 80 }, (_, i) => bucket('model' + i, 1, at)));
  f.modify = r => {
    if (f.bodies.length !== 2) return;
    f.table.delete(ag + next);
    r.ingested = 0;
    r.windowGuard.windows[0] = { id: 0, status: 'held', code: 'privacy_changed', written: 0 };
    f.error = { status: 400, body: { code: 'invalid_window_guard' } };
  };
  await assert.rejects(f.sync(), /invalid_window_guard/);
  assert.equal(Object.keys(loadState().buckets).length, 80);
  assert.equal(history().tools[ag].windowGuard.accepted, 1);
  assert.equal(history().tools[ag].windowGuard.held, 2);
  assert.equal(loadState().parserMeta?.[ag], undefined);
  f.modify = f.error = null;
  await f.sync();
  assert.deepEqual(f.bodies.slice(3).map(b => b.windowGuard.windows[0].bucketStart),
    [next, '2026-11-05T10:00:00.000Z']);
  assert.equal(Object.keys(loadState().buckets).length, 240);
  assert.equal(loadState().parserMeta[ag].revision, 1);
});

test('one pass keeps the original final index when the server stops acknowledging activity', async t => {
  const f = await fixture(t);
  f.settings.activity = true;
  // A large window goes after both activity batches. The second is skipped.
  f.rows = Array.from({ length: 101 }, (_, i) => bucket('m' + i, 1));
  const activity = Array.from({ length: 501 }, (_, i) =>
    [new Date(Date.parse(start) + i * 1800000).toISOString(), 1, 0, 0, 0, 0, 0]);
  f.sessions = [{ source: ag, sessionHash: 'one', project: 'p', activeSeconds: 501, activity }];
  f.modify = result => { delete result.activity; };
  await f.sync();
  assert.deepEqual(f.bodies.map(({ client }) => [client.batchIndex, client.batchCount]), [[0, 3], [2, 3]]);
});

test('two guarded passes keep each other’s full retries and ignore a throwing parser', async t => {
  const f = await fixture(t);
  const rows = source => [bucket('base', 10, start, 'p', source), bucket('growing', f.revision, start, 'p', source)];
  f.guard.magpie.sources.codex = { startAt: epoch };
  parsers[ag] = async () => rows(ag);
  parsers.codex = async () => rows('codex');
  await f.sync();
  f.table.clear();
  f.revision++;
  isolate(t, { VIBE_USAGE_DEFERRED_GRACE_MS: '0' });
  DEFERRABLE_SOURCES.add('codex');
  t.after(() => DEFERRABLE_SOURCES.delete('codex'));
  function deferCodex() {
    let ready;
    const received = new Promise(resolve => { ready = resolve; });
    f.modify = () => ready();
    parsers.codex = async () => { await received; return rows('codex'); };
  }
  deferCodex();
  await f.fail();
  assert.equal(Object.keys(loadState().windowRetries).length, 2);
  parsers.codex = async () => { throw new Error('fixture'); };
  parsers.omp = async ({ magpie }) => {
    magpie.failed = true;
    return [];
  };
  await f.sync();
  assert.equal(f.total(), 12);
  assert.equal(history().tools.codex.windowGuard, undefined);
  assert.equal(Object.keys(loadState().windowRetries).length, 1);
  delete parsers.omp;
  f.revision++;
  deferCodex();
  await f.sync();
  assert.equal(f.total('codex'), 13);
  assert.equal(loadState().windowRetries, undefined);
});

test('a pending call in a deferred parser cannot mask a later substantive hold', async t => {
  const f = await fixture(t);
  f.rows = [bucket('ok', 1)];
  f.guard.magpie.sources.codex = { startAt: epoch };
  isolate(t, { VIBE_USAGE_DEFERRED_GRACE_MS: '0' });
  DEFERRABLE_SOURCES.add('codex');
  t.after(() => DEFERRABLE_SOURCES.delete('codex'));
  let ready;
  const received = new Promise(resolve => { ready = resolve; });
  f.modify = () => ready();
  let local;
  let delayed;
  parsers[ag] = async ({ magpie }) => { local = magpie; return f.rows; };
  parsers.codex = async ({ magpie }) => {
    delayed = magpie;
    const item = bucket('x'.repeat(101), 1, start, 'p', 'codex');
    magpie.pending.push(item);
    await received;
    magpie.tooLong.push(item);
    return [item];
  };
  await f.fail();
  assert.deepEqual(history().tools.codex.windowGuard.reasons, { model_too_long: 1 });
  // A fully held second pass still closes the sync without replaying the first pass's guard.
  assert.equal(f.bodies.length, 2);
  assert.deepEqual(f.bodies[1], { buckets: [], sessions: [], client: { ...f.bodies[0].client, batchIndex: 1 } });
  assert.equal(delayed.pending.length, 1);
  assert.equal(delayed.tooLong.length, 1);
  assert.deepEqual(local.pending, []);
  assert.deepEqual(local.tooLong, []);
});

test('slow Cursor fails after protected first pass, confirmed hashes survive and are not re-sent', async t => {
  const f = await fixture(t);
  const old = process.env.VIBE_USAGE_DEFERRED_GRACE_MS;
  process.env.VIBE_USAGE_DEFERRED_GRACE_MS = '0';
  t.after(() => {
    if (old === undefined) delete process.env.VIBE_USAGE_DEFERRED_GRACE_MS;
    else process.env.VIBE_USAGE_DEFERRED_GRACE_MS = old;
  });
  f.rows = [bucket('High', 30)];
  let ready;
  const received = new Promise(resolve => { ready = resolve; });
  f.modify = () => { f.error = { status: 400, body: {} }; ready(); };
  parsers.cursor = async () => {
    await received;
    return [bucket('cursor', 2, next, 'p', 'cursor')];
  };
  await assert.rejects(f.sync(), /HTTP 400/);
  assert.equal(history().result, 'partial');
  assert.equal(Object.keys(loadState().buckets).length, 1);
  assert.equal(loadState().parserMeta[ag].revision, 1);
  f.error = null;
  f.modify = null;
  await f.sync();
  assert.equal(f.bodies.at(-1).windowGuard, undefined);
  assert.equal(Object.keys(loadState().buckets).length, 2);
});

test('guard request failures cannot commit even an ordinary batch or parser progress', async t => {
  const f = await fixture(t);
  f.rows = [bucket('High', 100)];
  parsers.grok = async () => [bucket('grok-4-fast', 17, start, 'x', 'grok')];
  for (const [status, code] of [[409, 'unsupported_window_guard_version'], [400, 'invalid_window_guard'], [413, 'window_too_large']]) {
    f.error = { status, body: { code, error: 'private-server-text' } };
    await assert.rejects(f.sync(), new RegExp(code));
    assert.deepEqual(loadState().buckets, {});
    assert.equal(history().tools[ag].windowGuard.reasons[code], 1);
    assert.doesNotMatch(f.stderr, /private-server-text/);
  }
});

test('server error retries the same protected body and preserves the previous window', async t => {
  const f = await fixture(t);
  f.rows = [bucket('High', 100)];
  await f.sync();
  const old = loadState().buckets;
  f.rows = [bucket('unknown', 100)];
  f.error = { status: 503, body: { error: 'private-server-text' } };
  await assert.rejects(f.sync(), /HTTP 503/);
  assert.deepEqual(loadState().buckets, old);
  assert.equal(f.bodies.length, 4);
  assert.deepEqual(f.bodies[1], f.bodies[3]);
  assert.equal(history().tools[ag].windowGuard.reasons.upload_failed, 1);
  assert.doesNotMatch(f.stderr, /private-server-text/);
});

test('Magpie enrollment guards both sides and every project even after ledger loss and state loss', async t => {
  const f = await fixture(t);
  f.guard.magpie.sources.omp.candidateStartAt = next;
  let rows = [bucket('base', 100, start, 'p', 'omp')];
  parsers.omp = async ({ magpie }) => {
    magpie.sources.add('omp');
    return structuredClone(rows);
  };
  await f.sync();
  assert.equal(f.bodies[0].windowGuard.windows[0].format, 'mg-legacy');
  assert.deepEqual(f.bodies[0].windowGuard.scopes, [{ source: 'omp', rule: 'mg-tier-v2', startAt: next, action: 'enroll' }]);
  rows = [bucket('base', 60, start, 'p', 'omp'), bucket('magpie/openai/gpt-ultrafast', 40, start, 'x', 'omp'),
    bucket('base', 100, next, 'p', 'omp')];
  await f.sync();
  assert.equal(history().tools.omp.windowGuard.retainedHistory, 1);
  assert.equal(f.total('omp'), 100);
  assert.equal(f.bodies.at(-1).windowGuard.windows[1].format, 'mg-tier-v2');
  clearState();
  parsers.omp = async () => [bucket('ordinary', 100, next, 'p', 'omp')];
  await f.sync();
  assert.equal(history().tools.omp.windowGuard.retainedHistory, 1);
  assert.equal(f.total('omp', next), 100);
  assert.equal(f.bodies.at(-1).windowGuard.scopes[0].action, 'check');
  assert.equal(f.bodies.at(-1).buckets.length, 0);
});

function codexFiles(t) {
  const dir = mkdtempSync(join(home, 'codex-history-'));
  mkdirSync(join(dir, 'sessions'));
  isolate(t, { CODEX_HOME: dir, VIBE_USAGE_CINDY_DIRS: join(dir, 'no-cindy'), VIBE_USAGE_CACHE_DIR: join(dir, 'cache') });
  parsers.codex = originals.codex;
  const write = (id, timestamp, input, { fork, compressed, more = [], provider = 'magpie', model = 'routed' } = {}) => {
    const rows = [{ type: 'session_meta', timestamp, payload: {
      id, cwd: '/fixture/' + id, model_provider: provider, forked_from_id: fork } },
    { type: 'turn_context', timestamp, payload: { model } },
    { type: 'token_usage_record', timestamp, payload: { response_id: id, usage: { input_tokens: input, output_tokens: 0 },
      thread_token_usage: { total_tokens: input } } }, ...more];
    const path = join(dir, 'sessions', id + '.jsonl' + (compressed ? '.zst' : ''));
    const bytes = Buffer.from(rows.map(JSON.stringify).join('\n') + '\n');
    writeFileSync(path, compressed ? zlib.zstdCompressSync?.(bytes) ?? bytes : bytes);
    if (id.startsWith('old')) utimesSync(path, new Date(start), new Date(start));
    return path;
  };
  return { dir, write };
}

test('missing zstd holds the old half hour and only the newer windows shared with unresolved forks', async t => {
  const f = await fixture(t);
  const { write } = codexFiles(t);
  const decoder = Object.getOwnPropertyDescriptor(zlib, 'createZstdDecompress');
  if (decoder) {
    Object.defineProperty(zlib, 'createZstdDecompress', { value: undefined });
    t.after(() => Object.defineProperty(zlib, 'createZstdDecompress', decoder));
  }
  const today = new Date(Math.floor(Date.now() / 1800000) * 1800000 - 3600000).toISOString();
  const forkTime = new Date(Date.parse(today) - 1800000).toISOString();
  const old = new Date(Date.parse(today) - 10 * 86400000).toISOString();
  const parent = write('parent', old, 8, { compressed: true });
  utimesSync(parent, new Date(old), new Date(old));
  write('old-other', old, 7);
  write('fork', forkTime, 6, { fork: 'parent' });
  write('other-project', forkTime, 2);
  write('today', today, 777);
  await f.fail();
  assert.equal(f.total('codex', today), 777);
  assert.equal(f.table.size, 1);
  assert.equal(history().tools.codex.windowGuard.reasons.incomplete_read, 2);
  assert.match(f.stderr, /zstd/);
  await f.fail();
  assert.equal(f.bodies.length, 1);
  rmSync(parent);
  write('parent', old, 8);
  await f.sync();
  assert.equal(f.total('codex', forkTime), 8);
  assert.equal(f.total('codex', old), 15);
});

test('an incomplete read and a pending index have independent inclusive bounds', async t => {
  const f = await fixture(t);
  f.guard.magpie.sources.codex = { startAt: epoch };
  const latest = '2026-11-05T10:00:00.000Z';
  parsers.codex = async () => ({
    buckets: [start, next, latest].map(at => bucket('model', 1, at, 'p', 'codex')),
    incompleteThroughMs: Date.parse(start), indexing: { phase: 'usage', completed: 1, total: 2 },
    windowCoverage: { completeAfterMs: Date.parse(next) },
  });
  await f.fail();
  assert.equal(f.total('codex', latest), 1);
  assert.deepEqual(history().tools.codex.windowGuard.reasons, { incomplete_read: 1, indexing: 1 });
});

test('an empty rollout is ignored before cold header discovery', async t => {
  const f = await fixture(t);
  const { dir, write } = codexFiles(t);
  const today = new Date(Math.floor(Date.now() / 1800000) * 1800000 - 3600000).toISOString();
  writeFileSync(join(dir, 'sessions', 'empty.jsonl'), '');
  write('active', today, 777);
  await f.sync();
  assert.equal(f.total('codex', today), 777);
  assert.equal(history().tools.codex.warnings?.read_failed, undefined);
  assert.equal(f.bodies[0].windowGuard.windows.length, 1);
});

for (const mode of ['cold', 'v9', 'overlap', 'large', 'recent overlap', 'compressed', 'native']) {
  test('first sync with six pending Codex histories: ' + mode, async t => {
    const compressed = mode === 'compressed';
    if (compressed && !zlib.zstdCompressSync) return t.skip('requires zstd');
    const f = await fixture(t);
    const { dir, write } = codexFiles(t);
    const native = mode === 'native';
    const provider = native ? 'openai' : 'magpie';
    if (native) saveConfig({ ...loadConfig(), magpieStartAt: undefined });
    const today = new Date(Math.floor(Date.now() / 1800000) * 1800000 - 3600000).toISOString();
    const old = new Date(Date.parse(today) - 30 * 86400000).toISOString();
    const extra = { type: 'token_usage_record', timestamp: today, payload: { response_id: 'late',
      usage: { input_tokens: 23, output_tokens: 0 }, thread_token_usage: { total_tokens: 24 } } };
    const overlap = mode.endsWith('overlap');
    for (let i = 0; i < 6; i++) {
      const more = [];
      if (native || compressed || mode === 'large' || mode === 'recent overlap') {
        more.push({ type: 'response_item', timestamp: old, payload: { output: 'x'.repeat(70000) } });
      }
      if (overlap) more.push(extra, { type: 'event_msg', timestamp: old, payload: {} });
      const file = write('old' + i, old, 1, { more, compressed, provider });
      const modified = new Date(compressed || mode === 'recent overlap' ? Date.now() : old);
      utimesSync(file, modified, modified);
    }
    if (mode === 'v9') {
      await originals.codex();
      const { codexCacheDir } = await import('../src/parsers/codex-cache.js');
      const current = codexCacheDir(dir);
      const older = join(current, '..', 'v9');
      mkdirSync(older);
      for (const file of fs.readdirSync(current).filter(n => n.endsWith('.json') && !n.endsWith('.tail.json'))) {
        const entry = JSON.parse(fs.readFileSync(join(current, file)));
        entry.algorithmVersion = 9;
        assert.equal(entry.index, null);
        for (const e of entry.result.magpieEntries) {
          delete e.magpie.toolTier;
          delete e.magpie.rawModel;
        }
        writeFileSync(join(older, file), JSON.stringify(entry));
      }
      rmSync(current, { recursive: true });
    }
    write('today', today, 777, { provider });
    const now = Date.now;
    const stream = fs.createReadStream;
    let elapsed = 0;
    // Each open costs 5s cold or 9s on upgrade. The default 45s cannot
    // finish the backlog. Count actual confirmed rows, not parser output.
    parsers.codex = async opts => {
      Date.now = () => now() + elapsed;
      fs.createReadStream = (...args) => {
        if (String(args[0]).startsWith(dir)) elapsed += mode === 'v9' ? 9000 : 5000;
        return stream(...args);
      };
      syncBuiltinESMExports();
      try { return await originals.codex(opts); }
      finally { Date.now = now; fs.createReadStream = stream; syncBuiltinESMExports(); }
    };
    await f.sync();
    const stats = history().tools.codex;
    assert.ok(stats.indexing && !stats.skipped);
    if (native) {
      assert.equal(stats.indexing.completed, 2);
      assert.equal(f.total('codex', old), 1);
      assert.equal(f.bodies[0].windowGuard, undefined);
    } else assert.equal(f.table.has('codex' + old), false);
    if (overlap) assert.equal(f.table.has('codex' + today), false);
    else assert.equal(f.total('codex', today), 777);
    parsers.codex = originals.codex;
    await f.sync();
    assert.equal(f.total('codex', today), 777 + (overlap ? 6 * 23 : 0));
    assert.equal(f.total('codex', old), 6);
    await f.sync();
    assert.equal(history().uploaded.buckets, 0);
  });
}

test('real Codex parser: late ledger would split 100 into 60+40, new Ultrafast window still lands', async t => {
  const f = await fixture(t);
  const dir = join(home, 'codex-fixture');
  mkdirSync(join(dir, 'sessions'), { recursive: true });
  const previous = { CODEX_HOME: process.env.CODEX_HOME, VIBE_USAGE_CINDY_DIRS: process.env.VIBE_USAGE_CINDY_DIRS };
  process.env.CODEX_HOME = dir;
  process.env.VIBE_USAGE_CINDY_DIRS = join(home, 'no-cindy');
  t.after(() => {
    for (const [k, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[k];
      else process.env[k] = value;
    }
  });
  const model = 'gpt-6.2-astra:high';
  const records = [
    { type: 'session_meta', timestamp: start, payload: { id: 'local-id', cwd: '/fake/lab', model_provider: 'magpie' } },
    { type: 'turn_context', timestamp: start, payload: { model } },
  ];
  const call = (timestamp, id, input, total) => ({ type: 'token_usage_record', timestamp,
    payload: { response_id: id, usage: { input_tokens: input, output_tokens: 0, total_tokens: input },
      thread_token_usage: { input_tokens: total, total_tokens: total } } });
  const jsonl = (file, rows) => writeFileSync(file, rows.map(JSON.stringify).join('\n') + '\n');
  const file = join(dir, 'sessions', 'rollout-fixture.jsonl');
  records.push(call(start, 'private-1', 60, 60), call('2026-11-05T09:02:00.000Z', 'private-2', 40, 100));
  jsonl(file, records);
  parsers.codex = originals.codex;
  await f.sync();
  assert.equal(f.total('codex'), 100);
  const old = loadState().buckets;
  records.push(call(next, 'private-3', 40, 140));
  jsonl(file, records);
  jsonl(process.env.VIBE_USAGE_MAGPIE_TEST_FILE, ['private-2', 'private-3'].map(response_id => ({
    t: start, agent: 'codex', response_id, status: 200, provider: 'openai', host: 'api.openai.com',
    model: 'gpt-6.2-astra', tier_served: 'ultrafast', tier_sent: 'flex', in: 40, out: 0, cache_read: 0, cache_write: 0,
  })));
  await f.sync();
  assert.equal(f.total('codex'), 100);
  assert.equal(f.total('codex', next), 40);
  assert.equal(loadState().buckets[Object.keys(old)[0]], Object.values(old)[0]);
  assert.equal(history().tools.codex.windowGuard.retainedHistory, 1);
  assert.equal(f.bodies[1].windowGuard.windows.find(w => w.bucketStart === next).changed[0][1], model + '-ultrafast');
  assert.doesNotMatch(JSON.stringify(f.bodies), /private-[123]|tier_sent|api.openai.com|local-id/);
  // The cost of a ledger this late: more usage in that half hour stays local.
  records.splice(4, 0, call('2026-11-05T09:20:00.000Z', 'private-4', 7, 107));
  jsonl(file, records);
  assert.equal(await f.sync(), 0);
  assert.equal(history().tools.codex.windowGuard.retainedHistory, 1);
  assert.equal(f.total('codex'), 100);
  // Without the ledger the names fall back to the tool's. The first half hour
  // matches the cloud again and grows, the second is settled at its cloud value.
  rmSync(process.env.VIBE_USAGE_MAGPIE_TEST_FILE);
  assert.equal(await f.sync(), 1);
  assert.equal(f.total('codex'), 107);
  assert.equal(f.total('codex', next), 40);
  assert.deepEqual(history().tools.codex.windowGuard, { accepted: 1, retainedHistory: 1, held: 0, rejected: 0, reasons: {} });
  const settled = loadState();
  await f.sync();
  assert.equal(f.bodies.length, 4);
  assert.equal(history().result, 'success');
  assert.deepEqual(loadState(), settled);
});

// Each writer adds one routed call of 100 tokens. No call names its model.
function routedCalls(t, source, DatabaseSync) {
  if (source === 'claude-code') {
    const write = claudeFiles(t);
    return (id, at) => write(id, at, 'group/lab', 82);
  }
  if (source === 'codex') {
    const { write } = codexFiles(t);
    return (id, at) => write(id, at, 100, { model: 'group/lab' });
  }
  if (source !== 'opencode') {
    const write = piFiles(t, source);
    return (id, at) => write(id, at, id, null, 82);
  }
  const dir = mkdtempSync(join(home, 'opencode-'));
  isolate(t, { VIBE_USAGE_OPENCODE_DIRS: dir });
  parsers.opencode = originals.opencode;
  const db = new DatabaseSync(join(dir, 'opencode.db'));
  t.after(() => db.close());
  db.exec('CREATE TABLE message (id TEXT, session_id TEXT, data TEXT)');
  const insert = db.prepare('INSERT INTO message VALUES (?, ?, ?)');
  return (id, at) => insert.run(id, 'session', JSON.stringify({ role: 'assistant', providerID: 'magpie', modelID: 'group/lab',
    time: { created: Date.parse(at), completed: Date.parse(at) }, tokens: { input: 82, output: 18 } }));
}

for (const source of tools) for (const [scenario, live, rows, code] of [
  // Which of the two calls the live-only reader matched, and what it uploaded.
  ['rename', [], { 'group/lab': 200 }, 'retained_rows'],
  ['merge', ['second'], { 'group/lab': 100, 'magpie/codex/gpt-6.2-sol': 100 }, 'retained_rows'],
  ['split', [], { 'group/lab': 200 }, 'row_regression'],
]) test(source + ': history uploaded before a rotated ledger was readable settles, ' + scenario, async t => {
  let DatabaseSync;
  if (source === 'opencode') {
    try { ({ DatabaseSync } = await import('node:sqlite')); }
    catch { return t.skip('node:sqlite unavailable'); }
  }
  const f = await fixture(t);
  const ledger = join(mkdtempSync(join(home, 'ledger-')), 'usage.jsonl');
  isolate(t, { VIBE_USAGE_MAGPIE_TEST_FILE: ledger });
  f.settings.uploadProject = false;
  f.guard.magpie.sources[source].candidateStartAt = next;
  const at = { first: start, second: '2026-11-05T09:10:00.000Z', later: next, extra: '2026-11-05T09:20:00.000Z' };
  const agent = { 'claude-code': 'claude', 'pi-coding-agent': 'pi' }[source] ?? source;
  const lines = ids => ids.map(id => JSON.stringify({ t: at[id], agent, response_id: id, session: 'session', status: 200,
    provider: 'codex', model: 'gpt-6.2-sol', in: source === 'codex' ? 100 : 82, out: source === 'codex' ? 0 : 18,
    cache_read: 0, cache_write: 0 }) + '\n').join('');
  const add = routedCalls(t, source, DatabaseSync);
  const cloud = (time = start) => Object.fromEntries([...f.table.get(source + time).values()].map(row => [row[1], sum(row)]));
  const decisions = [];
  f.modify = result => { if (result.windowGuard) decisions.push(...result.windowGuard.windows.map(w => w.code)); };

  // 0.15.18 and earlier on a server that has not enrolled this device yet.
  delete f.settings.windowGuard;
  add('first', at.first);
  add('second', at.second);
  writeFileSync(ledger, lines(live));
  await f.sync();
  assert.deepEqual(cloud(), rows);
  const uploaded = loadState().buckets;

  // The archive names the first call, and the second one except in the split.
  mkdirSync(join(ledger, '..', 'usage-archive'));
  writeFileSync(join(ledger, '..', 'usage-archive', 'usage-000001.jsonl'),
    lines(scenario === 'split' ? ['first'] : ['first', 'second']));
  writeFileSync(ledger, lines(['later', 'extra']));
  add('later', at.later);
  parsers.grok = async () => [bucket('grok-4-fast', 17, start, 'x', 'grok')];
  f.settings.windowGuard = f.guard;
  assert.equal(await f.sync(), 2);
  assert.deepEqual(decisions, [code, 'applied']);
  assert.deepEqual(cloud(), rows);
  assert.deepEqual(cloud(next), { 'magpie/codex/gpt-6.2-sol': 100 });
  assert.equal(f.total('grok'), 17);
  assert.equal(history().result, 'success');
  assert.equal(history().failure, null);
  assert.equal(history().tools[source].warnings, undefined);
  assert.deepEqual(history().tools[source].windowGuard,
    { accepted: 1, retainedHistory: 1, held: 0, rejected: 0, reasons: {} });
  assert.doesNotMatch(f.stderr, /暂未更新|部分完成|同步未完成|暂停上传/);
  assert.equal(f.bodies[1].windowGuard.windows[0].format, 'mg-legacy');
  const kept = () => Object.fromEntries(Object.entries(loadState().buckets).filter(([key]) =>
    key.startsWith(source + '|') && key.endsWith('|' + start)));
  assert.deepEqual(kept(), uploaded);
  assert.deepEqual(Object.values(loadState().windowRetries),
    [{ mode: 'retained', targetSha256: f.bodies[1].windowGuard.windows[0].targetSha256 }]);
  const report = await collectDoctorReport({ probe: async () => ({ ok: true, latencyMs: 1 }),
    daemon: () => ({ installed: false, platform: 'test' }) });
  const tool = report.tools.find(item => item.id === source);
  assert.deepEqual(tool.lastSync.windowGuard, history().tools[source].windowGuard);
  assert.ok(renderDoctorText(report).split('\n').some(line =>
    line.includes(tool.name) && line.includes('云端沿用原值的时间段 1 个')));
  const { stdout } = await execFileAsync(process.execPath, ['bin/vibe-usage.js', 'status']);
  assert.ok(stdout.includes(tool.name + ' · 云端沿用原值的时间段 1 个'));
  assert.doesNotMatch(renderDoctorText(report) + stdout, /暂未更新|upload_withheld/);

  assert.equal(await f.sync(), 0);
  assert.equal(f.bodies.length, 2);
  assert.equal(history().tools[source].windowGuard, undefined);

  // New usage there is compared once more and stays local.
  add('extra', at.extra);
  assert.equal(await f.sync(), 0);
  assert.deepEqual(f.bodies[2].windowGuard.windows.map(w => w.bucketStart), [start]);
  assert.deepEqual(decisions.slice(2), [code]);
  assert.equal(history().result, 'success');
  assert.equal(history().tools[source].windowGuard.retainedHistory, 1);
  await f.sync();
  assert.equal(f.bodies.length, 3);
  assert.deepEqual(cloud(), rows);
  assert.deepEqual(kept(), uploaded);

  // A server without the capability gets the local guard, not a second row.
  delete f.settings.windowGuard;
  await f.sync();
  assert.equal(f.bodies.length, 3);
  assert.match(f.stderr, /模型归属发生翻转.*暂停上传 1 个窗口/);
  assert.equal(history().tools[source].warnings.upload_withheld, 1);
  assert.deepEqual(kept(), uploaded);
});

// Through 0.15.23 a session that does not name Magpie had its group calls
// counted as native ones (#315). The service renames such a half hour only
// while it has no new usage.
function groupCalls(t, f) {
  f.groupRenames = true;
  // Projects are hidden so that the sessions share their rows.
  f.settings.uploadProject = false;
  const { dir, write } = codexFiles(t);
  const rows = [];
  let decisions = [];
  f.modify = result => { if (result.windowGuard) decisions.push(...result.windowGuard.windows.map(w => w.code)); };
  const config = loadConfig();
  const calls = {
    dir,
    answered(id, input, at = start) {
      rows.push({ t: at, agent: 'codex', response_id: id, status: 200, provider: 'codex', model: 'gpt-6.2-sol',
        in: input, out: 0, cache_read: 0, cache_write: 0 });
      writeFileSync(process.env.VIBE_USAGE_MAGPIE_TEST_FILE, rows.map(row => JSON.stringify(row) + '\n').join(''));
    },
    routed: (id, input, at = start, provider = 'openai') => write(id, at, input, { provider, model: 'group/lab' }),
    native: (id, input, at = start, model = 'gpt-6.3-astra') => write(id, at, input, { provider: 'openai', model }),
    // As 0.15.23: before the cut every call keeps its name.
    async syncOlder() {
      saveConfig({ ...config, magpieStartAt: '2099-01-01T00:00:00.000Z' });
      await f.sync();
      saveConfig(config);
    },
    // What the service answered to `n` syncs.
    async syncs(n) {
      decisions = [];
      for (let i = 0; i < n; i++) await f.sync();
      return decisions;
    },
    cloud: (at = start) => Object.fromEntries([...f.table.get('codex' + at).values()].map(row => [row[1], sum(row)])),
  };
  return calls;
}
// The mark an older service leaves in state.json when it is refused.
function olderMark(state, targetSha256 = 'older') {
  const key = createHash('sha256').update(JSON.stringify(['machine', 'codex', Date.parse(start)])).digest('hex');
  state.windowRetries = { [key]: { mode: 'retained', targetSha256 } };
  return state;
}

for (const [scenario, matched, final] of [
  ['every call matches', true, { 'gpt-6.3-astra': 507, 'magpie/codex/gpt-6.2-sol': 105 }],
  ['one call never does', false, { 'gpt-6.3-astra': 507, 'group/lab': 105 }],
]) test('codex: usage in the half hour of the upgrade goes up before its group is renamed, ' + scenario, async t => {
  const f = await fixture(t);
  f.guard.magpie.sources.codex.candidateStartAt = next;
  const { answered, routed, native, syncOlder, syncs, cloud } = groupCalls(t, f);
  routed('first', 60);
  routed('second', 40);
  answered('first', 60);
  if (matched) answered('second', 40);
  native('native', 7);
  await syncOlder();
  assert.deepEqual(cloud(), { 'group/lab': 100, 'gpt-6.3-astra': 7 });

  routed('third', 5);
  answered('third', 5);
  native('native-2', 500);
  routed('later', 9, next);
  answered('later', 9, next);
  const refused = matched ? 'retained_rows' : 'row_regression';
  assert.deepEqual(await syncs(1), [refused, 'applied']);
  assert.deepEqual(cloud(next), { 'magpie/codex/gpt-6.2-sol': 9 });
  assert.deepEqual(await syncs(1), ['applied']);
  assert.deepEqual(cloud(), { 'group/lab': 105, 'gpt-6.3-astra': 507 });
  assert.deepEqual(await syncs(1), [matched ? 'applied' : refused]);
  assert.deepEqual(cloud(), final);
  assert.deepEqual(await syncs(1), []);
  assert.equal(history().result, 'success');

  // More usage there is never left behind, whichever names the cloud kept.
  saveState(olderMark(loadState()));
  routed('fourth', 3);
  answered('fourth', 3);
  await syncs(3);
  assert.equal(f.total('codex'), 615);
  assert.equal(f.total('codex', next), 9);
});

// A service that still runs 0.15.23 sends such a half hour under the group name.
// Once it is renamed that is refused, and the service leaves its mark in
// state.json. Usage that follows must not go up under the old names for it.
for (const [scenario, before] of [
  // Both collectors began with no row of the half hour, and the older one saved last.
  ['in a state it saved over ours', state => {
    for (const key of Object.keys(state.buckets)) if (key.endsWith(start)) delete state.buckets[key];
  }],
  // The other session names Magpie, so its call had the model's name before too.
  ['while the row of the model has the same name either way', () => {}],
]) test('codex: a renamed half hour keeps growing after an older service was refused, ' + scenario, async t => {
  const f = await fixture(t);
  const { answered, routed, native, syncs } = groupCalls(t, f);
  routed('ours', 100);
  answered('ours', 100);
  routed('named', 80, start, 'magpie');
  answered('named', 80);
  await syncs(1);
  assert.equal(f.total('codex'), 180);
  for (const [id, input] of [['native', 500], ['native-2', 30]]) {
    const state = olderMark(loadState(), id);
    before(state);
    saveState(state);
    native(id, input);
    await syncs(1);
  }
  assert.equal(f.total('codex'), 710);
});

test('codex: a half hour refused under both names is compared again only once something changes', async t => {
  const f = await fixture(t);
  const { answered, routed, native, syncOlder, syncs, cloud } = groupCalls(t, f);
  // Uploaded with one call that has no ledger row: the group stays.
  routed('first', 60);
  routed('second', 40);
  answered('first', 60);
  await syncOlder();
  assert.deepEqual(await syncs(3), ['row_regression']);
  assert.deepEqual(cloud(), { 'group/lab': 100 });
  // The row comes after all, with no new usage.
  answered('second', 40);
  assert.deepEqual(await syncs(2), ['applied']);
  assert.deepEqual(cloud(), { 'magpie/codex/gpt-6.2-sol': 100 });

  // A row that comes late, together with new usage, fits neither set of names.
  routed('third', 20);
  assert.deepEqual(await syncs(2), ['applied']);
  answered('third', 20);
  native('native', 500);
  assert.deepEqual(await syncs(4), ['retained_rows', 'retained_rows']);
  native('native-2', 1);
  assert.deepEqual(await syncs(4), ['retained_rows', 'retained_rows']);
  assert.deepEqual(cloud(), { 'magpie/codex/gpt-6.2-sol': 100, 'group/lab': 20 });
});

test('codex: the daily usage of Cindy counts as new usage of the half hour it is in', async t => {
  let DatabaseSync;
  try { ({ DatabaseSync } = await import('node:sqlite')); } catch { return t.skip('node:sqlite unavailable'); }
  const f = await fixture(t);
  const { dir, answered, routed, syncOlder, syncs, cloud } = groupCalls(t, f);
  // Local midnight, where Cindy's days are booked, is `start`.
  isolate(t, { TZ: 'Etc/GMT+9', VIBE_USAGE_CINDY_DIRS: dir });
  const cindy = input => {
    const db = new DatabaseSync(join(dir, 'cindy-owner.db'));
    db.exec(`CREATE TABLE IF NOT EXISTS daily_model_usage (day TEXT, agent_kind TEXT, model TEXT, input_tokens INTEGER,
      output_tokens INTEGER, cache_read_tokens INTEGER, cache_create_tokens INTEGER);
      DELETE FROM daily_model_usage;
      INSERT INTO daily_model_usage VALUES ('2026-11-05', 'codex', 'gpt-6.3-astra', ${input}, 0, 0, 0)`);
    db.close();
  };
  routed('first', 100);
  answered('first', 100);
  cindy(10);
  await syncOlder();
  assert.deepEqual(cloud(), { 'group/lab': 100, 'gpt-6.3-astra': 10 });
  cindy(530);
  assert.deepEqual(await syncs(4), ['retained_rows', 'applied', 'applied']);
  assert.deepEqual(cloud(), { 'magpie/codex/gpt-6.2-sol': 100, 'gpt-6.3-astra': 530 });
});

test('codex: rows without a model do not hold the half hour they are in', async t => {
  const f = await fixture(t);
  const { answered, routed, native, syncs, cloud } = groupCalls(t, f);
  routed('first', 100);
  answered('first', 100);
  native('nameless', 7, start, 'unknown');
  native('native', 200);
  native('alone', 5, next, 'Unknown');
  assert.deepEqual(await syncs(2), ['applied']);
  assert.deepEqual(cloud(), { 'magpie/codex/gpt-6.2-sol': 100, 'gpt-6.3-astra': 200 });
  assert.equal(f.table.has('codex' + next), false);
  assert.equal(history().result, 'success');
  // An earlier version recorded them as uploaded, and the service dropped them.
  const state = loadState();
  for (const at of [start, next]) state.buckets[`codex|unknown|unknown|machine|${at}`] = 'older';
  saveState(state);
  assert.deepEqual(await syncs(2), []);
  // Forgetting them would make an older service next to this one send them.
  for (const at of [start, next]) assert.equal(loadState().buckets[`codex|unknown|unknown|machine|${at}`], 'older');
});

// A server that does not compare half hours, or cannot for the moment: a name
// that changed there would stay next to the old one.
test('codex: a group is renamed only when the service compares the half hour', async t => {
  const f = await fixture(t);
  const { answered, routed, native, syncOlder, syncs, cloud } = groupCalls(t, f);
  routed('first', 60);
  routed('second', 40);
  answered('first', 60);
  const guard = f.settings.windowGuard;
  delete f.settings.windowGuard;
  await syncOlder();
  await syncs(2);
  assert.deepEqual(cloud(), { 'group/lab': 100 });
  // Usage goes up as before, without waiting for the ledger.
  native('native', 7);
  routed('recent', 5, next);
  await syncs(1);
  assert.deepEqual(cloud(), { 'group/lab': 100, 'gpt-6.3-astra': 7 });
  assert.deepEqual(cloud(next), { 'group/lab': 5 });
  assert.equal(history().result, 'success');

  // Enrollment is paused: the same.
  f.settings.windowGuard = guard;
  guard.enrollmentEnabled = false;
  routed('recent-2', 6, next);
  answered('recent-2', 6, next);
  await syncs(1);
  assert.deepEqual(cloud(next), { 'group/lab': 11 });
  assert.equal(history().result, 'success');

  guard.enrollmentEnabled = true;
  answered('second', 40);
  answered('recent', 5, next);
  assert.deepEqual(await syncs(2), ['applied', 'applied']);
  assert.deepEqual([cloud(), cloud(next)], [{ 'magpie/codex/gpt-6.2-sol': 100, 'gpt-6.3-astra': 7 },
    { 'magpie/codex/gpt-6.2-sol': 11 }]);
  // Gone again once the names have changed: nothing goes up twice.
  delete f.settings.windowGuard;
  await syncs(2);
  assert.deepEqual(cloud(), { 'magpie/codex/gpt-6.2-sol': 100, 'gpt-6.3-astra': 7 });
  f.settings.windowGuard = guard;
  assert.deepEqual(await syncs(1), []);
});

test('codex: a half hour is renamed in one project while another keeps its group', async t => {
  const f = await fixture(t);
  const { answered, routed, syncOlder, syncs } = groupCalls(t, f);
  f.settings.uploadProject = true;
  routed('ours', 100);
  answered('ours', 100);
  routed('theirs', 50);
  await syncOlder();
  assert.deepEqual(await syncs(1), ['applied']);
  assert.deepEqual([...f.table.get('codex' + start).values()].map(row => [row[1], sum(row)]).sort(),
    [['group/lab', 50], ['magpie/codex/gpt-6.2-sol', 100]]);
});

test('blocked enrollment, pending ledger, failed ledger and incomplete indexing keep the whole window', async t => {
  const f = await fixture(t);
  const item = f.guard.magpie.sources.codex;
  f.guard.enrollmentEnabled = false;
  delete item.candidateStartAt;
  let mode = 'paused';
  parsers.codex = async ({ magpie }) => {
    magpie.sources.add('codex');
    if (mode === 'pending') magpie.pending.push({ source: 'codex', bucketStart: start, project: 'a' });
    if (mode === 'failure') magpie.failed = true;
    return { buckets: ['a', 'b'].map(p => bucket('model', 10, start, p, 'codex')),
      ...(mode === 'index' && { indexing: { completed: 1, total: 2, phase: 'usage' } }) };
  };
  await f.fail();
  assert.equal(history().tools.codex.windowGuard.reasons.enrollment_paused, 1);
  item.startAt = epoch;
  for (mode of ['pending', 'index']) await f.sync();
  mode = 'failure';
  await f.fail();
  assert.equal(f.bodies.length, 0);
  mode = 'ok';
  await f.sync();
  assert.equal(f.bodies[0].windowGuard.windows[0].changed.length, 2);
  assert.equal(f.bodies[0].client.codexUltrafastStartAt, epoch);
});

const resetLocal = () => runReset(['--local'], { prompt: async () => 'y',
  runSync: () => runSync({ quiet: true, throws: true }) });

function claudeFiles(t) {
  const root = mkdtempSync(join(home, 'claude-reset-'));
  const dir = join(root, 'projects', 'fixture');
  mkdirSync(dir, { recursive: true });
  isolate(t, { VIBE_USAGE_CLAUDE_DIRS: root, VIBE_USAGE_CLAUDE_DESKTOP_DIRS: join(root, 'absent') });
  parsers['claude-code'] = originals['claude-code'];
  return (id, timestamp, model, input = 100) => writeFileSync(join(dir, id + '.jsonl'), JSON.stringify({
    type: 'assistant', timestamp, message: { id, model, usage: { input_tokens: input, output_tokens: 18 } },
  }) + '\n');
}

test('an unfinished bridge check preserves pre-cut Claude state and shared activity until the ledger resumes', async t => {
  const f = await fixture(t);
  f.settings.activity = true;
  saveConfig({ ...loadConfig(), magpieStartAt: '2026-11-05T10:00:00.000Z' });
  claudeFiles(t);
  const dir = join(process.env.VIBE_USAGE_CLAUDE_DIRS, 'projects', 'fixture');
  const reply = (id, at, seconds, requestId) => {
    const timestamp = new Date(Date.parse(at) + seconds * 1000).toISOString();
    fs.appendFileSync(join(dir, id + '.jsonl'), [
      { type: 'user', timestamp: at },
      { type: 'assistant', timestamp, requestId, message: { id: id + timestamp, model: 'claude-sonnet-4-5',
        usage: { input_tokens: 100, output_tokens: 18 } } },
    ].map(JSON.stringify).join('\n') + '\n');
  };
  reply('direct', '2026-11-05T08:31:00Z', 6);
  reply('direct', start, 7);
  reply('held', start, 5, 'first');
  reply('held', next, 4, 'second');
  await f.sync();
  const before = loadState();
  assert.equal(Object.keys(before.sessions).length, 2);
  assert.equal(Object.keys(before.buckets).length, 3);
  assert.equal(Object.keys(before.activity).length, 3);
  assert.equal(f.bodies[0].buckets.find(b => b.bucketStart === start).totalTokens, 236);
  assert.equal(f.bodies[0].activity.find(a => a.bucketStart === start).outputSeconds[0], 12);

  // The initial no-ledger snapshot must not be replaced by a partial view.
  const { parserCacheAvailable, parserCachePath } = await import('../src/parsers/parser-cache.js');
  let snapshot;
  if (parserCacheAvailable()) {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(parserCachePath(), { readOnly: true });
    t.after(() => db.close());
    snapshot = db.prepare("SELECT * FROM source_snapshots WHERE source LIKE '%|claude-code'");
  }
  const baseline = snapshot?.get();
  if (snapshot) assert.ok(baseline);
  reply('held', '2026-11-05T09:31:00Z', 3, 'third');
  const ledger = process.env.VIBE_USAGE_MAGPIE_TEST_FILE;
  writeFileSync(ledger, '{"rid":"unrelated"');
  await f.sync();
  const tool = history().tools['claude-code'];
  assert.equal(tool.skipped, true);
  assert.equal(tool.buckets, 1, 'only the unshared earlier half hour is complete');
  assert.equal(tool.sessions, 1);
  assert.equal(tool.warnings.upload_withheld, 1);
  assert.match(f.stderr, /暂缓上传无法核对桥接的会话/);
  assert.deepEqual(loadState(), before);
  assert.equal(f.bodies.length, 1);
  assert.deepEqual(snapshot?.get(), baseline);

  fs.appendFileSync(ledger, '}\n');
  await f.sync();
  assert.deepEqual(f.bodies[1].buckets.map(b => [b.bucketStart, b.totalTokens]), [[next, 236]]);
  assert.deepEqual(f.bodies[1].sessions.map(s => s.activeSeconds), [12]);
  assert.deepEqual(f.bodies[1].activity.map(a => [a.bucketStart, a.outputSeconds[0]]), [[next, 7]]);
  await f.sync();
  assert.equal(f.bodies.length, 2);
});

function piFiles(t, source = 'pi-coding-agent') {
  const dir = mkdtempSync(join(home, 'pi-reset-'));
  isolate(t, { [source === 'omp' ? 'VIBE_USAGE_OMP_SESSION_DIRS' : 'VIBE_USAGE_PI_SESSION_DIRS']: dir,
    VIBE_USAGE_CINDY_DIRS: join(dir, 'absent') });
  parsers[source] = originals[source];
  return (id, timestamp, responseId, responseModel = 'openai/actual', input = 100) => writeFileSync(join(dir, id + '.jsonl'), [
    { type: 'session', id, timestamp, cwd: '/fixture/project' },
    { type: 'message', id, timestamp, message: { role: 'assistant', provider: 'magpie', model: 'group/lab',
      responseId, responseModel, usage: { input, output: 18 } } },
  ].map(JSON.stringify).join('\n') + '\n');
}

function priorityLedger(agent, model = 'actual') {
  writeFileSync(process.env.VIBE_USAGE_MAGPIE_TEST_FILE, JSON.stringify({
    t: start, agent, response_id: 'call', status: 200, provider: 'openai',
    model, tier_served: 'priority', in: 100, out: 18, cache_read: 0, cache_write: 0,
  }) + '\n');
}

for (const [source, model] of [
  ['claude-code', 'claude-sonnet-4-5'],
  ['claude-code', 'claude-opus-4-6[1m]:xhigh'],
  ['claude-code', 'us.anthropic.claude-sonnet-4-5-20250929-v1:0'],
  ['claude-code', 'eu.anthropic.claude-sonnet-4-5-20250929-v1:0'],
  ['claude-code', 'apac.anthropic.claude-sonnet-4-5-20250929-v1:0'],
  ['claude-code', 'us-gov.anthropic.claude-sonnet-4-5-20250929-v1:0'],
  ['claude-code', 'global.anthropic.claude-sonnet-4-5-20250929-v1:0'],
  ['claude-code', 'anthropic.claude-sonnet-4-5-20250929-v1:0'],
  // The pricing rule also matches "relay.", and Anthropic keeps the tool tier.
  ['claude-code', 'relay.anthropic.claude-sonnet-4-5'],
  ['claude-code', 'gemini-3-pro'],
  ['pi-coding-agent', 'anthropic/sonnet'],
  ['pi-coding-agent', 'google/flash'],
]) {
  test(source + ' uploads ' + model + ' on the first sync without waiting for a tier', async t => {
    const f = await fixture(t);
    f.guard.magpie.sources[source].startAt = start;
    t.mock.method(Date, 'now', () => Date.parse(start) + 1);
    writeFileSync(process.env.VIBE_USAGE_MAGPIE_TEST_FILE, '');
    const pi = source === 'pi-coding-agent';
    if (pi) piFiles(t)('call', start, 'call', model);
    else claudeFiles(t)('call', start, model);
    await f.sync();
    assert.equal(history().tools[source].windowGuard.reasons.ledger_pending, undefined);
    assert.deepEqual([...f.table.get(source + start).values()].map(row => row[1]), [pi ? 'magpie/' + model : model]);
    assert.equal(f.total(source), 118);
  });
}

for (const [source, model, expected] of [
  ['pi-coding-agent', 'openai/actual', 'magpie/openai/actual-priority'],
  ['claude-code', 'actual', 'actual-priority'],
  ['claude-code', 'gpt-6.2-astra', 'gpt-6.2-astra-priority'],
  ['claude-code', 'gpt-5.4:xhigh', 'gpt-5.4:xhigh-priority'],
  ['claude-code', 'o3', 'o3-priority'],
  ['claude-code', undefined, 'magpie/openai/actual-priority'],
]) {
  test(source + ' waits for a late Priority row (' + (model ?? 'missing model') + ')', async t => {
    const f = await fixture(t);
    f.guard.magpie.sources[source].startAt = start;
    t.mock.method(Date, 'now', () => Date.parse(start) + 600_000);
    const pi = source === 'pi-coding-agent';
    if (pi) piFiles(t)('call', start, 'call', model);
    else claudeFiles(t)('call', start, model);
    writeFileSync(process.env.VIBE_USAGE_MAGPIE_TEST_FILE, '');
    await f.sync();
    assert.equal(f.table.size, 0);
    assert.equal(history().tools[source].windowGuard.reasons.ledger_pending, 1);
    priorityLedger(pi ? 'pi' : 'claude', model?.split('/').at(-1));
    await f.sync();
    assert.deepEqual([...f.table.get(source + start).values()].map(row => row[1]), [expected]);
    assert.equal(f.total(source), 118);
    await f.sync();
    assert.equal(history().uploaded.buckets, 0);
  });
}

test('Pi does not wait before the tier cut or beyond ten minutes', async t => {
  const f = await fixture(t);
  const write = piFiles(t);
  const source = 'pi-coding-agent';
  f.guard.magpie.sources[source].startAt = next;
  writeFileSync(process.env.VIBE_USAGE_MAGPIE_TEST_FILE, '');
  let now = Date.parse(start) + 1;
  t.mock.method(Date, 'now', () => now);
  write('before', start, 'before');
  await f.sync();
  assert.equal(f.total(source), 118);
  now = Date.parse(next) + 600_001;
  write('expired', next, 'expired');
  await f.sync();
  assert.equal(f.total(source, next), 118);
});

test('reset keeps the rebuild marker for an incomplete ledger even without a guarded window', async t => {
  await fixture(t);
  claudeFiles(t)('native', start, 'claude-sonnet-4-5');
  writeFileSync(process.env.VIBE_USAGE_MAGPIE_TEST_FILE, '{');
  await resetLocal();
  assert.equal(loadState().rebuildMagpie, true);
});

test('a rebuild whose config was replaced meanwhile uploads nothing and keeps its marker (#266)', async t => {
  const f = await fixture(t);
  const source = 'pi-coding-agent';
  piFiles(t)('call', start, 'call');
  priorityLedger('pi');
  const linked = { ...loadConfig(), magpieStartAt: undefined };
  const other = { ...loadConfig(), apiKey: 'vbu_other', magpieStartAt: next };
  // The delete is through; the re-link lands while the rebuild reads its settings.
  f.onSettings = () => saveConfig(other);
  await assert.rejects(resetLocal(), { code: 'CONFIG_CHANGED' });
  assert.deepEqual(f.bodies, []);
  assert.deepEqual(loadConfig(), other);
  assert.equal(loadState().rebuildMagpie, true);
  assert.equal(history().result, 'failed');
  assert.equal(history().failure.code, 'config_changed');
  // The account linked again: its next sync rebuilds with the served models.
  f.onSettings = null;
  saveConfig(linked);
  await f.sync();
  assert.deepEqual([...f.table.get(source + start).values()].map(row => row[1]), ['magpie/openai/actual-priority']);
  assert.equal(loadConfig().magpieStartAt, 'none');
  assert.equal(loadState().rebuildMagpie, undefined);
});

test('reset with only cached settings holds concrete Pi models until the tier cut is known', async t => {
  const f = await fixture(t);
  const source = 'pi-coding-agent';
  await f.sync();
  piFiles(t)('call', start, 'call');
  priorityLedger('pi');
  f.rows = [bucket('High', 2)];
  f.settingsStatus = 400;
  await assert.rejects(resetLocal(), { code: 'WINDOW_GUARD_HELD' });
  assert.equal(history().tools[source].windowGuard.reasons.invalid_settings, 1);
  assert.equal(f.table.has(source + start), false);
  assert.equal(f.table.has(ag + start), false);
  assert.equal(loadState().rebuildMagpie, true);
  f.settingsStatus = 200;
  await f.sync();
  assert.equal(f.total(), 2);
  assert.equal([...f.table.get(source + start).values()][0][1], 'magpie/openai/actual-priority');
  assert.equal(loadState().rebuildMagpie, undefined);
});

test('Pi rebuilds and keeps syncing concrete response models without a ledger', async t => {
  const f = await fixture(t);
  const write = piFiles(t);
  const source = 'pi-coding-agent';
  saveConfig({ ...loadConfig(), magpieStartAt: undefined });
  write('one', start);
  await f.sync();
  assert.equal(loadConfig().magpieStartAt, 'none');
  await resetLocal();
  assert.equal(f.total(source), 118);
  assert.equal(loadState().rebuildMagpie, undefined);
  await f.sync();
  assert.equal(history().uploaded.buckets, 0);
  t.mock.method(Date, 'now', () => Date.parse(next) + 1);
  write('two', next, 'two');
  await f.sync();
  assert.equal(f.total(source, next), 118);
  for (const rows of f.table.values()) assert.equal([...rows.values()][0][1], 'magpie/openai/actual');
  assert.doesNotMatch(JSON.stringify(f.bodies), /group\/lab/);
});

test('routed Codex and OpenCode windows wait on reset even with warm caches, native windows advance', async t => {
  let DatabaseSync;
  try { ({ DatabaseSync } = await import('node:sqlite')); }
  catch { return t.skip('node:sqlite unavailable'); }
  const f = await fixture(t);
  const { dir, write } = codexFiles(t);
  write('route', start, 100, { model: 'group/lab' });
  write('direct', next, 777, { provider: 'openai', model: 'gpt-5' });
  isolate(t, { VIBE_USAGE_OPENCODE_DIRS: dir });
  parsers.opencode = originals.opencode;
  const db = new DatabaseSync(join(dir, 'opencode.db'));
  db.exec('CREATE TABLE message (id TEXT, session_id TEXT, data TEXT)');
  const insert = db.prepare('INSERT INTO message VALUES (?, ?, ?)');
  for (const [providerID, modelID, at] of [['magpie', 'group/lab', start], ['openai', 'gpt-5', next]]) {
    insert.run(providerID, 'session', JSON.stringify({ role: 'assistant', providerID, modelID,
      time: { created: Date.parse(at), completed: Date.parse(at) }, tokens: { input: 100, output: 18 } }));
  }
  db.close();
  await f.sync(); // seed Codex entries and the OpenCode snapshot before reset
  f.bodies.length = 0;
  await assert.rejects(resetLocal(), { code: 'WINDOW_GUARD_HELD' });
  await f.fail();
  assert.equal(f.table.size, 2);
  assert.equal(f.total('codex', next), 777);
  assert.equal(f.total('opencode', next), 118);
  assert.equal(loadState().rebuildMagpie, true);
  writeFileSync(process.env.VIBE_USAGE_MAGPIE_TEST_FILE, ['codex', 'opencode'].map(agent => JSON.stringify({
    t: start, agent, response_id: agent === 'codex' ? 'route' : undefined, session: 'session', status: 200,
    provider: 'openai', model: 'actual', in: 100, out: agent === 'codex' ? 0 : 18, cache_read: 0, cache_write: 0,
  })).join('\n') + '\n');
  await f.sync();
  assert.equal(f.total('codex'), 100);
  assert.equal(f.total('opencode'), 118);
  assert.doesNotMatch(JSON.stringify(f.bodies), /group\/lab/);
  assert.equal(loadState().rebuildMagpie, undefined);
});

test('after uninstalling Magpie, registered Codex and Claude sources rebuild and upload native calls', async t => {
  const f = await fixture(t);
  const { write } = codexFiles(t);
  const claude = claudeFiles(t);
  for (const s of ['codex', 'claude-code']) f.guard.magpie.sources[s] = { startAt: next };
  const add = (id, timestamp) => {
    write(id, timestamp, 777, { provider: 'openai', model: 'gpt-5' });
    claude(id, timestamp, 'claude-sonnet-4-5');
  };
  add('first', start);
  await resetLocal();
  assert.equal(loadState().rebuildMagpie, undefined);
  add('second', next);
  await f.sync();
  for (const at of [start, next]) {
    assert.equal(f.total('codex', at), 777);
    assert.equal(f.total('claude-code', at), 118);
  }
});

for (const outage of ['ledger', 'settings']) {
  test('unenrolled Claude group waits across reset and retries without ' + outage, async t => {
    const f = await fixture(t);
    const write = claudeFiles(t);
    await f.sync(); // cache the privacy choice for a settings outage
    write('call', start, 'group/lab');
    if (outage === 'settings') {
      priorityLedger('claude');
      f.settingsStatus = 400;
    } else {
      // A no-ledger whole-source snapshot from before reset lacks call evidence.
      await originals['claude-code']({ magpie: createMagpieContext({
        startAt: 'none', tierCuts: new Map([['claude-code', 0]]),
      }) });
    }
    await assert.rejects(resetLocal(), { code: 'WINDOW_GUARD_HELD' });
    await f.fail();
    assert.equal(loadState().rebuildMagpie, true);
    assert.equal(f.guard.magpie.sources['claude-code'].startAt, null);
    assert.equal(f.table.size, 0);
    if (outage === 'ledger') {
      write('same', start, 'claude-sonnet-4-5', 2);
      write('later', next, 'claude-sonnet-4-5');
      await f.fail();
      assert.equal(f.total('claude-code', next), 118);
      assert.equal(f.table.has('claude-code' + start), false);
      assert.equal(history().tools['claude-code'].windowGuard.reasons.ledger_unavailable, 1);
      priorityLedger('claude');
    } else f.settingsStatus = 200;
    await f.sync();
    assert.equal(f.total('claude-code'), outage === 'ledger' ? 138 : 118);
    assert.ok([...f.table.get('claude-code' + start).values()].some(row => row[1] === 'magpie/openai/actual-priority'));
    assert.equal(loadState().rebuildMagpie, undefined);
    await f.sync();
    assert.equal(history().uploaded.buckets, 0);
    assert.doesNotMatch(JSON.stringify(f.bodies), /group\/lab/);
  });
}

function ompGroup(t) {
  const dir = mkdtempSync(join(home, 'omp-reset-'));
  isolate(t, { VIBE_USAGE_OMP_SESSION_DIRS: dir });
  writeFileSync(join(dir, 'session.jsonl'), [
    { type: 'session', id: 'one', timestamp: start, cwd: '/fixture/project' },
    { type: 'message', id: 'reply', timestamp: start, message: { role: 'assistant', provider: 'magpie',
      model: 'group/lab', responseId: 'call', usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 } } },
  ].map(JSON.stringify).join('\n') + '\n');
  parsers.omp = originals.omp;
}

test('reset with no ledger survives ordinary retries and only clears after a confirmed OMP rebuild', async t => {
  const f = await fixture(t);
  ompGroup(t);
  f.guard.magpie.sources.omp = { startAt: next };
  await runReset(['--local'], { prompt: async () => 'y', runSync: options =>
    assert.rejects(runSync({ ...options, throws: true }), { code: 'WINDOW_GUARD_HELD' }) });
  f.rows = [bucket('High', 2)];
  await f.fail();
  assert.equal(f.table.has('omp' + start), false);
  assert.equal(f.total(), 2);
  assert.equal(history().tools.omp.windowGuard.reasons.ledger_unavailable, 1);
  delete f.settings.windowGuard;
  await f.fail();
  assert.equal(loadState().rebuildMagpie, true);
  assert.equal(f.table.has('omp' + start), false);
  f.settings.windowGuard = f.guard;
  writeFileSync(process.env.VIBE_USAGE_MAGPIE_TEST_FILE, JSON.stringify({ t: start, agent: 'omp', response_id: 'call',
    status: 200, provider: 'openai', model: 'actual', tier_served: 'priority', in: 100, out: 20,
    cache_read: 0, cache_write: 0 }) + '\n');
  f.modify = result => delete result.windowGuard;
  await f.fail();
  assert.equal(loadState().rebuildMagpie, true);
  f.modify = null;
  await f.sync();
  assert.equal(f.total('omp'), 120);
  assert.equal([...f.table.get('omp' + start).values()][0][1], 'magpie/openai/actual-priority');
  assert.equal(loadState().rebuildMagpie, undefined);
  assert.doesNotMatch(JSON.stringify(f.bodies), /group\/lab|rebuildMagpie/);
});

test('explicit reset rewinds an established local cut before the protected rebuild', async t => {
  const f = await fixture(t);
  saveConfig({ ...loadConfig(), magpieStartAt: next });
  const daemon = join(home, 'Library', 'LaunchAgents');
  mkdirSync(daemon, { recursive: true });
  writeFileSync(join(daemon, 'ai.vibecafe.vibe-usage.plist'), 'synthetic installed daemon');
  f.guard.magpie.sources.omp = { startAt: next };
  ompGroup(t);
  await runReset(['--local'], { prompt: async () => 'y', runSync: options =>
    assert.rejects(runSync({ ...options, throws: true }), { code: 'WINDOW_GUARD_HELD' }) });
  assert.equal(f.table.size, 0); // the session can still upload
  assert.equal(history().tools.omp.windowGuard.reasons.ledger_unavailable, 1);
  writeFileSync(process.env.VIBE_USAGE_MAGPIE_TEST_FILE, '');
  f.rows = [bucket('High', 100)];
  await runReset(['--local'], { prompt: async () => 'y' });
  assert.equal(loadConfig().magpieStartAt, 'none');
  assert.equal(f.bodies.at(-1).windowGuard.resetGeneration, 5);
  assert.equal(f.bodies.at(-1).windowGuard.scopes.find(s => s.source === 'omp').startAt, epoch);
});

test('a rebuild settles what an older service uploaded first and keeps its marker for windows still waiting', async t => {
  const f = await fixture(t);
  const write = piFiles(t, 'omp');
  const latest = '2026-11-05T10:00:00.000Z';
  for (const [id, at] of [['call', start], ['refused', next], ['recent', latest]]) write(id, at, id, null);
  const line = (response_id, t) => JSON.stringify({ t, agent: 'omp', response_id, status: 200, provider: 'openai',
    model: 'actual', in: 100, out: 18, cache_read: 0, cache_write: 0 }) + '\n';
  writeFileSync(process.env.VIBE_USAGE_MAGPIE_TEST_FILE, line('call', start) + line('refused', next));
  t.mock.method(Date, 'now', () => Date.parse(latest) + 1);
  // The delete is through and no device start is registered: an older service
  // gets its live-only names in before the rebuild.
  const row = ['project', 'group/lab', 100, 18, 0, 0, 0, 0];
  f.onSettings = () => {
    f.table.set('omp' + start, new Map([[rowKey(row), row]]));
    f.onSettings = null;
  };
  f.modify = result => {
    const refused = result.windowGuard?.windows[1];
    if (refused) Object.assign(refused, { status: 'held', code: 'snapshot_mismatch', written: 0 });
    f.table.delete('omp' + next);
  };
  await assert.rejects(resetLocal(), { code: 'WINDOW_GUARD_HELD' });
  assert.deepEqual(history().tools.omp.windowGuard, { accepted: 0, retainedHistory: 1, held: 2, rejected: 0,
    reasons: { ledger_pending: 1, snapshot_mismatch: 1 } });
  assert.deepEqual([...f.table.keys()], ['omp' + start]);
  // Neither the refused window nor the waiting one counts as settled.
  assert.deepEqual(Object.values(loadState().windowRetries).map(hint => hint.mode).sort(), ['full', 'retained']);
  assert.equal(loadState().rebuildMagpie, true);

  f.modify = null;
  await f.sync();
  assert.equal(f.total('omp', next), 118);
  assert.deepEqual(history().tools.omp.windowGuard.reasons, { ledger_pending: 1 });
  assert.equal(loadState().rebuildMagpie, true);

  fs.appendFileSync(process.env.VIBE_USAGE_MAGPIE_TEST_FILE, line('recent', latest));
  await f.sync();
  assert.deepEqual([...f.table.get('omp' + latest).values()].map(r => r[1]), ['magpie/openai/actual']);
  assert.equal(loadState().rebuildMagpie, undefined, 'the settled half hour does not hold the marker');
  assert.deepEqual([...f.table.get('omp' + start).values()], [row]);
  await f.sync();
  assert.equal(history().uploaded.buckets, 0);
  assert.equal(history().tools.omp.windowGuard, undefined);
});
