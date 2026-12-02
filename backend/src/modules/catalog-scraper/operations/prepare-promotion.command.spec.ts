import { mkdtemp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parsePreparePromotionArgs, preparePromotion, type PreparePromotionInput } from "./prepare-promotion.command";
import { digest, RunStore, RUN_STATUS } from "../run/run-store";

const R2 = "a".repeat(64);
const FILES = ["source.json", "taxonomy.json", "categories.json", "products.json", "inventory.json", "report.md"] as const;

async function fixture(): Promise<{ input: PreparePromotionInput; root: string; store: RunStore }> {
  const root = await mkdtemp(join(tmpdir(), "promotion-"));
  const store = new RunStore(root);
  const run = await store.allocate("run-source");
  await store.transition(run.runId, RUN_STATUS.EXTRACTING);
  const manifest = JSON.stringify({ products: [{ slug: "item", name: "Item", price: 12, categorySlugs: ["category"], images: [{ storageKey: "products/item/1.webp", position: 1 }], variants: [{ sku: "ITEM-1", attributes: {}, stockMode: "TRACKED", quantity: 0 }], weightGrams: 100 }] });
  const bytes = Buffer.from([...Buffer.from("RIFF"), 4, 0, 0, 0, ...Buffer.from("WEBP")]);
  const inventory = [{ key: "products/item/1.webp", size: bytes.byteLength, sha256: digest(bytes) }];
  const frozen = await store.freezePreparation(run.runId, { "source.json": "{}", "taxonomy.json": "[]", "categories.json": "[]", "products.json": manifest, "inventory.json": JSON.stringify(inventory), "report.md": "PREPARED NOT_READY" }, inventory, { accepted: 1, verifiedR2Objects: 1 });
  await store.save({ ...frozen, status: RUN_STATUS.IMPORTED, targetFingerprint: "b".repeat(64), r2DestinationFingerprint: R2, stages: { ...frozen.stages, r2Reset: "ok", r2Upload: "ok", exactSet: "ok", categories: "ok", preflight: "ok" }, results: { ...frozen.results, import: { targetFingerprint: "b".repeat(64) }, approval: { manifestSha256: digest(manifest) } } });
  await mkdir(store.path(run.runId, "assets/products/item"), { recursive: true });
  await writeFile(store.path(run.runId, "assets/products/item/1.webp"), bytes);
  return { root, store, input: { sourceRunId: run.runId, runRoot: root, environment: "production", destinationFingerprint: R2, manifestSha256: digest(manifest), expectedCount: 1 } };
}

describe("catalog promotion preparation", () => {
  it("materializes a fresh run with byte-identical artifacts, lineage and no inherited evidence", async () => {
    const { input, store, root } = await fixture();
    const result = await preparePromotion(input);
    expect(result.runId).not.toBe(input.sourceRunId);
    expect(result.status).toBe(RUN_STATUS.ASSETS_VALIDATED);
    const source = await store.load(input.sourceRunId);
    const next = await store.load(result.runId);
    expect(next.fileDigests).toEqual(source.fileDigests);
    for (const file of FILES) expect((await readFile(store.path(result.runId, file))).equals(await readFile(store.path(input.sourceRunId, file)))).toBe(true);
    expect((await readFile(store.path(result.runId, "assets/products/item/1.webp"))).equals(await readFile(store.path(input.sourceRunId, "assets/products/item/1.webp")))).toBe(true);
    expect(next.targetFingerprint).toBeUndefined();
    expect(next.results["import"]).toBeUndefined();
    expect(next.results["approval"]).toBeUndefined();
    expect(next.results["storageReconciliation"]).toBeUndefined();
    expect(next.stages["r2Upload"]).toBeUndefined();
    expect(next.stages["categories"]).toBeUndefined();
    expect(next.counts["verifiedR2Objects"]).toBeUndefined();
    expect(next.r2DestinationFingerprint).toBe(R2);
    expect(next.results["promotion"]).toMatchObject({ sourceRunId: input.sourceRunId, sourceManifestSha256: input.manifestSha256, sourceFileDigests: source.fileDigests });
    // The source stays untouched.
    expect((await store.load(input.sourceRunId)).status).toBe(RUN_STATUS.IMPORTED);
    expect((await readdir(root)).length).toBe(2);
  });

  it("rejects tampered artifacts and assets without allocating a run", async () => {
    const one = await fixture();
    await writeFile(one.store.path(one.input.sourceRunId, "categories.json"), "[1]");
    await expect(preparePromotion(one.input)).rejects.toThrow("digest changed");
    expect((await readdir(one.root)).length).toBe(1);
    const two = await fixture();
    await writeFile(two.store.path(two.input.sourceRunId, "assets/products/item/1.webp"), Buffer.from("RIFFxxxxWEBPzz"));
    await expect(preparePromotion(two.input)).rejects.toThrow("integrity");
    expect((await readdir(two.root)).length).toBe(1);
  });

  it("rejects stale approvals, foreign fingerprints and non post-upload sources", async () => {
    const { input, store, root } = await fixture();
    await expect(preparePromotion({ ...input, manifestSha256: "c".repeat(64) })).rejects.toThrow();
    await expect(preparePromotion({ ...input, destinationFingerprint: "d".repeat(64) })).rejects.toThrow("R2 destination");
    const source = await store.load(input.sourceRunId);
    await store.save({ ...source, stages: { ...source.stages, r2Upload: "failed" } });
    await expect(preparePromotion(input)).rejects.toThrow("R2 evidence");
    await store.save({ ...source, status: RUN_STATUS.ASSETS_VALIDATED, r2DestinationFingerprint: undefined });
    await expect(preparePromotion(input)).rejects.toThrow("post-upload");
    await store.save({ ...source, status: RUN_STATUS.ASSETS_UPLOADED, r2DestinationFingerprint: undefined });
    await expect(preparePromotion(input)).rejects.toThrow("confirmed R2 destination");
    expect((await readdir(root)).length).toBe(1);
  });

  it("parses only the documented named flags", () => {
    const argv = ["--source-run-id", "run-a", "--run-root", "x", "--environment", "production", "--destination-fingerprint", R2, "--manifest-sha256", "m", "--expected-count", "2"];
    expect(parsePreparePromotionArgs(argv)).toMatchObject({ sourceRunId: "run-a", expectedCount: 2 });
    expect(() => parsePreparePromotionArgs([...argv, "--target", "x"])).toThrow("Unknown");
    expect(() => parsePreparePromotionArgs(argv.slice(2))).toThrow("Missing --source-run-id");
    expect(() => parsePreparePromotionArgs(["x"])).toThrow("named flags");
  });
});
