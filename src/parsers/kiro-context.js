// Model ids and prompt-window sizes reported by Kiro CLI 3.5.0's
// `chat --list-models --format json`. A window recorded with the snapshot
// wins. Dynamic routes such as `auto` and unrecognized models fall back to text.
const CONTEXT_WINDOWS = new Map([
  ['amazon-ergo', 1_000_000],
  ['claude-haiku-5.5', 1_000_000],
  ['claude-opus-4.6', 1_000_000],
  ['claude-opus-4.7', 1_000_000],
  ['claude-opus-4.8', 1_000_000],
  ['claude-opus-5', 1_000_000],
  ['claude-opus-5.5', 1_000_000],
  ['claude-sonnet-4.6', 1_000_000],
  ['claude-sonnet-5', 1_000_000],
  ['claude-sonnet-5.5', 1_000_000],
  ['gpt-5.6-luna', 986_000],
  ['gpt-5.6-sol', 986_000],
  ['gpt-5.6-terra', 986_000],
  ['grok-4.7', 500_000],
  ['qwen3-coder-next', 256_000],
  ['claude-haiku-4.5', 200_000],
  ['claude-opus-4.5', 200_000],
  ['claude-sonnet-4.5', 200_000],
  ['glm-5', 200_000],
  ['minimax-m2.1', 196_000],
  ['minimax-m2.5', 196_000],
  ['deepseek-3.2', 164_000],
]);

export function calibrateKiroContext(snapshot, model, previous, textInput, textHistory) {
  const percentage = snapshot?.usagePercentage;
  if (!Number.isFinite(percentage) || percentage <= 0 || percentage > 100) return null;

  const recorded = snapshot.contextWindowTokens;
  const window = Number.isSafeInteger(recorded) && recorded > 0 ? recorded : CONTEXT_WINDOWS.get(model);
  if (!window) return null;
  const total = Math.round(window * (percentage / 100));
  if (!total) return null;

  // Occupancy gives one context total. Approximate how much could be reused
  // using the previous same-model snapshot or the visible conversation.
  let reusable = 0;
  if ((!previous || previous.model === model) && !(previous?.total > total)) {
    reusable = previous?.total ?? textHistory;
  }
  const cachedInputTokens = Math.min(reusable, Math.max(0, total - textInput));
  return { total, inputTokens: total - cachedInputTokens, cachedInputTokens };
}

function concreteModel(id) {
  if (typeof id !== 'string') return undefined;
  const model = id.trim().replace(/^qdev::/i, '');
  return model && !/^auto$/i.test(model) ? model : undefined;
}

export function estimateKiroInput(snapshot, callModel, previous, textInput, textHistory, overhead) {
  const recordedModel = concreteModel(snapshot?.modelId);
  const model = concreteModel(callModel);
  const contextModel = model ?? recordedModel;
  const switched = Boolean(contextModel && previous?.model && contextModel !== previous.model);
  const conflicting = model && recordedModel && model !== recordedModel;
  const calibrated = conflicting ? null : calibrateKiroContext(snapshot, contextModel,
    contextModel ? previous : null, textInput, contextModel ? textHistory : 0);

  // A different model still receives the transcript. Without a matched
  // snapshot, estimate those tokens as fresh input on its first request.
  const history = textHistory + overhead;
  return {
    model: contextModel ?? previous?.model,
    total: contextModel ? calibrated?.total : undefined,
    inputTokens: calibrated?.inputTokens ?? (textInput + (switched ? history : 0)),
    cachedInputTokens: calibrated?.cachedInputTokens ?? (switched ? 0 : history),
  };
}
