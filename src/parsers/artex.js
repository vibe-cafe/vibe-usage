import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { spawn } from 'node:child_process';
import { aggregateToBuckets } from './aggregate.js';

const SOURCE = 'artex';

// Read-only ledger query. Only the allow-listed identity/token columns are
// selected; task_id is hashed upstream by other trackers but this parser emits
// no sessions, so it is not selected at all. No message/prompt/content table
// is touched.
const LEDGER_QUERY = `
SELECT row_to_json(usage_row)
FROM (
    SELECT id,
           floor(extract(epoch FROM ts) * 1000)::bigint AS timestamp,
           nullif(btrim(model), '') AS model,
           input_tokens, output_tokens, cache_read, cache_write
    FROM public.llm_usage
    WHERE input_tokens <> 0 OR output_tokens <> 0 OR cache_read <> 0 OR cache_write <> 0
    ORDER BY id
) AS usage_row;
`;

const PSQL_BIN = process.platform === 'win32' ? 'psql.exe' : 'psql';
const PSQL_TIMEOUT_MS = 20_000;
const STDOUT_LIMIT_BYTES = 256 * 1024 * 1024;

/**
 * Resolve the ARTEX config.json path. `ARTEX_CONFIG` is the real, user-set
 * configuration (preserved into the background service); `VIBE_USAGE_ARTEX_CONFIG`
 * is a test-only fixture override and is deliberately not preserved by the
 * daemon service, matching the Kilo `KILO_DB` / `VIBE_USAGE_KILO_DIRS` split.
 * Returns the raw trimmed string, or null when neither variable is set.
 */
function resolveArtexConfigPath(env = process.env) {
  const fixture = env.VIBE_USAGE_ARTEX_CONFIG?.trim();
  const primary = env.ARTEX_CONFIG?.trim();
  return fixture || primary || null;
}

function skippedResult(warning) {
  return { buckets: [], sessions: [], skipped: true, warnings: [warning] };
}

function parseConfig(rawPath) {
  let config;
  try {
    const text = readFileSync(rawPath, 'utf-8').replace(/^\uFEFF/, '');
    config = JSON.parse(text);
  } catch {
    return { error: 'artex: cannot read the ARTEX configuration file.' };
  }
  const db = config && typeof config === 'object' ? config.database : null;
  const host = String(db?.host ?? '').trim();
  const user = String(db?.user ?? '').trim();
  const dbname = String(db?.dbname ?? '').trim();
  const port = Number(db?.port);
  const password = typeof db?.password === 'string' ? db.password : '';
  if (!host || !user || !dbname || !Number.isFinite(port) || port <= 0) {
    return { error: 'artex: the ARTEX configuration needs database host, port, user and dbname.' };
  }
  return { db: { host, user, dbname, port, password } };
}

function buildProcessEnv(db, password) {
  const env = { ...process.env };
  // Never let a pre-existing service file or alias override the ledger
  // connection; the reference tracker drops these too.
  delete env.PGHOSTADDR;
  delete env.PGSERVICE;
  env.PGHOST = db.host;
  env.PGPORT = String(db.port);
  env.PGUSER = db.user;
  env.PGDATABASE = db.dbname;
  env.PGCLIENTENCODING = 'UTF8';
  env.PGCONNECT_TIMEOUT = '5';
  env.PGOPTIONS = '-c default_transaction_read_only=on -c statement_timeout=15000';
  // The password travels only through PGPASSWORD, never through argv, the
  // command line, logs, warnings or error messages.
  if (password) {
    env.PGPASSWORD = password;
  } else {
    delete env.PGPASSWORD;
  }
  return env;
}

function resolvePsqlPath(configDir, env) {
  const override = env.VIBE_USAGE_ARTEX_PSQL?.trim();
  if (override) return override;
  const bundled = join(configDir, 'pgsql', 'bin', PSQL_BIN);
  if (existsSync(bundled)) return bundled;
  return PSQL_BIN;
}

function runPsql(psqlPath, db, password) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      psqlPath,
      ['-X', '-w', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '--command', LEDGER_QUERY],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: buildProcessEnv(db, password),
      },
    );

    let buffer = '';
    let stdoutBytes = 0;
    let timedOut = false;
    let failed = false;
    const lines = [];

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBytes += Buffer.byteLength(chunk, 'utf-8');
      if (stdoutBytes > STDOUT_LIMIT_BYTES) {
        failed = true;
        child.kill();
        return;
      }
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) lines.push(line);
      }
    });
    // stderr is discarded on purpose: it can echo connection details, and the
    // failure warning reports a category only, never credentials or raw text.
    child.stderr.setEncoding('utf8');
    child.stderr.resume();

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, PSQL_TIMEOUT_MS);

    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (failed) reject(new Error('ledger output too large'));
      else if (timedOut) reject(new Error('timeout'));
      else resolve({ code, lines });
    });
  });
}

function validateRow(row) {
  if (typeof row !== 'object' || row === null) return 'invalid_row';
  const timestamp = Number(row.timestamp);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return 'invalid_timestamp';
  const input = Number(row.input_tokens);
  const output = Number(row.output_tokens);
  const cacheRead = Number(row.cache_read);
  const cacheWrite = Number(row.cache_write);
  for (const count of [input, output, cacheRead, cacheWrite]) {
    if (!Number.isFinite(count) || count < 0) return 'negative_count';
  }
  if (input < cacheRead + cacheWrite) return 'inconsistent_counts';
  return null;
}

export async function parse() {
  const rawPath = resolveArtexConfigPath();
  // Unset: the tool is opt-in and must stay invisible to detection and sync.
  if (!rawPath) return { buckets: [], sessions: [] };

  if (!isAbsolute(rawPath)) {
    return skippedResult('artex: ARTEX_CONFIG must be an absolute path to the ARTEX config.json file.');
  }
  // A missing config file is an ordinary "not configured" state, like a
  // missing SQLite ledger: stay silent and return no buckets.
  if (!existsSync(rawPath)) return { buckets: [], sessions: [] };

  const { db, error } = parseConfig(rawPath);
  if (error) return skippedResult(error);

  const psqlPath = resolvePsqlPath(dirname(rawPath), process.env);

  let result;
  try {
    result = await runPsql(psqlPath, db, db.password);
  } catch (err) {
    const code = err && err.code;
    if (code === 'ENOENT') {
      return skippedResult(
        'psql CLI not found. Install PostgreSQL client tools (or add psql to PATH) to sync ARTEX data.',
      );
    }
    if (err && err.message === 'timeout') {
      return skippedResult(`artex: reading the ARTEX usage ledger timed out after ${PSQL_TIMEOUT_MS / 1000}s.`);
    }
    return skippedResult('artex: could not read the ARTEX usage ledger.');
  }

  if (result.code !== 0) {
    return skippedResult(`artex: could not read the ARTEX usage ledger (psql exited with code ${result.code}).`);
  }

  const entries = [];
  for (const line of result.lines) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      return skippedResult('artex: the ARTEX usage ledger returned an unreadable row.');
    }
    // A single dirty row rejects the whole read: returning partial totals
    // would mix bad counters into the incremental sync state.
    if (validateRow(row)) {
      return skippedResult('artex: inconsistent token counts in the ARTEX usage ledger; skipping this sync to protect prior state.');
    }

    const timestamp = new Date(Number(row.timestamp));
    if (Number.isNaN(timestamp.getTime())) {
      return skippedResult('artex: inconsistent token counts in the ARTEX usage ledger; skipping this sync to protect prior state.');
    }

    const input = Number(row.input_tokens);
    const output = Number(row.output_tokens);
    const cacheRead = Number(row.cache_read);
    const cacheWrite = Number(row.cache_write);
    if (input + output + cacheRead + cacheWrite === 0) continue;

    const modelRaw = typeof row.model === 'string' ? row.model.trim() : '';
    entries.push({
      source: SOURCE,
      model: modelRaw || 'unknown',
      // The ledger has no project/workspace column; do not invent one.
      project: 'unknown',
      timestamp,
      // input_tokens already includes cache reads and writes; the uncached
      // input is the remainder. cache_read stays cached input; the untyped
      // cache write goes to the cheaper 5m cache-creation bucket (same rule
      // as DimAgent / CodeArts). output_tokens is the full output; ARTEX
      // records no separate reasoning counter.
      inputTokens: input - cacheRead - cacheWrite,
      outputTokens: output,
      cachedInputTokens: cacheRead,
      reasoningOutputTokens: 0,
      cacheCreation5mTokens: cacheWrite,
    });
  }

  return {
    buckets: aggregateToBuckets(entries),
    // The ledger records call times only, with no session duration; sessions
    // are not inferred.
    sessions: [],
  };
}
