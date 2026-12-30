// [Reason] Shared across route bundles so the same report is only ever built once at a time
const globalForInFlight = globalThis as unknown as {
  inFlightRequests?: Map<string, Promise<unknown>>;
};
const inFlight = (globalForInFlight.inFlightRequests ??= new Map());

/** Runs `work` once per key; callers arriving while it runs get the same promise. */
export function shareInFlight<T>(key: string, work: () => Promise<T>): Promise<T> {
  const running = inFlight.get(key);
  if (running) return running as Promise<T>;

  // [Reason] Always clear the key, including on failure, so the next request can retry
  const promise = work().finally(() => inFlight.delete(key));
  inFlight.set(key, promise);
  return promise;
}
