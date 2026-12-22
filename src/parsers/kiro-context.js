// Effective UTC dates for known Kiro windows, newest first. Sources:
// https://kiro.dev/docs/models/ (windows), https://kiro.dev/docs/models/available-models/
// (availability), https://kiro.dev/changelog/models/ (dated launches).
// Do not backdate the current catalog into periods with no reliable window.
// https://kiro.dev/changelog/models/gpt-5-6/
// https://kiro.dev/changelog/models/gpt-5-6-1m-context-window/
const GPT_56 = [
  ['2026-12-09', 986_000], // 1M tier: prompt window observed in CLI 3.5.0 --list-models
  ['2026-09-14', null], // gradual rollout: not all clients had the larger window
  ['2026-07-14', 272_000],
];
// https://kiro.dev/changelog/models/claude-opus-4-6-and-sonnet-4-6-upgraded-to-1m-context-window/
// The March 24 upgrade required a restart. Assume 200K through launch day
// unless the call itself recorded the larger window.
const CONTEXT_WINDOWS = new Map([
  ['claude-opus-4.6', [['2026-03-25', 1_000_000], ['2026-02-05', 200_000]]],
  ['claude-sonnet-4.6', [['2026-03-25', 1_000_000], ['2026-02-17', 200_000]]],
  ['gpt-5.6-luna', GPT_56],
  ['gpt-5.6-sol', GPT_56],
  ['gpt-5.6-terra', GPT_56],
  ['amazon-ergo', [['2026-12-01', 1_000_000]]],
  ['claude-haiku-5.5', [['2026-10-23', 1_000_000]]],
  ['claude-opus-4.7', [['2026-04-17', 1_000_000]]],
  ['claude-opus-4.8', [['2026-05-29', 1_000_000]]],
  ['claude-opus-5', [['2026-07-24', 1_000_000]]],
  ['claude-opus-5.5', [['2026-09-28', 1_000_000]]],
  ['claude-sonnet-5', [['2026-07-01', 1_000_000]]],
  ['claude-sonnet-5.5', [['2026-10-02', 1_000_000]]],
  ['grok-4.7', [['2026-11-10', 500_000]]],
  ['qwen3-coder-next', [['2026-02-10', 256_000]]],
  // Kiro's lifecycle table predates https://www.anthropic.com/news/claude-haiku-4-5
  ['claude-haiku-4.5', [['2025-10-15', 200_000]]],
  ['claude-opus-4.5', [['2025-11-24', 200_000]]],
  ['claude-sonnet-4.5', [['2025-09-29', 200_000]]],
  ['glm-5', [['2026-04-02', 200_000]]],
  ['minimax-m2.5', [['2026-03-18', 200_000]]],
  // Current published sizes only: don't infer earlier limits from today's docs.
  ['minimax-m2.1', [['2026-12-14', 200_000]]],
  ['deepseek-3.2', [['2026-12-14', 128_000]]],
]);

function windowAt(model, timestamp) {
  if (!(timestamp instanceof Date) || !Number.isFinite(timestamp.getTime())) return null;
  const day = timestamp.toISOString().slice(0, 10);
  return CONTEXT_WINDOWS.get(model)?.find(([since]) => since <= day)?.[1];
}

export function calibrateKiroContext(snapshot, model, previous, textInput, textHistory, timestamp) {
  const percentage = snapshot?.usagePercentage;
  if (!Number.isFinite(percentage) || percentage <= 0 || percentage > 100) return null;

  const recorded = snapshot.contextWindowTokens;
  const window = Number.isSafeInteger(recorded) && recorded > 0 ? recorded : windowAt(model, timestamp);
  if (!window) return null;
  const total = Math.round(window * (percentage / 100));
  if (!total) return null;

  // Only a drop from the last measured occupancy signals a reset. Text
  // estimates in the gap may overshoot, but were already counted as input.
  let reusable = 0;
  // The first known model is not a switch. Earlier unlabeled calls already
  // contributed their visible text, even if they had no occupancy reading.
  if ((!previous?.model || previous.model === model) && !(previous?.total > total)) {
    reusable = previous?.total == null ? textHistory : previous.total + (previous.gapInput ?? 0);
  }
  const cachedInputTokens = Math.min(reusable, Math.max(0, total - textInput));
  return { total, inputTokens: total - cachedInputTokens, cachedInputTokens };
}

function concreteModel(id) {
  if (typeof id !== 'string') return undefined;
  const model = id.trim().replace(/^qdev::/i, '');
  return model && !/^(?:[^:]+::)*auto$/i.test(model) ? model : undefined;
}

export function estimateKiroInput(snapshot, callModel, previous, textInput, textHistory, overhead, timestamp) {
  const recordedModel = concreteModel(snapshot?.modelId);
  const model = concreteModel(callModel);
  const contextModel = model ?? recordedModel;
  const switched = Boolean(contextModel && previous?.model && contextModel !== previous.model);
  const conflicting = model && recordedModel && model !== recordedModel;
  // A window alone cannot tell us which model owns the occupancy.
  const calibrated = conflicting || !contextModel ? null :
    calibrateKiroContext(snapshot, contextModel, previous, textInput, textHistory, timestamp);

  // A different model still receives the transcript. Without a matched
  // snapshot, estimate those tokens as fresh input on its first request.
  const history = textHistory + overhead;
  // A turn may only report its final snapshot. Carry just the intervening
  // fresh input, not outputs or cached history, even for an unlabeled tool
  // call. Before the first measurement, textHistory already covers it.
  const carried = !switched && !conflicting ? previous?.total : undefined;
  const measured = calibrated?.total;
  return {
    model: contextModel ?? previous?.model,
    total: measured ?? carried,
    gapInput: carried && !measured ? (previous.gapInput ?? 0) + textInput : 0,
    calibrated: Boolean(calibrated),
    inputTokens: calibrated?.inputTokens ?? (textInput + (switched ? history : 0)),
    cachedInputTokens: calibrated?.cachedInputTokens ?? (switched ? 0 : history),
  };
}
