import { KIKI_SOURCE_ID, independentKikiRoots, inspectKikiHome, resolveKikiRoots } from '../kiki-roots.js';
import { normalizeExtraRoot } from '../extra-roots.js';
import { parseCurrentKimiRoots } from './kimi-code.js';
import { resolveKimiCodeRoots } from '../kimi-roots.js';

// Strip only known routing/provider prefixes, never arbitrary slash-bearing
// model ids (e.g. Qwen/Qwen3.8-Flash). Nested known routes are stripped in order.
export const KIKI_MODEL_PREFIXES = Object.freeze([
  'axon', 'axon-message', 'axon-chat', 'kimi-code', 'anthropic',
  'deepseek', 'z-ai', 'hub', 'stealth', 'st', 'minimax',
]);

export function normalizeKikiModel(model, prefixes = KIKI_MODEL_PREFIXES) {
  if (typeof model !== 'string' || !model) return 'unknown';
  let normalized = model;
  for (;;) {
    const slash = normalized.indexOf('/');
    if (slash < 0 || slash === normalized.length - 1
      || !prefixes.includes(normalized.slice(0, slash))) return normalized;
    normalized = normalized.slice(slash + 1);
  }
}

export async function parse({ excludeRoots = [], extraRoots = [] } = {}) {
  const extraHomes = [];
  for (const root of extraRoots) {
    const path = normalizeExtraRoot(root);
    const inspected = inspectKikiHome(path);
    if (inspected.error) {
      return {
        buckets: [],
        sessions: [],
        skipped: true,
        warnings: [`kiki: 额外根目录读取失败，已保留上次同步数据: ${path}`],
      };
    }
    if (!inspected.ok) {
      return {
        buckets: [],
        sessions: [],
        skipped: true,
        warnings: [`kiki: 额外根目录不可用，已跳过本次 Kiki 同步: ${path}`],
      };
    }
    extraHomes.push(inspected.home);
  }
  const allRoots = [...resolveKikiRoots(), ...extraHomes];
  const result = parseCurrentKimiRoots(independentKikiRoots([...resolveKimiCodeRoots(), ...excludeRoots], allRoots), {
    source: KIKI_SOURCE_ID,
    normalizeModel: normalizeKikiModel,
    deduplicateCopies: true,
  });
  if (result?.skipped) {
    return {
      buckets: [],
      sessions: [],
      skipped: true,
      warnings: result.warnings ?? [],
    };
  }
  return result ?? { buckets: [], sessions: [] };
}
