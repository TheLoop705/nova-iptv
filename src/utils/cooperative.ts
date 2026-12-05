/** Let input handlers and React commits run between batches of background work. */
export function yieldToUI(signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  return new Promise((resolve) => setTimeout(resolve, 0)).then(() => throwIfAborted(signal));
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const error = new Error('Operation cancelled');
  error.name = 'AbortError';
  throw error;
}

// React Native (Android/Fire TV, iOS) runs a zero-delay setTimeout on the next display frame, so a
// yield costs up to ~16.7 ms there. A longer budget keeps most of each frame for work; input and
// React still get a turn every frame. Browsers resume immediately and keep the shorter budget.
const NATIVE = typeof navigator !== 'undefined' && navigator.product === 'ReactNative';
const DEFAULT_BUDGET_MS = NATIVE ? 12 : 8;

/** Call at bounded intervals in a loop; await only when the time budget expires. */
export function createCheckpoint(signal?: AbortSignal, budgetMs = DEFAULT_BUDGET_MS): () => Promise<void> | undefined {
  const now = () => typeof performance !== 'undefined' ? performance.now() : Date.now();
  let deadline = now() + budgetMs;
  return () => {
    throwIfAborted(signal);
    if (now() < deadline) return;
    return yieldToUI(signal).then(() => { deadline = now() + budgetMs; });
  };
}
