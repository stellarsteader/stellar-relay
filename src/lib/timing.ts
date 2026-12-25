import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";

// Measurement only: how long one API request took, and how much of that was
// spent waiting on the data service. Reported in the Server-Timing header.
type Timing = { start: number; db: number; calls: number; cold: boolean };
const store = new AsyncLocalStorage<Timing>();
let warm = false;

export function withTiming<T>(run: () => Promise<T>) {
  const timing = { start: performance.now(), db: 0, calls: 0, cold: !warm };
  warm = true;
  return store.run(timing, run);
}

/** fetch for the data-service client; adds each call's wall time to the current request. */
export const timedFetch: typeof fetch = (input, init) => {
  const timing = store.getStore();
  if (!timing) return fetch(input, init);
  const began = performance.now();
  return fetch(input, init).finally(() => {
    timing.db += performance.now() - began;
    timing.calls += 1;
  });
};

/** Server-Timing value for the current request, or null outside one. */
export function serverTiming() {
  const timing = store.getStore();
  if (!timing) return null;
  const total = performance.now() - timing.start;
  return `total;dur=${total.toFixed(1)}, db;dur=${timing.db.toFixed(1)};desc="${timing.calls} calls"${timing.cold ? ', cold;desc="new instance"' : ""}`;
}
