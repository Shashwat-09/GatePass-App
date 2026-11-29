import { DataSource } from 'typeorm';

/** Postgres advisory-lock keys for the background sweeps (one sweep of each kind at a time, across instances). */
export const SWEEP_LOCK = { b2bExpiry: 7_340_001, bookingExpiry: 7_340_002 } as const;

/**
 * Runs [fn] only if no other instance holds the sweep's advisory lock (and
 * returns null otherwise). The lock lives on its own connection for the
 * length of the sweep and is always released.
 */
export async function withSweepLock<T>(ds: DataSource, key: number, fn: () => Promise<T>): Promise<T | null> {
  const qr = ds.createQueryRunner();
  await qr.connect();
  try {
    const [row] = (await qr.query('SELECT pg_try_advisory_lock($1) AS locked', [key])) as Array<{ locked: boolean }>;
    if (!row?.locked) return null;
    try {
      return await fn();
    } finally {
      await qr.query('SELECT pg_advisory_unlock($1)', [key]).catch(() => undefined);
    }
  } finally {
    await qr.release();
  }
}

/**
 * Calls [fn] for each item, at most [concurrency] at a time, and starts no
 * new item once [budgetMs] has passed (items already started finish).
 * Returns how many items were started. Errors in one item don't stop the rest.
 */
export async function boundedEach<T>(items: T[], opts: { concurrency: number; budgetMs: number }, fn: (item: T) => Promise<void>): Promise<number> {
  const deadline = Date.now() + opts.budgetMs;
  let next = 0;
  let started = 0;
  const worker = async () => {
    while (next < items.length && Date.now() < deadline) {
      const item = items[next++];
      started++;
      await fn(item).catch(() => undefined);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency, items.length)) }, worker));
  return started;
}

/** How long a payment may stay "in flight" past its hold before the order is closed anyway (a later success is returned). */
export const IN_FLIGHT_CAP_MS = 60 * 60_000;
