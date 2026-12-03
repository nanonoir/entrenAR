const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

export const RECONCILE_LEASE_SECONDS = 30;
export const FINANCIAL_RECONCILE_INTERVAL_MS = 24 * HOUR;
export const PAYMENT_SUBMISSION_STALLED_MS = MINUTE;
/** Durable wakes of a provider-pending attempt keep the short cadence only this long, then wait at least the floor. */
export const PROVIDER_PENDING_FAST_WINDOW_MS = 10 * MINUTE;
export const PROVIDER_PENDING_MIN_DELAY_MS = 15 * MINUTE;
/** How long past the retry window a failing provider re-read keeps being retried before an admin takes over. */
export const EXPIRY_POSTPONED_GIVE_UP_MS = 24 * HOUR;
/** Spacing of the daily cron re-read; under 24 h because the cron may fire up to an hour early. */
export const UNRESOLVED_CRON_REREAD_MS = 20 * HOUR;

/** Age thresholds (from the attempt submission, challenge creation, review start) used by cadence and attention. */
export const PAYMENT_THRESHOLDS = {
  challengeLifetimeMs: 40 * MINUTE,
  reviewAlertMs: 24 * HOUR,
  reviewAttentionMs: HOUR,
  unknownAlertMs: MINUTE,
  unknownAttentionMs: 30 * MINUTE,
} as const;

export interface PendingCadenceInput {
  /** Milliseconds since the attempt was submitted. */
  attemptAgeMs: number;
  /** Milliseconds since the provider reported the order as under review, when it is. */
  reviewAgeMs?: number | undefined;
}

/**
 * Delay until the next authoritative read of an unsettled attempt: 30 s for the first 5 minutes, 2 minutes until
 * the 40-minute challenge window ends, then 5 minutes. Reviews older than 24 hours poll every 15 minutes.
 */
export function pendingReconcileDelayMs({ attemptAgeMs, reviewAgeMs }: PendingCadenceInput): number {
  if (reviewAgeMs !== undefined && reviewAgeMs >= PAYMENT_THRESHOLDS.reviewAlertMs) return 15 * MINUTE;
  if (attemptAgeMs < 5 * MINUTE) return 30 * SECOND;
  if (attemptAgeMs < PAYMENT_THRESHOLDS.challengeLifetimeMs) return 2 * MINUTE;
  return 5 * MINUTE;
}

/**
 * Backoff of the durable (on-demand) wake-up after a read that could not resolve an attempt. Every wake queries the
 * database, so each delay stays well above a serverless database's 5-minute idle suspension. Derived from the
 * attempt age, which is already persisted, so no attempt counter is needed.
 */
export function unresolvedRetryDelayMs(attemptAgeMs: number): number {
  if (attemptAgeMs < PAYMENT_THRESHOLDS.unknownAttentionMs) return 15 * MINUTE;
  if (attemptAgeMs < 2 * HOUR) return HOUR;
  return 6 * HOUR;
}

/** True once the retry deadline is reached: `retryUntil <= now`, with the database clock as `now`. */
export function isRetryWindowExpired(retryUntil: Date | null, databaseNow: Date): boolean {
  return retryUntil !== null && retryUntil.getTime() <= databaseNow.getTime();
}

/** Bounded-concurrency map: at most `limit` calls in flight (provider HTTP concurrency cap). */
export async function mapWithLimit<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  const run = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}
