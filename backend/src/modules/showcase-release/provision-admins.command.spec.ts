import * as bcrypt from "bcrypt";

import { provisionAdmins, readProvisionInput, runProvisionAdminsCommand, type ProvisionAdminsInput } from "./provision-admins.command";

const ENV = { OWNER_ADMIN_EMAIL: "Owner@Example.test", DEMO_ADMIN_EMAILS: "demo@example.test", OWNER_ADMIN_PASSWORD: "owner-password-123", DEMO_ADMIN_PASSWORD: "demo-password-456" };
const input: ProvisionAdminsInput = { ownerEmail: "owner@example.test", demoEmail: "demo@example.test", ownerPassword: ENV.OWNER_ADMIN_PASSWORD, demoPassword: ENV.DEMO_ADMIN_PASSWORD };

it("requires an explicit import runs directory before opening the database", async () => {
  const createClient = jest.fn();
  await expect(runProvisionAdminsCommand(["--authorization", "private.json", "--confirm-db-fingerprint", "a".repeat(64)], ENV, { createClient })).rejects.toThrow(/--run-root/);
  expect(createClient).not.toHaveBeenCalled();
});

interface Row { email: string; role: string; passwordHash: string }
function fakeTx(rows: Row[], failCreate = false) {
  const state = { rows: [...rows], writes: 0 };
  const tx = {
    user: {
      findMany: async () => state.rows.map((row) => ({ ...row })),
      createMany: async ({ data }: { data: Row[] }) => {
        state.writes += 1;
        if (failCreate) throw new Error("boom"); // statement fails: nothing is inserted
        state.rows.push(...data);
      },
    },
  };
  return { state, tx: tx as never };
}

describe("readProvisionInput", () => {
  it("normalizes emails and accepts valid input", () => {
    expect(readProvisionInput(ENV)).toEqual(input);
  });
  it.each([
    ["missing owner", { OWNER_ADMIN_EMAIL: undefined }],
    ["invalid owner", { OWNER_ADMIN_EMAIL: "nope" }],
    ["multiple demo emails", { DEMO_ADMIN_EMAILS: "a@example.test,b@example.test" }],
    ["owner/demo collision", { DEMO_ADMIN_EMAILS: " OWNER@example.test " }],
    ["missing password", { DEMO_ADMIN_PASSWORD: undefined }],
    ["short password", { OWNER_ADMIN_PASSWORD: "short" }],
    ["password over 72 bytes", { OWNER_ADMIN_PASSWORD: "é".repeat(37) }],
    ["identical passwords", { DEMO_ADMIN_PASSWORD: ENV.OWNER_ADMIN_PASSWORD }],
  ])("rejects %s", (_name, override) => {
    expect(() => readProvisionInput({ ...ENV, ...override })).toThrow(/Admin provisioning rejected/);
  });
});

describe("provisionAdmins", () => {
  it("creates both admins in one statement with bcrypt cost 12 hashes", async () => {
    const { state, tx } = fakeTx([]);
    await expect(provisionAdmins(tx, input)).resolves.toEqual({ status: "created", admins: 2 });
    expect(state.writes).toBe(1);
    expect(state.rows.map((row) => [row.email, row.role])).toEqual([["owner@example.test", "ADMIN"], ["demo@example.test", "ADMIN"]]);
    expect(state.rows[0]!.passwordHash).toMatch(/^\$2[aby]\$12\$/);
    expect(await bcrypt.compare(input.demoPassword, state.rows[1]!.passwordHash)).toBe(true);
  });

  it("leaves nothing behind when the insert fails", async () => {
    const { state, tx } = fakeTx([], true);
    await expect(provisionAdmins(tx, input)).rejects.toThrow("boom");
    expect(state.rows).toHaveLength(0);
  });

  it("is a no-op on exact rerun", async () => {
    const rows: Row[] = [
      { email: input.ownerEmail, role: "ADMIN", passwordHash: await bcrypt.hash(input.ownerPassword, 4) },
      { email: input.demoEmail, role: "ADMIN", passwordHash: await bcrypt.hash(input.demoPassword, 4) },
    ];
    const { state, tx } = fakeTx(rows);
    await expect(provisionAdmins(tx, input)).resolves.toEqual({ status: "unchanged", admins: 2 });
    expect(state.writes).toBe(0);
  });

  it("rejects without writing for each conflicting state", async () => {
    const owner = { email: input.ownerEmail, role: "ADMIN", passwordHash: await bcrypt.hash(input.ownerPassword, 4) };
    const demo = { email: input.demoEmail, role: "ADMIN", passwordHash: await bcrypt.hash(input.demoPassword, 4) };
    const cases: Array<[string, Row[]]> = [
      ["unexpected admin", [{ email: "other@example.test", role: "ADMIN", passwordHash: "x" }]],
      ["collision after normalization", [{ email: "Owner@example.test", role: "CUSTOMER", passwordHash: "x" }]],
      ["non-admin at identity", [{ ...owner, role: "CUSTOMER" }, demo]],
      ["partial pair", [owner]],
      ["hash mismatch", [owner, { ...demo, passwordHash: await bcrypt.hash("different-password-1", 4) }]],
    ];
    for (const [, rows] of cases) {
      const { state, tx } = fakeTx(rows);
      await expect(provisionAdmins(tx, input)).rejects.toThrow(/Admin provisioning rejected/);
      expect(state.writes).toBe(0);
    }
  });

  it("tolerates unrelated non-admin users", async () => {
    const { state, tx } = fakeTx([{ email: "visitor@example.test", role: "CUSTOMER", passwordHash: "x" }]);
    await expect(provisionAdmins(tx, input)).resolves.toMatchObject({ status: "created" });
    expect(state.rows).toHaveLength(3);
  });
});
