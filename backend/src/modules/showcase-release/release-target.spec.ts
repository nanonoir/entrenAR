import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { identifyDatabaseTarget } from "../catalog-scraper/operations/database-target";
import { authorizeReleaseTarget, runGuardedRelease, type AuthorizedReleaseTarget } from "./release-target";

const URL_OK = "postgresql://owner_role:s3cret@ep-cool-name-123456.us-east-2.aws.neon.tech/showcase?sslmode=verify-full";
const fingerprint = identifyDatabaseTarget(URL_OK).fingerprint;
const entry = { id: "staging", project: "proj-1", branchId: "br-1", endpointId: "ep-cool-name-123456", database: "showcase", role: "owner_role" };
const manifest = { purpose: "test-purpose", inventoryId: "staging", destinationFingerprint: fingerprint, project: "proj-1", branchId: "br-1", endpointId: "ep-cool-name-123456", database: "showcase", role: "owner_role", schedulerDisabled: true, schedulerEvidence: "traffic off" };

describe("release target guard", () => {
  let dir: string;
  beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), "release-target-")); });
  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

  async function setup(overrides: { url?: string | undefined; manifest?: object; inventory?: object; confirm?: string } = {}) {
    const authorizationPath = join(dir, "auth.json");
    const inventoryPath = join(dir, "inventory.json");
    await writeFile(authorizationPath, JSON.stringify(overrides.manifest ?? manifest));
    await writeFile(inventoryPath, JSON.stringify(overrides.inventory ?? { version: 1, entries: [entry] }));
    const env = { SHOWCASE_RELEASE_DATABASE_URL: "url" in overrides ? overrides.url : URL_OK, SHOWCASE_RELEASE_INVENTORY_FILE: inventoryPath, DATABASE_URL: URL_OK };
    return { purpose: "test-purpose", authorizationPath, confirmedFingerprint: overrides.confirm ?? fingerprint, env };
  }

  it("authorizes an exact match and never exposes the URL in the report fields", async () => {
    const target = await authorizeReleaseTarget(await setup());
    expect(target.fingerprint).toBe(fingerprint);
    expect(target.connection.ssl.rejectUnauthorized).toBe(true);
  });

  const badUrls: Array<[string, string | undefined]> = [
    ["missing URL (no DATABASE_URL fallback)", undefined],
    ["pooler host", URL_OK.replace("ep-cool-name-123456", "ep-cool-name-123456-pooler")],
    ["non-Neon host", URL_OK.replace("aws.neon.tech", "example.com")],
    ["wrong port", URL_OK.replace("neon.tech/", "neon.tech:6543/")],
    ["system database", URL_OK.replace("/showcase", "/postgres")],
    ["missing sslmode", URL_OK.replace("?sslmode=verify-full", "")],
    ["weak sslmode", URL_OK.replace("verify-full", "require")],
    ["override option", `${URL_OK}&options=-csearch_path%3Dx`],
    ["schema override", `${URL_OK}&schema=other`],
    ["duplicate sslmode", `${URL_OK}&sslmode=verify-full`],
    ["multi-host", URL_OK.replace("@ep-", "@h1.neon.tech,ep-")],
  ];
  it.each(badUrls)("rejects %s", async (_name, url) => {
    await expect(authorizeReleaseTarget(await setup({ url }))).rejects.toThrow(/Release target rejected/);
  });

  it("rejects a wrong confirmed fingerprint", async () => {
    await expect(authorizeReleaseTarget(await setup({ confirm: "0".repeat(64) }))).rejects.toThrow(/fingerprint/);
  });

  it.each([
    ["wrong purpose", { ...manifest, purpose: "other" }],
    ["unknown key", { ...manifest, extra: 1 }],
    ["missing quiescence", { ...manifest, schedulerDisabled: false }],
    ["manifest branch differs from inventory", { ...manifest, branchId: "br-2" }],
    ["unlisted inventory id", { ...manifest, inventoryId: "other" }],
    ["manifest fingerprint differs", { ...manifest, destinationFingerprint: "1".repeat(64) }],
  ])("rejects %s", async (_name, bad) => {
    await expect(authorizeReleaseTarget(await setup({ manifest: bad }))).rejects.toThrow(/Release target rejected/);
  });

  it("rejects when the approved inventory endpoint or role differs from the URL", async () => {
    await expect(authorizeReleaseTarget(await setup({ inventory: { version: 1, entries: [{ ...entry, endpointId: "ep-other-1" }] }, manifest: { ...manifest, endpointId: "ep-other-1" } }))).rejects.toThrow(/inventory/);
    await expect(authorizeReleaseTarget(await setup({ inventory: { version: 1, entries: [{ ...entry, role: "other" }] }, manifest: { ...manifest, role: "other" } }))).rejects.toThrow(/inventory/);
  });

  describe("runGuardedRelease", () => {
    async function target(): Promise<AuthorizedReleaseTarget> { return authorizeReleaseTarget(await setup()); }
    const fakePrisma = (session: object) => {
      const calls: string[] = [];
      const tx = {
        $executeRawUnsafe: async () => { calls.push("timeout"); },
        $executeRaw: async () => { calls.push("lock"); },
        $queryRaw: async () => { calls.push("session"); return [session]; },
      };
      return { calls, client: { $transaction: async (fn: (t: unknown) => unknown) => fn(tx), $disconnect: async () => { calls.push("disconnect"); } } as never };
    };

    it("takes the exclusive gate, verifies the session, then runs the callback in the same transaction", async () => {
      const { calls, client } = fakePrisma({ database: "showcase", role: "owner_role", schema: "public", ssl: true });
      await runGuardedRelease(await target(), async () => { calls.push("callback"); }, { createClient: () => client });
      expect(calls).toEqual(["timeout", "lock", "session", "callback", "disconnect"]);
    });

    it.each([
      [{ database: "other", role: "owner_role", schema: "public", ssl: true }],
      [{ database: "showcase", role: "other", schema: "public", ssl: true }],
      [{ database: "showcase", role: "owner_role", schema: "other", ssl: true }],
      [{ database: "showcase", role: "owner_role", schema: "public", ssl: false }],
    ])("rejects a mismatched session before the callback", async (session) => {
      const { calls, client } = fakePrisma(session);
      await expect(runGuardedRelease(await target(), async () => { calls.push("callback"); }, { createClient: () => client })).rejects.toThrow(/Release target rejected/);
      expect(calls).not.toContain("callback");
      expect(calls).toContain("disconnect");
    });
  });
});
