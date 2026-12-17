// In-memory cache for the admin dashboard's server data.
//
// Building the dashboard (all flights, deposits, fuel, metrics, CSVs…) takes
// ~11 s in production and the page was rebuilt on every visit, including each
// time the admin came back from /register or /admin/validacion. Railway runs a
// single instance, so a process-level cache is enough.
//
// Correctness rule: any write to the database (see the Prisma middleware in
// lib/prisma.ts) bumps `dataVersion`, which makes every cached entry invalid;
// the next visit always gets fresh data. Right after a write the default view
// is rebuilt in the background so that coming back to the dashboard is fast.

type Entry<T> = { version: number; builtAt: number; value: T };

const g = globalThis as unknown as {
  __dashCache?: {
    version: number;
    entries: Map<string, Entry<unknown>>;
    inflight: Map<string, { version: number; promise: Promise<unknown> }>;
    listeners: Set<() => void>;
    timer: ReturnType<typeof setTimeout> | null;
  };
};

const state = (g.__dashCache ??= {
  version: 0,
  entries: new Map(),
  inflight: new Map(),
  listeners: new Set(),
  timer: null,
});

// Without writes, data still changes with time (this month, last 30 days…) and
// with external CSVs: serve a cached entry for this long, then refresh it in
// the background (stale-while-revalidate).
const FRESH_MS = 5 * 60 * 1000;
// After this long an entry is not served at all.
const MAX_AGE_MS = 60 * 60 * 1000;
// Wait for a burst of writes (an approval does several) before prewarming.
const PREWARM_DEBOUNCE_MS = 3000;

/** Called on every DB write: invalidates the cache and schedules a prewarm. */
export function invalidateDashboardCache() {
  state.version++;
  if (state.timer) clearTimeout(state.timer);
  state.timer = setTimeout(() => {
    state.timer = null;
    // Bump again: a build that ran while a write transaction was still open
    // could have cached pre-commit data. This drops it before prewarming.
    state.version++;
    for (const fn of Array.from(state.listeners)) {
      try { fn(); } catch (e) { console.error('dashboard prewarm error:', e); }
    }
  }, PREWARM_DEBOUNCE_MS);
  // Do not keep one-off scripts (npx tsx scripts/...) alive just for this
  (state.timer as any)?.unref?.();
}

/** Registers a function that rebuilds the default view after a write. */
export function onDashboardInvalidated(fn: () => void) {
  state.listeners.add(fn);
}

function build<T>(key: string, builder: () => Promise<T>): Promise<T> {
  const running = state.inflight.get(key);
  if (running && running.version === state.version) return running.promise as Promise<T>;

  const version = state.version;
  const promise = builder()
    .then((value) => {
      // Store only if no write happened while building
      if (version === state.version) state.entries.set(key, { version, builtAt: Date.now(), value });
      return value;
    })
    .finally(() => {
      const cur = state.inflight.get(key);
      if (cur && cur.promise === promise) state.inflight.delete(key);
    });
  state.inflight.set(key, { version, promise });
  return promise;
}

/** Returns cached dashboard data for `key`, building it if needed. */
export async function getDashboardData<T>(key: string, builder: () => Promise<T>): Promise<T> {
  const entry = state.entries.get(key) as Entry<T> | undefined;
  if (entry && entry.version === state.version) {
    const age = Date.now() - entry.builtAt;
    if (age < FRESH_MS) return entry.value;
    if (age < MAX_AGE_MS) {
      build(key, builder).catch((e) => console.error('dashboard refresh error:', e));
      return entry.value;
    }
  }
  return build(key, builder);
}

/** Starts a build in the background (used for prewarming). */
export function prewarmDashboardData<T>(key: string, builder: () => Promise<T>) {
  build(key, builder).catch((e) => console.error('dashboard prewarm error:', e));
}
