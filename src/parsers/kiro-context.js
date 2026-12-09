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
