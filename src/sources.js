import { existsSync } from 'node:fs';
import { loadConfig } from './config.js';
import { TOOLS } from './tools.js';

/**
 * `source discover --json` (cross-repository contract for desktop apps,
 * versioned by `schemaVersion`; documented in docs/source-discover-json.md).
 *
 * Purely local and read-only: checks whether each registered usage source in
 * `TOOLS` has a local data directory or store on this machine (including any
 * additional roots configured in `config.json`). Never reaches the network,
 * runs a parser, reads credentials or quotas, writes files, or uploads.
 */

export const SOURCE_DISCOVERY_SCHEMA_VERSION = 1;

// Tools without a parser of their own: their rows are merged into these
// sources' uploads (cindy-ledger.js). Shared with doctor.js.
export const MERGED_SOURCES = Object.freeze({
  cindy: Object.freeze(['codex', 'pi-coding-agent']),
});

export function toolDetected(tool, options = {}) {
  try {
    return tool.detectDataDirs
      ? tool.detectDataDirs(options).length > 0
      : existsSync(tool.dataDir);
  } catch {
    return false;
  }
}

export function discoverUsageSources({ config = loadConfig() } = {}) {
  const toolOptions = {
    codexExtraHome: config?.codexExtraHome,
    extraRoots: config?.extraRoots,
  };
  const sources = TOOLS.map(tool => {
    const mergedInto = MERGED_SOURCES[tool.id] ?? null;
    return {
      id: tool.id,
      name: tool.name,
      detected: toolDetected(tool, toolOptions),
      mergedInto: mergedInto ? [...mergedInto] : null,
    };
  });
  return {
    schemaVersion: SOURCE_DISCOVERY_SCHEMA_VERSION,
    sources,
  };
}

function fail(message) {
  throw new Error(message);
}

export async function runSource(args = []) {
  const subcommand = args[0];
  if (subcommand === 'discover') {
    const unknown = args.slice(1).filter(argument => argument !== '--json');
    if (unknown.length > 0) fail(`Unknown source discover option: ${unknown[0]}`);
    console.log(JSON.stringify(discoverUsageSources()));
    return;
  }
  fail(`Unknown source subcommand: ${subcommand || '(none)'}`);
}
