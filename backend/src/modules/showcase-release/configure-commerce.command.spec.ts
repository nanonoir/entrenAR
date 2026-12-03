import { configureCommerce, runConfigureCommerceCommand } from "./configure-commerce.command";
import { assertProfileMatchesCommerceValidators, DEMO_PAYMENT, DEMO_PICKUP, DEMO_SHIPPING } from "./demo-commerce-profile";

type Row = Record<string, unknown>;
interface State { payment: Row[]; provider: Row[]; band: Row[]; pickup: Row[]; schedule: Row[]; writes: number }

it("requires an explicit import runs directory before opening the database", async () => {
  const createClient = jest.fn();
  await expect(runConfigureCommerceCommand(["--authorization", "private.json", "--confirm-db-fingerprint", "a".repeat(64)], {}, { createClient })).rejects.toThrow(/--run-root/);
  expect(createClient).not.toHaveBeenCalled();
});

function fakeTx(initial: Partial<Omit<State, "writes">> = {}) {
  const state: State = { payment: [], provider: [], band: [], pickup: [], schedule: [], writes: 0, ...initial };
  const table = (key: Exclude<keyof State, "writes">) => ({
    findMany: async () => state[key].map((row) => ({ ...row })),
    create: async ({ data }: { data: Row }) => { state.writes += 1; state[key].push({ ...data }); },
    createMany: async ({ data }: { data: Row[] }) => { state.writes += 1; state[key].push(...data.map((row) => ({ ...row }))); },
  });
  const tx = { paymentMethodConfig: table("payment"), shippingProvider: table("provider"), weightBand: table("band"), pickupPoint: table("pickup"), pickupPointSchedule: table("schedule") };
  return { state, tx: tx as never };
}

/** Rows as the database would return them after a successful run. */
async function configured() {
  const { state, tx } = fakeTx();
  await configureCommerce(tx);
  return state;
}
const clone = (state: State): Partial<Omit<State, "writes">> => JSON.parse(JSON.stringify({ ...state, writes: undefined }));

describe("showcase commerce profile", () => {
  it("satisfies the canonical admin validators", () => {
    expect(() => assertProfileMatchesCommerceValidators()).not.toThrow();
  });
  it("is Mercado Pago mp-instant only, home delivery only and free pickup", () => {
    expect(DEMO_PAYMENT).toMatchObject({ id: "mercado-pago", selectedOptionId: "mp-instant", status: "ACTIVE" });
    expect(DEMO_SHIPPING.enabledModalities).toEqual(["home_delivery"]);
    expect(DEMO_SHIPPING.name).toMatch(/ficticio/i);
    expect(DEMO_SHIPPING.weightBands).toHaveLength(5);
    expect(DEMO_PICKUP).toMatchObject({ id: "retiro-principal", costType: "FREE" });
  });
});

describe("configureCommerce", () => {
  it("configures an empty destination", async () => {
    const { state, tx } = fakeTx();
    await expect(configureCommerce(tx)).resolves.toEqual({ status: "created", created: ["payment", "shipping", "pickup"] });
    expect(state.payment).toHaveLength(1);
    expect(state.payment[0]).toMatchObject({ id: "mercado-pago", status: "ACTIVE", selectedOptionId: "mp-instant" });
    expect(state.payment[0]).not.toHaveProperty("bankConfig");
    expect(state.provider[0]).toMatchObject({ id: "andreani", status: "ACTIVE", enabledModalities: ["home_delivery"] });
    expect(state.band.map((band) => band["cost"])).toEqual(["1500.00", "1800.00", "2200.00", "2600.00", "3200.00"]);
    expect(state.pickup[0]).toMatchObject({ id: "retiro-principal", status: "ACTIVE", costType: "FREE", fixedCost: null });
    expect(state.schedule.length).toBeGreaterThan(0);
  });

  it("is a no-op on exact rerun", async () => {
    const { state, tx } = fakeTx(clone(await configured()));
    await expect(configureCommerce(tx)).resolves.toEqual({ status: "unchanged", created: [] });
    expect(state.writes).toBe(0);
  });

  it("tolerates inert unrelated rows", async () => {
    const base = clone(await configured());
    const { state, tx } = fakeTx({ ...base, payment: [...base.payment!, { id: "stripe", status: "INACTIVE", selectedOptionId: null, bankConfig: null }], provider: [...base.provider!, { id: "correo-argentino", status: "NOT_CONFIGURED" }] });
    await expect(configureCommerce(tx)).resolves.toMatchObject({ status: "unchanged" });
    expect(state.writes).toBe(0);
  });

  const drift: Array<[string, (s: Partial<Omit<State, "writes">>) => void]> = [
    ["payment option drift", (s) => { s.payment![0]!["selectedOptionId"] = "mp-10-days"; }],
    ["payment inactive", (s) => { s.payment![0]!["status"] = "INACTIVE"; }],
    ["bank config on Mercado Pago", (s) => { s.payment![0]!["bankConfig"] = { alias: "x" }; }],
    ["active bank transfer", (s) => { s.payment!.push({ id: "bank-transfer", status: "ACTIVE", selectedOptionId: "direct-transfer", bankConfig: null }); }],
    ["active Stripe", (s) => { s.payment!.push({ id: "stripe", status: "ACTIVE", selectedOptionId: "stripe-eea-standard", bankConfig: null }); }],
    ["configured Payway", (s) => { s.payment!.push({ id: "payway", status: "INACTIVE", selectedOptionId: "payway-debit", bankConfig: null }); }],
    ["branch delivery enabled", (s) => { s.provider![0]!["enabledModalities"] = ["home_delivery", "branch_delivery"]; }],
    ["tariff drift", (s) => { s.band![2]!["cost"] = "1.00"; }],
    ["missing band", (s) => { s.band!.pop(); }],
    ["other active provider", (s) => { s.provider!.push({ id: "correo-argentino", status: "ACTIVE" }); }],
    ["pickup paid", (s) => { s.pickup![0]!["costType"] = "FIXED"; }],
    ["other active pickup", (s) => { s.pickup!.push({ id: "other", status: "ACTIVE", isMain: false }); }],
    ["missing schedule", (s) => { s.schedule!.length = 0; }],
  ];
  it.each(drift)("rejects %s without writing", async (_name, mutate) => {
    const base = clone(await configured());
    mutate(base);
    const { state, tx } = fakeTx(base);
    await expect(configureCommerce(tx)).rejects.toThrow(/Commerce configuration rejected/);
    expect(state.writes).toBe(0);
  });

  it("rejects before writing any family when a later family drifts", async () => {
    const base = clone(await configured());
    base.payment = [];
    base.pickup![0]!["name"] = "Otro";
    const { state, tx } = fakeTx(base);
    await expect(configureCommerce(tx)).rejects.toThrow(/pickup configuration/);
    expect(state.writes).toBe(0);
  });

  it("rejects alternative payment profiles over an otherwise empty destination", async () => {
    for (const row of [{ id: "stripe", status: "ACTIVE" }, { id: "payway", status: "ACTIVE" }, { id: "bank-transfer", status: "INACTIVE", selectedOptionId: null, bankConfig: { alias: "x" } }]) {
      const { state, tx } = fakeTx({ payment: [{ selectedOptionId: null, bankConfig: null, ...row }] });
      await expect(configureCommerce(tx)).rejects.toThrow(/unexpected payment method/);
      expect(state.writes).toBe(0);
    }
  });
});
