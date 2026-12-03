import type { Prisma } from "../../generated/prisma/client";
import {
  runGuardedRelease,
  type AuthorizedReleaseTarget,
} from "../showcase-release/release-target";
import {
  ShowcaseBaselineCaptureService,
  type CaptureShowcaseBaselineResult,
  type ImportedTrackedVariant,
} from "./showcase-baseline-capture.service";
import { ShowcaseBaselineError } from "./showcase-stock-baseline";

export const SHOWCASE_BASELINE_PURPOSE = "showcase-capture-baseline";

/** Release/import/CRM references come from already-verified evidence; the guard supplies the fingerprint. */
export interface CaptureBaselineEvidence {
  crmEvidenceRef: string;
  importEvidenceRef: string;
  importedVariants: readonly ImportedTrackedVariant[];
  releaseRef: string;
}

export interface CaptureBaselineDeps {
  /** Defaults to the shared release guard (`runGuardedRelease`): one gated, session-verified transaction. */
  runGuarded?: <T>(target: AuthorizedReleaseTarget, callback: (transaction: Prisma.TransactionClient) => Promise<T>) => Promise<T>;
  service?: ShowcaseBaselineCaptureService;
}

export interface CaptureBaselineReport {
  digest?: string;
  failureCategory?: "baseline_mismatch" | "baseline_unavailable" | "unexpected";
  rowCount?: number;
  status: CaptureShowcaseBaselineResult["status"] | "failed";
  version?: number;
}

export interface CaptureBaselineResult {
  exitCode: 0 | 1;
  report: CaptureBaselineReport;
}

/**
 * `showcase:capture-baseline` logic. The verified target is injected (obtained from `authorizeReleaseTarget`);
 * this module never reads connection variables. Reports contain status, counts and the digest only.
 */
export async function runCaptureBaselineCommand(
  target: AuthorizedReleaseTarget,
  evidence: CaptureBaselineEvidence,
  deps: CaptureBaselineDeps = {},
): Promise<CaptureBaselineResult> {
  const service = deps.service ?? new ShowcaseBaselineCaptureService();
  const runGuarded = deps.runGuarded ?? runGuardedRelease;
  try {
    const result = await runGuarded(target, (transaction) => service.captureInTransaction(transaction, {
      crmEvidenceRef: evidence.crmEvidenceRef,
      importEvidenceRef: evidence.importEvidenceRef,
      importedVariants: evidence.importedVariants,
      releaseRef: evidence.releaseRef,
      targetFingerprint: target.fingerprint,
    }));
    return { exitCode: 0, report: { digest: result.digest, rowCount: result.rowCount, status: result.status, version: result.version } };
  } catch (error) {
    // Static categories only: raw exceptions can carry connection details or contact data.
    const failureCategory = error instanceof ShowcaseBaselineError ? error.category : "unexpected";
    return { exitCode: 1, report: { failureCategory, status: "failed" } };
  }
}
