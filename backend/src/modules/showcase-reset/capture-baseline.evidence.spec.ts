import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { digest } from "../catalog-scraper/run/run-store";
import { assembleScenario, COMPLETION_ID, SHOWCASE_COUNTS, SHOWCASE_VERSION } from "../crm-showcase/scenario";
import { NEON_RELEASE_PURPOSE } from "../crm-showcase/target-policy";
import {
  buildCaptureEvidence,
  importEvidenceRef,
  readCrmEvidenceRef,
  readImportedVariants,
  readReleaseRef,
} from "./capture-baseline.evidence";

const FINGERPRINT = "a".repeat(64);
const RUN_ID = "run-1";
const REFERENCE = new Date("2026-01-15T12:00:00.000Z");
const MANIFEST_DIGEST = "c".repeat(64);
const BASELINE_DIGEST = "d".repeat(64);

function makeProducts() {
  return {
    products: [
      {
        slug: "whey", publicSlug: "whey-public", name: "Whey", price: 10, categorySlugs: ["prot"], weightGrams: 100,
        images: [{ storageKey: "products/whey/1.webp", position: 1 }],
        variants: [{ sku: "W-1", stockMode: "TRACKED", quantity: 3 }],
      },
      {
        slug: "band", name: "Band", price: 5, categorySlugs: ["acc"], weightGrams: 50,
        images: [{ storageKey: "products/band/1.webp", position: 1 }],
        variants: [{ sku: "B-1", stockMode: "INFINITE" }],
      },
      {
        slug: "bar", name: "Bar", price: 5, categorySlugs: ["prot"], weightGrams: 50,
        images: [{ storageKey: "products/bar/1.webp", position: 1 }],
        variants: [{ sku: "BAR-1", stockMode: "TRACKED", quantity: 0 }],
      },
    ],
  };
}

function makeTarget(manifestSha256: string, releaseRef: unknown = "release-1") {
  return {
    fingerprint: FINGERPRINT,
    manifest: { releaseRef },
    importEvidence: { runId: RUN_ID, targetFingerprint: FINGERPRINT, manifestSha256, counts: { products: 3, variants: 3 } },
  };
}

function makeMarker(overrides: { release?: Record<string, unknown>; metadata?: Record<string, unknown> } = {}) {
  const seed = "seed-1";
  return {
    id: COMPLETION_ID,
    orderId: assembleScenario({ seed, referenceDate: REFERENCE }).id("order", 0),
    type: "NOTE_ADDED",
    title: "CRM showcase simulation complete",
    createdAt: REFERENCE,
    metadata: {
      complete: true, version: SHOWCASE_VERSION, seed, referenceInstant: REFERENCE.toISOString(),
      baselineDigest: BASELINE_DIGEST, manifestDigest: MANIFEST_DIGEST, counts: SHOWCASE_COUNTS, initialBalances: { x: 1 },
      release: {
        purpose: NEON_RELEASE_PURPOSE, targetFingerprint: FINGERPRINT, releaseRef: "release-1", baselineDigest: BASELINE_DIGEST,
        backupSha256: "e".repeat(64),
        importEvidence: { runId: RUN_ID, manifestSha256: "", targetFingerprint: FINGERPRINT },
        ...overrides.release,
      },
      ...overrides.metadata,
    },
  };
}

function txWith(marker: unknown) {
  return {
    $executeRawUnsafe: jest.fn().mockResolvedValue(0),
    orderHistory: { findUnique: jest.fn().mockResolvedValue(marker) },
  } as never;
}

describe("capture-baseline evidence", () => {
  let root: string;
  let productsSha: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "capture-evidence-"));
    await mkdir(join(root, RUN_ID));
    const bytes = JSON.stringify(makeProducts());
    productsSha = digest(bytes);
    await writeFile(join(root, RUN_ID, "products.json"), bytes);
  });
  afterEach(() => rm(root, { force: true, recursive: true }));

  it("derives tracked variants with public slugs from a digest-verified products.json", async () => {
    await expect(readImportedVariants(root, makeTarget(productsSha))).resolves.toEqual([
      { productPublicSlug: "whey-public", sku: "W-1" },
      { productPublicSlug: "bar", sku: "BAR-1" },
    ]);
  });

  it("rejects a products.json whose digest differs from the approved import digest", async () => {
    await expect(readImportedVariants(root, makeTarget("f".repeat(64)))).rejects.toThrow(/digest does not match/);
  });

  it("rejects a missing products.json", async () => {
    await expect(readImportedVariants(join(root, "missing"), makeTarget(productsSha))).rejects.toThrow(/cannot be read/);
  });

  it("rejects when the verified manifest has no tracked variants", async () => {
    const bytes = JSON.stringify({ products: [makeProducts().products[1]] });
    await writeFile(join(root, RUN_ID, "products.json"), bytes);
    await expect(readImportedVariants(root, makeTarget(digest(bytes)))).rejects.toThrow(/no tracked variants/);
  });

  it("takes release and import references from the verified target", () => {
    expect(readReleaseRef(makeTarget(productsSha))).toBe("release-1");
    expect(() => readReleaseRef(makeTarget(productsSha, " "))).toThrow(/release reference is required/);
    expect(importEvidenceRef(makeTarget(productsSha))).toBe(`catalog-import:${RUN_ID}:${productsSha}`);
  });

  it("derives the CRM evidence reference from a marker bound to this target and release", async () => {
    const target = makeTarget(productsSha);
    const marker = makeMarker({ release: { importEvidence: { runId: RUN_ID, manifestSha256: productsSha, targetFingerprint: FINGERPRINT } } });
    await expect(readCrmEvidenceRef(txWith(marker), target, "release-1")).resolves.toBe(`crm-showcase:${MANIFEST_DIGEST}`);
  });

  it.each([
    ["missing marker", null, /marker is missing/],
    ["malformed marker", { ...makeMarker(), title: "other" }, /malformed/],
  ])("rejects a %s", async (_name, marker, pattern) => {
    await expect(readCrmEvidenceRef(txWith(marker), makeTarget(productsSha), "release-1")).rejects.toThrow(pattern);
  });

  it.each([
    ["another target", { targetFingerprint: "b".repeat(64) }],
    ["another release", { releaseRef: "release-2" }],
    ["another purpose", { purpose: "crm-showcase-demo" }],
    ["another import run", { importEvidence: { runId: "run-2", manifestSha256: "x" } }],
  ])("rejects a marker from %s", async (_name, release) => {
    const marker = makeMarker({ release: { importEvidence: { runId: RUN_ID, manifestSha256: productsSha }, ...release } });
    await expect(readCrmEvidenceRef(txWith(marker), makeTarget(productsSha), "release-1")).rejects.toThrow(/does not belong/);
  });

  it("assembles complete evidence in a read-only guarded transaction", async () => {
    const marker = makeMarker({ release: { importEvidence: { runId: RUN_ID, manifestSha256: productsSha, targetFingerprint: FINGERPRINT } } });
    const tx = txWith(marker);
    const runGuarded = jest.fn(async (_target: unknown, callback: (transaction: never) => Promise<unknown>) => callback(tx)) as never;
    const evidence = await buildCaptureEvidence(makeTarget(productsSha) as never, root, runGuarded);
    expect(evidence).toEqual({
      crmEvidenceRef: `crm-showcase:${MANIFEST_DIGEST}`,
      importEvidenceRef: `catalog-import:${RUN_ID}:${productsSha}`,
      importedVariants: [{ productPublicSlug: "whey-public", sku: "W-1" }, { productPublicSlug: "bar", sku: "BAR-1" }],
      releaseRef: "release-1",
    });
    expect((tx as unknown as { $executeRawUnsafe: jest.Mock }).$executeRawUnsafe).toHaveBeenCalledWith("SET TRANSACTION READ ONLY");
  });

  it("does not touch the database when imported evidence is rejected", async () => {
    const runGuarded = jest.fn() as never;
    await expect(buildCaptureEvidence(makeTarget("f".repeat(64)) as never, root, runGuarded)).rejects.toThrow(/digest does not match/);
    expect(runGuarded).not.toHaveBeenCalled();
  });
});
