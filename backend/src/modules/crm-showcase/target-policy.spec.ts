import { identifyDatabaseTarget } from "../catalog-scraper/operations/database-target";
import { assertNeonRuntime, authorizeTarget, neonProvenance, NEON_EXTRA_KEYS, NEON_RELEASE_PURPOSE, parseNeonEvidence, type ShowcaseAuthorization } from "./target-policy";
import { parseShowcaseArguments } from "./crm-showcase.command";
import { assertBaselinePrerequisites, type Baseline } from "./crm-showcase.service";

const URL_VALUE = "postgresql://demo:private@127.0.0.1:55439/entrenar_crm_demo_unit?schema=public";
function authorization(url = URL_VALUE): ShowcaseAuthorization {
  return { purpose: "crm-showcase-demo", destinationFingerprint: identifyDatabaseTarget(url).fingerprint, source: identifyDatabaseTarget("postgresql://source:private@127.0.0.1:5432/entrenar"), baselineDumpSha256: "a".repeat(64), baselineDigest: "b".repeat(64), schedulerDisabled: true, schedulerEvidence: "No demo application/jobs; checked task/container schedules.", sourcePersonalDataAbsent: true, separateInstance: true, serverAddress: "172.20.0.2" };
}

describe("CRM showcase destination policy", () => {
  it("accepts independently attested literal loopback isolation", () => {
    expect(authorizeTarget(URL_VALUE, authorization(), "test").identity.database).toBe("entrenar_crm_demo_unit");
  });
  it("never falls back to habitual DATABASE_URL", () => {
    const prior = process.env.DATABASE_URL;
    process.env.DATABASE_URL = URL_VALUE;
    try { expect(() => authorizeTarget(undefined, authorization(), "test")).toThrow("not authorized"); }
    finally { if (prior === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = prior; }
  });
  it.each(["host", "hostaddr", "port", "dbname", "options", "search_path", "sslmode", "application_name", "connection_limit"])("rejects %s overrides before connecting", (key) => {
    expect(() => authorizeTarget(`${URL_VALUE}&${key}=override`, authorization(), "test")).toThrow("overrides");
  });
  it.each(["localhost", "demo.example.com", "192.168.1.2", "127.0.0.2"])("rejects non-literal authorized host %s", (host) => {
    const url = URL_VALUE.replace("127.0.0.1", host);
    expect(() => authorizeTarget(url, authorization(url), "test")).toThrow("loopback");
  });
  it.each(["entrenar", "postgres", "template1", "entrenar_crm_demo_bad-name"])("rejects unsafe database %s", (name) => {
    const url = URL_VALUE.replace("entrenar_crm_demo_unit", name);
    expect(() => authorizeTarget(url, authorization(url), "test")).toThrow("demo destination");
  });
  it.each(["schedulerDisabled", "sourcePersonalDataAbsent", "separateInstance"])("requires %s evidence", (key) => {
    expect(() => authorizeTarget(URL_VALUE, { ...authorization(), [key]: false }, "test")).toThrow("authorization");
  });
  it("rejects production, source port, fingerprint mismatch, non-public and duplicate schemas", () => {
    expect(() => authorizeTarget(URL_VALUE, authorization(), "production")).toThrow();
    expect(() => authorizeTarget(URL_VALUE.replace("55439", "5432"), authorization(URL_VALUE.replace("55439", "5432")), "test")).toThrow();
    expect(() => authorizeTarget(URL_VALUE, { ...authorization(), destinationFingerprint: "a".repeat(64) }, "test")).toThrow();
    expect(() => authorizeTarget(URL_VALUE.replace("public", "other"), authorization(), "test")).toThrow();
    expect(() => authorizeTarget(`${URL_VALUE}&schema=public`, authorization(), "test")).toThrow();
  });
});

describe("CRM showcase CLI arguments", () => {
  const args = ["--seed", "demo", "--reference-date", "2026-10-09T15:00:00Z", "--authorization", "private.json"];
  it("requires explicit seed and UTC instant", () => {
    expect(parseShowcaseArguments(args).referenceDate.toISOString()).toBe("2026-10-09T15:00:00.000Z");
  });
  it.each([[], ["--seed", "demo"], [...args, "--reset", "true"], [...args, "--seed", "other"], ["--database-url", "secret"]].map((value) => ({ args: value })))("rejects incomplete, duplicate or destructive switches", (value) => {
    expect(() => parseShowcaseArguments(value.args)).toThrow();
  });
  it.each(["2026-10-09", "invalid", "2026-02-30T15:00:00Z", "2026-10-09T15:00:00-03:00"])("rejects ambiguous reference %s", (value) => {
    expect(() => parseShowcaseArguments(args.map((item) => item === "2026-10-09T15:00:00Z" ? value : item))).toThrow();
  });
});

describe("Neon release purpose evidence", () => {
  const fingerprint = "f".repeat(64);
  const manifest = () => ({
    releaseRef: "release-1", baselineDigest: "b".repeat(64), backupSha256: "d".repeat(64),
    restoreEvidence: { verified: true, dumpSha256: "d".repeat(64), sourceBaselineDigest: "b".repeat(64), restoredBaselineDigest: "b".repeat(64), restoreFingerprint: "e".repeat(64), description: "Private dump restored to a disposable instance." },
  });
  const importEvidence = { runId: "run-1", targetFingerprint: fingerprint, manifestSha256: "a".repeat(64), counts: { products: 686, variants: 700 } };
  const runCounts = { images: 4254, categoryLinks: 900 };
  const target = (change: object = {}, imported: object = {}) => ({ fingerprint, manifest: { ...manifest(), ...change }, importEvidence: { ...importEvidence, ...imported } }) as never;
  it("accepts complete evidence bound to the target and takes import provenance from the guard", () => {
    const result = parseNeonEvidence(target(), runCounts);
    expect(result.baselineDigest).toBe("b".repeat(64));
    expect(result.importEvidence).toEqual({ ...importEvidence, counts: { products: 686, variants: 700, images: 4254, categoryLinks: 900 } });
  });
  it.each([
    ["missing backup digest", { backupSha256: undefined }, {}, runCounts],
    ["unverified restore", { restoreEvidence: { ...manifest().restoreEvidence, verified: false } }, {}, runCounts],
    ["restore of another dump", { restoreEvidence: { ...manifest().restoreEvidence, dumpSha256: "9".repeat(64) } }, {}, runCounts],
    ["restore of another baseline", { restoreEvidence: { ...manifest().restoreEvidence, restoredBaselineDigest: "9".repeat(64) } }, {}, runCounts],
    ["restore onto the release target", { restoreEvidence: { ...manifest().restoreEvidence, restoreFingerprint: fingerprint } }, {}, runCounts],
    ["foreign import evidence", {}, { targetFingerprint: "1".repeat(64) }, runCounts],
    ["missing run image count", {}, {}, { images: 0, categoryLinks: 900 }],
  ])("rejects %s", (_name, change, imported, counts) => {
    expect(() => parseNeonEvidence(target(change, imported), counts)).toThrow("Neon showcase release rejected");
  });
  it("no longer accepts a manifest-supplied import receipt", () => {
    expect(NEON_EXTRA_KEYS).not.toContain("importReceipt");
  });
  it("rejects NODE_ENV=production and leaves the local policies closed to this purpose", () => {
    expect(() => assertNeonRuntime("production")).toThrow("rejected");
    expect(() => assertNeonRuntime(" Production ")).toThrow("rejected");
    expect(() => assertNeonRuntime("test")).not.toThrow();
    const neonUrl = "postgresql://owner:private@ep-cool-123456.us-east-2.aws.neon.tech/showcase?sslmode=verify-full";
    expect(() => authorizeTarget(neonUrl, { purpose: NEON_RELEASE_PURPOSE }, "test")).toThrow();
    expect(() => authorizeTarget(URL_VALUE, { ...authorization(), purpose: NEON_RELEASE_PURPOSE }, "test")).toThrow();
  });
  it("persists credential-free provenance", () => {
    expect(JSON.stringify(neonProvenance(fingerprint, parseNeonEvidence(target(), runCounts)))).not.toMatch(/postgres|password|@/i);
  });
  it("keeps the CLI interface and adds only confirmation and CA options", () => {
    const args = ["--seed", "demo", "--reference-date", "2026-10-09T15:00:00Z", "--authorization", "private.json"];
    expect(parseShowcaseArguments([...args, "--confirm-db-fingerprint", fingerprint]).confirmFingerprint).toBe(fingerprint);
    expect(() => parseShowcaseArguments([...args, "--confirm-db-fingerprint", fingerprint, "--confirm-db-fingerprint", fingerprint])).toThrow();
    expect(() => parseShowcaseArguments([...args, "--database-url", "x"])).toThrow();
    expect(parseShowcaseArguments([...args, "--run-root", "runs"]).runRoot).toBe("runs");
    expect(() => parseShowcaseArguments([...args, "--run-root", "a", "--run-root", "b"])).toThrow();
  });
});

describe("explicit trusted-owner local exception", () => {
  const local = "postgresql://owner:private@127.0.0.1:5432/entrenar?schema=public";
  function trusted(): ShowcaseAuthorization {
    const value = authorization(local);
    return { ...value, purpose: "crm-showcase-trusted-owner-local", sourcePersonalDataAbsent: false, separateInstance: false, trustedOwner: true, restoreEvidence: { destination: identifyDatabaseTarget(URL_VALUE), dumpSha256: value.baselineDumpSha256, sourceBaselineDigest: "c".repeat(64), restoredBaselineDigest: "c".repeat(64), verified: true, description: "Private custom dump restored and canonical baseline compared on independent loopback instance." } };
  }
  it("accepts only explicit exact target plus backup restore evidence", () => {
    expect(authorizeTarget(local, trusted(), "development").identity.database).toBe("entrenar");
    expect(() => authorizeTarget(local, authorization(local), "development")).toThrow();
    expect(() => authorizeTarget(local, trusted(), "production")).toThrow();
    expect(() => authorizeTarget(undefined, trusted(), "development")).toThrow();
  });
  it.each(["5433/entrenar", "5432/entrenar_other"])("rejects different destination %s", (target) => {
    expect(() => authorizeTarget(local.replace("5432/entrenar", target), trusted(), "test")).toThrow("exact approved");
  });
  it("rejects missing, false, inconsistent or nonisolated restoration evidence", () => {
    const value = trusted();
    expect(() => authorizeTarget(local, { ...value, restoreEvidence: undefined }, "test")).toThrow();
    expect(() => authorizeTarget(local, { ...value, trustedOwner: false }, "test")).toThrow();
    for (const changed of [{ verified: false }, { dumpSha256: "d".repeat(64) }, { restoredBaselineDigest: "d".repeat(64) }, { destination: identifyDatabaseTarget(local) }]) {
      expect(() => authorizeTarget(local, { ...value, restoreEvidence: { ...value.restoreEvidence, ...changed } }, "test")).toThrow();
    }
  });
  it("allows preserved administrator tokens only with explicit trusted-owner baseline checks", () => {
    const baseline: Baseline = { Product: [{}], ProductVariant: [{}], ProductImage: [{}], ProductCategory: [{}], PaymentMethodConfig: [{ status: "ACTIVE" }], ShippingProvider: [{ status: "ACTIVE" }], PickupPoint: [{ status: "ACTIVE" }], User: [{ id: "admin", role: "ADMIN", email: "owner@real-domain.test", firstName: "Owner" }], RefreshToken: [{ userId: "admin" }] };
    expect(() => assertBaselinePrerequisites(baseline)).toThrow();
    expect(() => assertBaselinePrerequisites(baseline, true)).not.toThrow();
    expect(() => assertBaselinePrerequisites({ ...baseline, RefreshToken: [{ userId: "unknown" }] }, true)).toThrow("administrators");
    expect(() => assertBaselinePrerequisites({ ...baseline, User: [{ id: "admin", role: "CUSTOMER" }] }, true)).toThrow();
    expect(() => assertBaselinePrerequisites({ ...baseline, Order: [{ id: "unrelated" }] }, true)).toThrow();
  });
});
