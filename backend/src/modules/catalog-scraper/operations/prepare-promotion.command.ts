import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { digest, RUN_STATUS, RunStore, type RunRecord } from "../run/run-store";
import { localAssetPath } from "../storage/local-assets";
import { parseOperationalArgs } from "./run-binding";

const FROZEN_FILES = ["source.json", "taxonomy.json", "categories.json", "products.json", "inventory.json", "report.md"] as const;
const SOURCE_STATUSES = new Set<string>([RUN_STATUS.ASSETS_UPLOADED, RUN_STATUS.CATEGORIES_SYNCED, RUN_STATUS.READY, RUN_STATUS.IMPORTED]);

export interface PreparePromotionInput {
  sourceRunId: string;
  runRoot: string;
  environment: string;
  /** R2 destination fingerprint confirmed for the source run; the new run is bound to the same bucket. */
  destinationFingerprint: string;
  /** Approved manifest digest of the source run; stale approvals are rejected. */
  manifestSha256: string;
  expectedCount: number;
}

export interface PreparePromotionResult { runId: string; sourceRunId: string; status: RunRecord["status"]; manifestSha256: string; expectedCount: number }

export async function preparePromotion(input: PreparePromotionInput): Promise<PreparePromotionResult> {
  // Read-only verification of the source: digests, assets, manifest/inventory agreement and the confirmed approval.
  const source = await parseOperationalArgs(["--run-id", input.sourceRunId, "--environment", input.environment, "--destination-fingerprint", input.destinationFingerprint, "--manifest-sha256", input.manifestSha256, "--expected-count", String(input.expectedCount), "--run-root", input.runRoot]);
  const run = source.run;
  const sourceDigests = run.fileDigests!;
  if (!SOURCE_STATUSES.has(run.status)) throw new Error("Source run is not in a post-upload state.");
  if (run.stages["r2Reset"] !== "ok" || run.stages["r2Upload"] !== "ok" || run.stages["exactSet"] !== "ok") throw new Error("Source run lacks verified R2 evidence.");
  if (run.r2DestinationFingerprint !== input.destinationFingerprint) throw new Error("Source run is not bound to the confirmed R2 destination.");
  if (run.manifestSha256 !== input.manifestSha256 || sourceDigests["products.json"] !== input.manifestSha256) throw new Error("Approval is stale for the source manifest.");
  for (const file of FROZEN_FILES) if (!sourceDigests[file]) throw new Error(`Source digest is missing: ${file}.`);
  const verified = run.results["storageReconciliation"] as { verified?: boolean; inventorySha256?: string } | undefined;
  if (verified && (verified.verified !== true || verified.inventorySha256 !== sourceDigests["inventory.json"])) throw new Error("Source storage verification does not match the frozen inventory.");

  const files: Record<(typeof FROZEN_FILES)[number], Buffer> = {} as Record<(typeof FROZEN_FILES)[number], Buffer>;
  for (const file of FROZEN_FILES) {
    const bytes = await readFile(join(source.runDirectory, file));
    if (digest(bytes) !== sourceDigests[file]) throw new Error(`Frozen ${file} digest changed.`);
    files[file] = bytes;
  }
  const inventory = JSON.parse(files["inventory.json"].toString("utf8")) as Array<{ key: string; size: number; sha256: string }>;
  const assets: Array<{ key: string; bytes: Buffer }> = [];
  for (const item of inventory) {
    const bytes = await readFile(localAssetPath(source.assetsRoot, item.key));
    if (bytes.byteLength !== item.size || digest(bytes) !== item.sha256) throw new Error(`Prepared local asset integrity mismatch: ${item.key}`);
    assets.push({ key: item.key, bytes });
  }

  // Materialize a brand-new run. Nothing from the source run.json (target claim, approvals, import receipt) is carried over.
  const store = new RunStore(source.runRoot);
  const created = await store.allocate();
  try {
    await store.transition(created.runId, RUN_STATUS.EXTRACTING);
    for (const asset of assets) {
      const target = store.path(created.runId, `assets/${asset.key}`);
      await mkdir(dirname(target), { recursive: true });
      await store.writeImmutable(created.runId, `assets/${asset.key}`, asset.bytes);
    }
    const { verifiedR2Objects: _omitted, ...counts } = run.counts;
    void _omitted;
    const frozen = await store.freezePreparation(created.runId, files, run.expectedObjects, counts, undefined, {
      r2DestinationFingerprint: input.destinationFingerprint,
      results: { promotion: { sourceRunId: run.runId, sourceFileDigests: sourceDigests, sourceManifestSha256: input.manifestSha256, sourceR2DestinationFingerprint: input.destinationFingerprint, preparedAt: new Date().toISOString() } },
    });
    for (const file of FROZEN_FILES) if (frozen.fileDigests?.[file] !== sourceDigests[file]) throw new Error(`Copied ${file} digest differs from the source.`);
    return { runId: frozen.runId, sourceRunId: run.runId, status: frozen.status, manifestSha256: frozen.manifestSha256!, expectedCount: input.expectedCount };
  } catch (error) {
    try { await store.transition(created.runId, RUN_STATUS.FAILED, { blockers: ["PROMOTION_PREPARATION_FAILED"] }); } catch { /* run may already be failed */ }
    throw error;
  }
}

export function parsePreparePromotionArgs(argv: readonly string[]): PreparePromotionInput {
  const values: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (!token.startsWith("--")) throw new Error("Only named flags are accepted.");
    const key = token.slice(2);
    if (values[key] !== undefined) throw new Error(`Duplicate --${key}.`);
    const value = argv[++index];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for --${key}.`);
    values[key] = value;
  }
  const allowed = new Set(["source-run-id", "run-root", "environment", "destination-fingerprint", "manifest-sha256", "expected-count"]);
  for (const key of Object.keys(values)) if (!allowed.has(key)) throw new Error(`Unknown --${key}.`);
  for (const key of allowed) if (!values[key]) throw new Error(`Missing --${key}.`);
  const expectedCount = Number(values["expected-count"]);
  if (!Number.isInteger(expectedCount) || expectedCount < 0) throw new Error("Expected count must be a non-negative integer.");
  return { sourceRunId: values["source-run-id"]!, runRoot: values["run-root"]!, environment: values["environment"]!, destinationFingerprint: values["destination-fingerprint"]!, manifestSha256: values["manifest-sha256"]!, expectedCount };
}
