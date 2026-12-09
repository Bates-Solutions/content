/**
 * Runs `work` with an AbortSignal that fires after `ms`, and rejects once the
 * time is up even if `work` ignores the signal (an injected fetch, say). The
 * abandoned promise is still handled by the race, so it can't surface as an
 * unhandled rejection.
 */
export async function within<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const limit = Math.max(1, Math.ceil(ms));
  const signal = AbortSignal.timeout(limit);
  let onAbort = (): void => undefined;
  const timedOut = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(new Error(`no response within ${String(limit)} ms`));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([work(signal), timedOut]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** `value` when it is a positive finite number, otherwise `fallback`. */
export function positiveOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}
