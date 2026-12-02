import type { ShowcaseFixtureFamilyName } from "./fixtures/showcase-fixture-manifest";

const SHOWCASE_RESET_FAILURE_CATEGORY = {
  ALREADY_COMPLETED: "already_completed",
  BASELINE_MISMATCH: "baseline_mismatch",
  BASELINE_UNAVAILABLE: "baseline_unavailable",
  LOCK_TIMEOUT: "lock_timeout",
  MUTEX_HELD: "mutex_held",
  RESTORATION_FAILED: "restoration_failed",
  UNEXPECTED: "unexpected",
} as const;

const SHOWCASE_RESET_OUTCOME = {
  FAILED: "failed",
  SKIPPED: "skipped",
  SUCCEEDED: "succeeded",
} as const;

const SHOWCASE_RESET_LOCK_STATE = {
  ACQUIRED: "acquired",
  HELD: "held",
  TIMED_OUT: "timed_out",
  UNAVAILABLE: "unavailable",
} as const;

type ShowcaseResetFailureCategory = (typeof SHOWCASE_RESET_FAILURE_CATEGORY)[keyof typeof SHOWCASE_RESET_FAILURE_CATEGORY];
type ShowcaseResetOutcome = (typeof SHOWCASE_RESET_OUTCOME)[keyof typeof SHOWCASE_RESET_OUTCOME];
type ShowcaseResetLockState = (typeof SHOWCASE_RESET_LOCK_STATE)[keyof typeof SHOWCASE_RESET_LOCK_STATE];

interface ShowcaseResetFamilyCounts {
  created: number;
  deferred?: number;
  preserved: number;
  updated: number;
}

interface ShowcaseResetFamilyReport extends ShowcaseResetFamilyCounts {
  name: ShowcaseFixtureFamilyName;
}

interface ShowcaseResetReportOutput {
  durationMs: number;
  failureCategory?: ShowcaseResetFailureCategory;
  families: readonly ShowcaseResetFamilyReport[];
  lockState: ShowcaseResetLockState;
  operationalDate?: string;
  outcome: ShowcaseResetOutcome;
  /** Selected reset profile (`hosted-baseline` or `legacy-fixtures`), when known. */
  profile?: string;
  runId: string;
  /** Sealed baseline identity, present once a hosted seal has been validated. Digest and version only. */
  seal?: { digest: string; version: number };
}

class ShowcaseResetReport {
  private readonly families = new Map<ShowcaseFixtureFamilyName, ShowcaseResetFamilyCounts>();
  private profile?: string;
  private seal?: { digest: string; version: number };
  private readonly startedAt = Date.now();

  constructor(private readonly runId: string, private readonly operationalDate?: string) {}

  recordProfile(profile: string): void {
    this.profile = profile;
  }

  recordSeal(seal: { digest: string; version: number }): void {
    this.seal = { digest: seal.digest, version: seal.version };
  }

  recordFailure(_error: unknown): void {
    // Deliberately discard raw error details: they may contain PII or credentials.
  }

  recordFamily(family: ShowcaseFixtureFamilyName, counts: ShowcaseResetFamilyCounts): void {
    const { created, deferred, preserved, updated } = counts;
    this.families.set(family, { created, ...(deferred === undefined ? {} : { deferred }), preserved, updated });
  }

  complete(outcome: ShowcaseResetOutcome, failureCategory?: ShowcaseResetFailureCategory): ShowcaseResetReportOutput {
    const families = [...this.families.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([name, counts]) => ({ name, ...counts }));

    return {
      durationMs: Math.max(0, Date.now() - this.startedAt),
      ...(failureCategory === undefined ? {} : { failureCategory }),
      families,
      lockState: this.lockStateFor(outcome, failureCategory),
      ...(this.operationalDate === undefined ? {} : { operationalDate: this.operationalDate }),
      outcome,
      ...(this.profile === undefined ? {} : { profile: this.profile }),
      runId: this.runId,
      ...(this.seal === undefined ? {} : { seal: this.seal }),
    };
  }

  private lockStateFor(outcome: ShowcaseResetOutcome, failureCategory?: ShowcaseResetFailureCategory): ShowcaseResetLockState {
    if (failureCategory === SHOWCASE_RESET_FAILURE_CATEGORY.MUTEX_HELD) return SHOWCASE_RESET_LOCK_STATE.HELD;
    if (failureCategory === SHOWCASE_RESET_FAILURE_CATEGORY.LOCK_TIMEOUT) return SHOWCASE_RESET_LOCK_STATE.TIMED_OUT;
    return outcome === SHOWCASE_RESET_OUTCOME.SUCCEEDED || failureCategory === SHOWCASE_RESET_FAILURE_CATEGORY.ALREADY_COMPLETED
      ? SHOWCASE_RESET_LOCK_STATE.ACQUIRED : SHOWCASE_RESET_LOCK_STATE.UNAVAILABLE;
  }
}

export {
  SHOWCASE_RESET_FAILURE_CATEGORY,
  SHOWCASE_RESET_LOCK_STATE,
  SHOWCASE_RESET_OUTCOME,
  ShowcaseResetReport,
};
export type {
  ShowcaseResetFailureCategory,
  ShowcaseResetFamilyCounts,
  ShowcaseResetFamilyReport,
  ShowcaseResetLockState,
  ShowcaseResetOutcome,
  ShowcaseResetReportOutput,
};
