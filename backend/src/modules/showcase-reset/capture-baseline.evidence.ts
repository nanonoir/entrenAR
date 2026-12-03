import { readFile } from "node:fs/promises";

import type { Prisma } from "../../generated/prisma/client";
import { catalogImportManifestSchema } from "../catalog-import/manifest-validator";
import { digest as sha256, RunStore } from "../catalog-scraper/run/run-store";
import { assertCompletionMarker } from "../crm-showcase/crm-showcase.service";
import { COMPLETION_ID } from "../crm-showcase/scenario";
import { NEON_RELEASE_PURPOSE } from "../crm-showcase/target-policy";
import {
  authorizeReleaseTarget,
  parseFlags,
  runGuardedRelease,
  type AuthorizedReleaseTarget,
  type GuardedReleaseDeps,
} from "../showcase-release/release-target";
import {
  SHOWCASE_BASELINE_PURPOSE,
  runCaptureBaselineCommand,
  type CaptureBaselineEvidence,
  type CaptureBaselineResult,
} from "./capture-baseline.command";
import type { ImportedTrackedVariant } from "./showcase-baseline-capture.service";

/** Manifest keys beyond the guard's base keys: only the release reference. */
export const CAPTURE_EXTRA_KEYS = ["releaseRef"] as const;
const MAX_PRODUCTS_FILE_BYTES = 64 * 1024 * 1024;

const reject = (reason: string): never => { throw new Error(`Baseline capture rejected: ${reason}.`); };
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value === value.trim() && !value.includes("\0");

/** `releaseRef` comes from the validated manifest. */
export function readReleaseRef(target: Pick<AuthorizedReleaseTarget, "manifest">): string {
  const { releaseRef } = target.manifest;
  return isText(releaseRef) ? releaseRef : reject("release reference is required");
}

/** Reference to the verified IMPORTED run; the guard already bound it to this target and digest. */
export function importEvidenceRef(target: Pick<AuthorizedReleaseTarget, "importEvidence">): string {
  const { runId, manifestSha256 } = target.importEvidence;
  return `catalog-import:${runId}:${manifestSha256}`;
}

/**
 * Tracked variants of the IMPORTED run's `products.json`, only after its digest equals the approved import
 * manifest digest. Read-only.
 */
export async function readImportedVariants(
  runRoot: string,
  target: Pick<AuthorizedReleaseTarget, "importEvidence">,
): Promise<ImportedTrackedVariant[]> {
  let bytes: Buffer;
  try {
    bytes = await readFile(new RunStore(runRoot).path(target.importEvidence.runId, "products.json"));
  } catch {
    return reject("imported manifest cannot be read");
  }
  if (bytes.length > MAX_PRODUCTS_FILE_BYTES) return reject("imported manifest is too large");
  if (sha256(bytes) !== target.importEvidence.manifestSha256) return reject("imported manifest digest does not match the approved import");
  let parsed: ReturnType<typeof catalogImportManifestSchema.safeParse>;
  try {
    parsed = catalogImportManifestSchema.safeParse(JSON.parse(bytes.toString("utf8")));
  } catch {
    return reject("imported manifest is not valid JSON");
  }
  if (!parsed.success) return reject("imported manifest is invalid");
  const variants = parsed.data.products.flatMap((product) => product.variants
    .filter((variant) => variant.stockMode === "TRACKED")
    .map((variant) => ({ productPublicSlug: product.publicSlug ?? product.slug, sku: variant.sku })));
  if (variants.length === 0) return reject("imported manifest has no tracked variants");
  return variants;
}

/**
 * Reference to the CRM showcase completion marker, validated for this target and release
 * (`crm-showcase-neon-release` provenance: fingerprint, release reference and import run/digest).
 */
export async function readCrmEvidenceRef(
  transaction: Prisma.TransactionClient,
  target: Pick<AuthorizedReleaseTarget, "fingerprint" | "importEvidence">,
  releaseRef: string,
): Promise<string> {
  const marker = await transaction.orderHistory.findUnique({ where: { id: COMPLETION_ID } });
  if (!marker) return reject("CRM showcase completion marker is missing");
  try {
    assertCompletionMarker(marker);
  } catch {
    return reject("CRM showcase completion marker is malformed");
  }
  const metadata = marker.metadata as Record<string, unknown>;
  const release = metadata["release"];
  const imported = isRecord(release) ? release["importEvidence"] : undefined;
  if (
    !isRecord(release) || !isRecord(imported)
    || release["purpose"] !== NEON_RELEASE_PURPOSE
    || release["targetFingerprint"] !== target.fingerprint
    || release["releaseRef"] !== releaseRef
    || release["baselineDigest"] !== metadata["baselineDigest"]
    || imported["runId"] !== target.importEvidence.runId
    || imported["manifestSha256"] !== target.importEvidence.manifestSha256
  ) {
    return reject("CRM showcase completion marker does not belong to this target and release");
  }
  return `crm-showcase:${metadata["manifestDigest"] as string}`;
}

export interface CaptureBaselineCliDeps extends GuardedReleaseDeps {
  /** Replaces the shared guard in tests. */
  runGuarded?: <T>(target: AuthorizedReleaseTarget, callback: (transaction: Prisma.TransactionClient) => Promise<T>) => Promise<T>;
}

/** Builds the verified evidence (no writes). The CRM marker is read in a read-only guarded transaction. */
export async function buildCaptureEvidence(
  target: AuthorizedReleaseTarget,
  runRoot: string,
  runGuarded: NonNullable<CaptureBaselineCliDeps["runGuarded"]> = runGuardedRelease,
): Promise<CaptureBaselineEvidence> {
  const releaseRef = readReleaseRef(target);
  const importedVariants = await readImportedVariants(runRoot, target);
  const crmEvidenceRef = await runGuarded(target, async (transaction) => {
    await transaction.$executeRawUnsafe("SET TRANSACTION READ ONLY");
    return readCrmEvidenceRef(transaction, target, releaseRef);
  });
  return { crmEvidenceRef, importEvidenceRef: importEvidenceRef(target), importedVariants, releaseRef };
}

/** `--authorization <file> --confirm-db-fingerprint <fp> --run-root <dir> [--ca-file <file>]`. */
export async function runCaptureBaseline(
  args: readonly string[],
  env: Record<string, string | undefined> = process.env,
  deps: CaptureBaselineCliDeps = {},
): Promise<CaptureBaselineResult & { fingerprint: string }> {
  const flags = parseFlags(args, ["--authorization", "--confirm-db-fingerprint", "--run-root"], ["--ca-file"]);
  const caFile = flags.get("--ca-file");
  const runRoot = flags.get("--run-root")!;
  const target = await authorizeReleaseTarget({
    purpose: SHOWCASE_BASELINE_PURPOSE,
    authorizationPath: flags.get("--authorization")!,
    runRoot,
    confirmedFingerprint: flags.get("--confirm-db-fingerprint")!,
    extraKeys: CAPTURE_EXTRA_KEYS,
    ...(caFile === undefined ? {} : { caFile }),
    env,
  });
  const runGuarded = deps.runGuarded ?? runGuardedRelease;
  const evidence = await buildCaptureEvidence(target, runRoot, runGuarded);
  // Re-read the marker inside the capture transaction so evidence cannot drift between the two guarded sessions.
  const result = await runCaptureBaselineCommand(target, evidence, {
    runGuarded: (guardedTarget, callback) => runGuarded(guardedTarget, async (transaction) => {
      if (await readCrmEvidenceRef(transaction, guardedTarget, evidence.releaseRef) !== evidence.crmEvidenceRef) {
        return reject("CRM showcase evidence changed during capture");
      }
      return callback(transaction);
    }),
  });
  return { ...result, fingerprint: target.fingerprint };
}
