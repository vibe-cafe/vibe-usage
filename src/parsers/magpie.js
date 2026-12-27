import { closeSync, createReadStream, fstatSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';
import { createGunzip } from 'node:zlib';
import { HALF_HOUR_MS, magpieStartTime } from '../magpie-migration.js';
import { isMagpieGroup as isGroup, roundToHalfHour } from './aggregate.js';

const CHUNK_SIZE = 64 * 1024;
const BRIDGE_AGENTS = new Set(['claude', 'codex', 'pi', 'omp', 'opencode']);
const concrete = model => typeof model === 'string' && model.length > 0
  && !isGroup(model) && !['auto', 'unknown', 'default'].includes(model);
const bareModel = model => model.split('/').at(-1).replace(/\[1m\]/gi, '')
  .replace(/:(?:none|minimal|low|medium|high|xhigh|max)(?:\+(?:none|minimal|low|medium|high|xhigh|max))*$/, '')
  .replace(/-(?:priority|fast|flex)$/, '');
const countsEqual = (a, b) => a.length === b.length && a.every((n, i) => n === b[i]);

function parseLine(line) {
  try { return JSON.parse(line); } catch { return null; }
}

function ledgerModel(row) {
  const actual = row.model === 'auto' ? row.served : row.model;
  const tier = ['priority', 'fast', 'flex'].includes(row.tier_served) ? `-${row.tier_served}` : '';
  return concrete(actual) && typeof row.provider === 'string' && row.provider
    ? `magpie/${row.provider}/${actual}${tier}` : null;
}

function attributedModel(entry, actual, kind) {
  if (!actual || (!isGroup(entry.model) && bareModel(actual) === bareModel(entry.model))) return entry.model;
  // Preserve Claude's existing fast marker without adding it twice.
  if (kind === 'claude' && entry.magpie.fast && !/-(?:priority|fast|flex)$/.test(actual)) return actual + '-fast';
  return actual;
}

// A Codex subscription can be logged as openai too. Only the API's
// explicit default means standard. Never retain the upstream address.
function servedTier({ provider, host, tier_served: tier }) {
  if (!['openai', 'codex', 'chatgpt'].includes(provider)) return null;
  const api = host === 'api.openai.com';
  if (host != null && host !== '' && !api && host !== 'chatgpt.com') return null;
  if (tier === 'priority' || tier === 'ultrafast') return tier;
  if (api && tier === 'flex') return tier;
  return api && tier === 'default' ? '' : null;
}

// Claude Code also tags direct calls for matching. Only skip the wait for
// known families that keep tool speed. "claude-unknown" is a parser fallback.
function mayOverrideTier(model) {
  if (!concrete(model)) return true;
  if (model.includes('/')) return !/^(?:anthropic|claude|google|gemini)\//i.test(model);
  const id = bareModel(model).toLowerCase();
  // Match the website's Bedrock prefix rule (BEDROCK_ANTHROPIC_PREFIX in pricing.ts).
  if (/^(?:[a-z]+(?:-[a-z]+)?\.)?anthropic\.claude-/.test(id)) return false;
  return id === 'claude-unknown' || !/^(?:claude|gemini)-/.test(id);
}

const reasoning = /:(?:none|minimal|low|medium|high|xhigh|max)(?:\+(?:none|minimal|low|medium|high|xhigh|max))*$/;
const baseId = model => model.split('/').at(-1).replace(/\[1m\]/gi, '').replace(reasoning, '');

function tierModel(entry, kind, row, rawStart, nativeStart, legacy) {
  const m = entry.magpie;
  let tool = m.rawModel || entry.model;
  let tier = m.toolTier || (m.fast ? 'fast' : '');
  if (m.fast) tool = tool.replace(/-fast$/, '');
  const actual = row?.model === 'auto' ? row.served : row?.model;
  const resolved = concrete(actual) && typeof row.provider === 'string' && row.provider;
  const pi = kind === 'pi' && concrete(m.responseModel);
  const target = pi ? m.responseModel : resolved ? actual : null;
  // Only strip an unstructured suffix when the matched base confirms it.
  // A real model such as grok-4-fast must keep its name.
  if (target && baseId(tool) !== baseId(target)) {
    const suffix = tool.match(/-(fast|priority|ultrafast|flex|batch)(?=:|$)/);
    const plain = suffix && tool.replace(suffix[0], '');
    if (plain && baseId(plain) === baseId(target)) {
      tool = plain;
      tier ||= suffix[1];
    }
  }
  const model = !target || (!isGroup(tool) && baseId(tool) === baseId(target))
    ? tool : 'magpie/' + (pi ? target : row.provider + '/' + target);
  if (resolved && (!pi || baseId(target) === baseId(actual))) tier = row.confirmedTier ?? tier;
  if (kind === 'codex' && tier === 'ultrafast' && (nativeStart == null || rawStart < nativeStart)) return legacy;
  return tier && model !== 'unknown' && !model.endsWith('-' + tier) ? model + '-' + tier : model;
}

function archiveFiles(dir) {
  const files = new Map();
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); }
  catch (err) {
    if (err.code === 'ENOENT') return files;
    throw err;
  }
  for (const entry of entries) {
    const match = /^usage-(\d{6})\.jsonl(\.gz)?$/.exec(entry.name);
    if (!match || match[1] === '000000') continue;
    if (!entry.isFile()) throw new Error('Invalid ledger archive');
    const number = Number(match[1]);
    // Magpie may still be writing the compressed sibling.
    if (!match[2] || !files.has(number)) files.set(number, join(dir, entry.name));
  }
  return files;
}

// The append-only ledger is chronological. Scan backwards to the cut minus a
// day, then read forwards. No index or durable copy of Magpie data is created.
function recentOffset(fd, size, since) {
  if (!Number.isFinite(since)) return 0;
  let end = size;
  let suffix = Buffer.alloc(0);
  while (end > 0) {
    const start = Math.max(0, end - CHUNK_SIZE);
    const chunk = Buffer.alloc(end - start);
    if (readSync(fd, chunk, 0, chunk.length, start) !== chunk.length) throw new Error('Short ledger read');
    const data = Buffer.concat([chunk, suffix]);
    let right = data.length;
    for (let i = data.length - 1; i >= 0; i--) {
      if (data[i] !== 10) continue;
      const row = parseLine(data.subarray(i + 1, right).toString('utf8'));
      if (row && Date.parse(row.t) < since) return start + right;
      right = i;
    }
    suffix = data.subarray(0, right);
    end = start;
  }
  return 0;
}

/** One context per sync. Serialize the five parsers' reads after each tool
 * has captured its snapshot. Each sealed segment is read once, followed by
 * the live tail. Only allow-listed accounting metadata survives each line.
 */
export function createMagpieContext({ startAt, onPossible, onArchiveMove, growFirst, tierCuts = new Map(), now = Date.now() } = {}) {
  const file = process.env.VIBE_USAGE_MAGPIE_TEST_FILE
    || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'magpie', 'usage.jsonl');
  const archiveDir = join(dirname(file), 'usage-archive');
  const loaded = new Set();
  // Track only the live segment, not another index over the entire archive.
  let liveRows = new WeakSet();
  const anonymousOpenCode = new Map();
  const tierConflicts = new WeakSet();
  const responses = new Map();
  const conflictingResponses = new Set();
  const sessions = new Map();
  const bridgeRequests = new Set();
  let lastSnapshot;
  let offset = null;
  let partial = false;
  let queue = Promise.resolve();
  let possibleChecked = false;
  const signals = () => ({ sources: new Set(), pending: [], tooLong: [] });
  const ctx = {
    startAt, failed: false, bytesRead: 0, ledgerExists: undefined, tierCuts, ...signals(),
    get incomplete() { return partial || this.failed; },
    // All parsers observe the same ledger and cut, including changes made
    // by discover(). Each writes only its own attribution decisions.
    forParser({ trackLedgerWindows = false } = {}) {
      const parser = Object.assign(Object.create(ctx), signals());
      if (trackLedgerWindows) parser.ledgerWindowStarts = new Set();
      return parser;
    },
    discover(hasResponseModel = false) {
      let live;
      let archives = new Map();
      try { live = statSync(file); }
      catch (err) { if (err.code !== 'ENOENT') ctx.failed = true; }
      try { archives = archiveFiles(archiveDir); }
      catch { ctx.failed = true; }
      // Between discovery and a parser's read a segment can change from
      // plain to gzip, but losing its number leaves a gap in bridge evidence.
      if (lastSnapshot) {
        const previous = lastSnapshot.live;
        for (const number of lastSnapshot.archives.keys()) if (!archives.has(number)) ctx.failed = true;
        if (previous && archives.size === lastSnapshot.archives.size
          && (!live || live.ino !== previous.ino || live.size < previous.size)) ctx.failed = true;
      }
      lastSnapshot = { live, archives };
      const present = !!live || archives.size > 0;
      ctx.ledgerExists ??= present || ctx.failed;
      if (present || ctx.failed || hasResponseModel) {
        if (ctx.startAt === undefined && onPossible && !possibleChecked) {
          possibleChecked = true;
          ctx.startAt = onPossible();
        }
      }
      return lastSnapshot;
    },
    prepare(hasResponseModel = false) {
      queue = queue.then(() => readSnapshot(hasResponseModel));
      return queue;
    },
    isBridge(requestIds) {
      // null means the session could be a bridge. Even before the model
      // cut, neither its tokens nor its timing can be sent in that case.
      let unknown = false;
      for (const id of requestIds) {
        if (!id) continue;
        if (ctx.failed) return null;
        if (bridgeRequests.has(id)) return true;
        if (partial) unknown = true;
      }
      return unknown ? null : false;
    },
    // `others`: the parser's remaining usage, which shares its half hours.
    async attribute(entries, kind, nativeStart = null, others = []) {
      // The names of such a call may only change in a half hour the server
      // compares. Without that offer (readWindowSettings()) they stay.
      const isCandidate = e => e.magpie && (!e.magpie.groupOnly || tierCuts.has(e.source));
      const candidates = entries.filter(isCandidate);
      if (!candidates.length) return entries;
      // Claude already prepared this snapshot for bridge exclusion.
      if (kind !== 'claude') await ctx.prepare(kind === 'pi' && candidates.some(e => concrete(e.magpie.responseModel)));
      const cut = magpieStartTime(ctx.startAt);
      // A Codex call known only by its group name can be renamed from the cut
      // on. Until there is one, native Codex uploads as if it were not there.
      if (kind === 'claude' ? candidates.some(e => isGroup(e.model))
        : cut !== null || candidates.some(e => !e.magpie.groupOnly)) this.sources.add(candidates[0].source);
      // A reset removed the old hashes. Identify dependent calls before
      // attribution can replace a route name, even without a confirmed cut.
      // Claude lacks a provider flag. Pi can resolve a reply locally.
      if (this.ledgerWindowStarts) {
        for (const e of candidates) {
          if (kind === 'claude' && !isGroup(e.model)) continue;
          // Goes up as a native call, and the server renames it if the ledger
          // comes back. Holding it would keep native usage off the site too.
          if (e.magpie.groupOnly) continue;
          // Without a cut even Pi would still emit the original group.
          if (kind === 'pi' && cut !== null && concrete(e.magpie.responseModel)) continue;
          this.ledgerWindowStarts.add(roundToHalfHour(e.timestamp).toISOString());
        }
      }
      if (cut === null || ctx.failed) return entries;
      // OpenCode has no response id: require a one-to-one match in both
      // directions, including two local messages competing for one ledger row.
      const matches = new Map();
      const claims = new Map();
      for (const e of candidates) {
        const m = e.magpie;
        const pool = kind === 'opencode' ? sessions.get(m.sessionId) : responses.get(m.responseId);
        const rows = (pool || []).filter(row => {
          const counts = kind === 'codex'
            ? [row.input + row.cached + row.written, row.output, row.cached]
            : [row.input, row.output, row.cached, row.written];
          return countsEqual(m.counts, counts) && (kind !== 'opencode'
            || Math.abs(m.completed - row.completed) <= 2000);
        });
        matches.set(e, rows);
        if (rows.length) this.sources.add(e.source);
        if (kind === 'opencode') for (const row of rows) claims.set(row, (claims.get(row) || 0) + 1);
      }
      const attributed = entries.map(e => {
        if (!isCandidate(e)) return e;
        const time = new Date(e.timestamp).getTime();
        if (time < cut) return e;
        const m = e.magpie;
        const piModel = kind === 'pi' && concrete(m.responseModel);
        const possible = matches.get(e);
        const rows = conflictingResponses.size ? possible.filter(row => !conflictingResponses.has(row.responseId)) : possible;
        const unique = rows.length === 1 && (kind !== 'opencode' || claims.get(rows[0]) === 1);
        const actual = piModel ? `magpie/${m.responseModel}` : unique ? ledgerModel(rows[0]) : null;
        const tierCut = tierCuts.get(e.source);
        const raw = tierCut == null ? null : roundToHalfHour(e.timestamp).getTime();
        const useTier = raw !== null && Math.floor(raw / HALF_HOUR_MS) * HALF_HOUR_MS >= tierCut;
        if (now - time <= 600_000) {
          const waitForModel = !actual && (kind !== 'claude' || isGroup(e.model));
          // A concrete model can arrive before the ledger records its served tier.
          const waitForTier = useTier && !unique && ctx.ledgerExists && !ctx.incomplete
            && mayOverrideTier(piModel ? m.responseModel : e.model);
          if (waitForModel || waitForTier) {
            const window = raw ?? Math.floor(time / HALF_HOUR_MS) * HALF_HOUR_MS;
            this.pending.push({ source: e.source, project: e.project, bucketStart: new Date(window).toISOString() });
          }
        }
        const legacy = attributedModel(e, actual, kind);
        let model = legacy;
        if (useTier) {
          const match = unique && possible.length === 1 && !tierConflicts.has(rows[0]) ? rows[0] : null;
          model = tierModel(e, kind, match, raw, nativeStart, legacy);
          if (model.length > 100) this.tooLong.push({ source: e.source, bucketStart: new Date(raw).toISOString() });
        }
        if (onArchiveMove && loaded.size && !piModel && possible.some(involvesArchive)) {
          if (model !== e.model) onArchiveMove(e, e.model, model);
          // A conflicting archive can undo a formerly unique match. Keep
          // possible old names only for the guard, even after the live row
          // itself rotates. Ambiguous rows never supply the uploaded model.
          if (!unique || possible.length > 1) {
            for (const row of possible) {
              const prior = attributedModel(e, ledgerModel(row), kind);
              if (prior !== model) onArchiveMove(e, prior, model);
            }
          }
        }
        return model === e.model ? e : { ...e, model };
      });
      const halfHour = e => Math.floor(roundToHalfHour(e.timestamp).getTime() / HALF_HOUR_MS) * HALF_HOUR_MS;
      const renamed = new Set(attributed.filter((e, i) => e !== entries[i] && e.magpie.groupOnly).map(halfHour));
      if (!growFirst || !renamed.size) return attributed;
      // Under the names 0.15.23 and earlier gave these calls (windowsToGrow()).
      const uploaded = attributed.map((e, i) => (e.magpie?.groupOnly ? entries[i] : e));
      const grow = growFirst([...others, ...uploaded], renamed);
      return grow.size ? attributed.map((e, i) => (grow.has(halfHour(e)) ? uploaded[i] : e)) : attributed;
    },
  };

  function involvesArchive(row) {
    // A conflicting response id disqualifies even a row whose counts match
    // when the archived counterpart has different counts.
    return !liveRows.has(row) || (conflictingResponses.has(row.responseId)
      && responses.get(row.responseId).some(other => !liveRows.has(other)));
  }

  async function readSnapshot(hasResponseModel) {
    const { live, archives } = ctx.discover(hasResponseModel);
    if (ctx.failed) return;
    try {
      const cut = magpieStartTime(ctx.startAt);
      const since = cut === null ? -Infinity : cut - 86_400_000;
      for (const [number, path] of [...archives].sort(([a], [b]) => a - b)) {
        if (loaded.has(number)) continue;
        let pending = Buffer.alloc(0);
        const transforms = path.endsWith('.gz') ? [createGunzip()] : [];
        await pipeline(createReadStream(path), ...transforms, async chunks => {
          for await (const chunk of chunks) pending = consume(chunk, pending, since, true);
        });
        // A sealed segment cannot finish a torn record on a later append.
        if (pending.length) throw new Error('Incomplete ledger archive');
        loaded.add(number);
        liveRows = new WeakSet();
        // Rotation between parsers moves the old live prefix into this
        // segment. The new live file must start at its own offset.
        offset = null;
        partial = false;
      }
      if (live) readLive(live, since);
    } catch {
      ctx.failed = true;
    }
  }

  function readLive(snapshot, since) {
    if (!snapshot.isFile()) throw new Error('Not a ledger');
    const fd = openSync(file, 'r');
    try {
      // The live file may have rotated while the archives were streaming.
      const opened = fstatSync(fd);
      if (opened.ino !== snapshot.ino || opened.dev !== snapshot.dev || opened.size < snapshot.size) {
        throw new Error('Ledger changed while reading');
      }
      offset ??= recentOffset(fd, snapshot.size, since);
      let position = offset;
      let pending = Buffer.alloc(0);
      while (position < snapshot.size) {
        const chunk = Buffer.alloc(Math.min(CHUNK_SIZE, snapshot.size - position));
        if (readSync(fd, chunk, 0, chunk.length, position) !== chunk.length) throw new Error('Short ledger read');
        position += chunk.length;
        pending = consume(chunk, pending, since);
      }
      // Retry an unfinished live line on the next prepare/sync.
      offset = position - pending.length;
      partial = pending.length > 0;
    } finally {
      closeSync(fd);
    }
  }

  function consume(chunk, pending, since, fromArchive = false) {
    ctx.bytesRead += chunk.length;
    const data = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    let start = 0;
    for (let end; (end = data.indexOf(10, start)) !== -1; start = end + 1) {
      const row = parseLine(data.toString('utf8', start, end));
      if (!row) continue;
      const time = Date.parse(row.t);
      if (time >= since) addRow(row, time, fromArchive);
    }
    return data.subarray(start);
  }

  function addRow(row, time, fromArchive) {
    if (!Number.isInteger(row.status) || row.status < 200 || row.status >= 300
      || row.handed_on === true || row.source === 'reported'
      || (typeof row.computer === 'string' && row.computer.length > 0)) return;
    if (row.provider === 'claude' && typeof row.rid === 'string' && row.rid
      && BRIDGE_AGENTS.has(row.agent)) bridgeRequests.add(row.rid);
    const counts = [row.in, row.out, row.cache_read, row.cache_write];
    if (!counts.every(n => Number.isSafeInteger(n) && n >= 0)) return;
    if (!row.response_id && !(row.agent === 'opencode' && row.session)) return;
    const record = {
      responseId: row.response_id, rid: row.rid, session: row.session, agent: row.agent,
      t: row.t, ms: row.ms, status: row.status, provider: row.provider,
      model: row.model, served: row.served, tier_served: row.tier_served,
      input: row.in, output: row.out, cached: row.cache_read, written: row.cache_write,
      completed: time + (row.ms || 0),
    };
    // Keep the legacy equality and archive-conflict rules byte-for-byte.
    Object.defineProperty(record, 'confirmedTier', { value: servedTier(row) });
    // Use the response index itself for copy checks. One id can have
    // conflicting candidates, so only identical accounting records collapse.
    if (row.response_id) {
      const pool = responses.get(row.response_id);
      if (!pool) responses.set(row.response_id, [record]);
      else {
        for (const prior of pool) {
          if (prior.confirmedTier !== record.confirmedTier || tierConflicts.has(prior)
            || prior.provider !== record.provider || prior.model !== record.model
            || (prior.model === 'auto' && prior.served !== record.served)) {
            tierConflicts.add(prior);
            tierConflicts.add(record);
          }
        }
        if (pool.some(r => isDeepStrictEqual(r, record))) return;
        if (ledgerModel(pool[0]) !== ledgerModel(record)) conflictingResponses.add(row.response_id);
        pool.push(record);
      }
    } else {
      // OpenCode can still match by session, completion time and usage.
      const key = JSON.stringify(record);
      const prior = anonymousOpenCode.get(key);
      if (prior) {
        if (prior.confirmedTier !== record.confirmedTier) tierConflicts.add(prior);
        return;
      }
      anonymousOpenCode.set(key, record);
    }
    if (!fromArchive && loaded.size) liveRows.add(record);
    if (row.agent === 'opencode' && row.session) {
      if (!sessions.has(row.session)) sessions.set(row.session, []);
      sessions.get(row.session).push(record);
    }
  }
  return ctx;
}
