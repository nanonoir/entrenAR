import { ConfigService } from "@nestjs/config";

import { showcasePaymentsEnvironment } from "./__fixtures__/showcase-payments.fixture";
import { loadAppConfig } from "./app.config";
import { isShowcaseMode, showcaseAllowsNewCardPayments, showcaseHasPinnedAccessToken } from "./showcase.policy";
import { CheckoutPaymentRules } from "../modules/checkout/checkout-payment.rules";
import { SalesService } from "../modules/sales/sales.service";
import type { InventoryRepository } from "../modules/inventory/inventory.repository";
import type { SalesRepository } from "../modules/sales/sales.repository";

const base = {
  DATABASE_URL: "postgresql://user:password@localhost:5432/entrenar",
  JWT_ACCESS_SECRET: "a".repeat(32),
  JWT_REFRESH_SECRET: "b".repeat(32),
  ADMIN_GATE_SIGNING_SECRET: "c".repeat(32),
};
const mp = { MERCADOPAGO_ACCESS_TOKEN: "APP_USR-token-value", MERCADOPAGO_WEBHOOK_SECRET: "webhook-secret" };

describe("showcase policy", () => {
  it("is off by default and explicit when enabled", () => {
    expect(loadAppConfig(base).showcaseMode).toBe(false);
    expect(loadAppConfig({ ...base, SHOWCASE_MODE: "true" }).showcaseMode).toBe(true);
    expect(() => loadAppConfig({ ...base, SHOWCASE_MODE: "yes" })).toThrow(/SHOWCASE_MODE must be true or false/);
  });

  it("rejects a production Mercado Pago environment label and never trusts credential format", () => {
    expect(() => loadAppConfig({ ...base, ...mp, SHOWCASE_MODE: "true", MERCADOPAGO_ENVIRONMENT: "production", NODE_ENV: "production" }))
      .toThrow(/not allowed when SHOWCASE_MODE=true/);
    expect(isShowcaseMode({ showcaseMode: true })).toBe(true);
    expect(showcaseAllowsNewCardPayments(loadAppConfig({ ...base, ...mp, SHOWCASE_MODE: "true", MERCADOPAGO_ENVIRONMENT: "test" }).mercadoPago)).toBe(false);
  });

  it.each([
    ["no explicit test label", { MERCADOPAGO_ENVIRONMENT: undefined }, false, false],
    ["no access token pin", { MERCADOPAGO_SHOWCASE_ACCESS_TOKEN_SHA256: undefined }, false, false],
    ["malformed access token pin", { MERCADOPAGO_SHOWCASE_ACCESS_TOKEN_SHA256: "not-a-digest" }, false, false],
    ["swapped access token", { MERCADOPAGO_ACCESS_TOKEN: "APP_USR-different-token" }, false, false],
    ["no public key", { MERCADOPAGO_SHOWCASE_PUBLIC_KEY: undefined }, true, false],
    ["no public key pin", { MERCADOPAGO_SHOWCASE_PUBLIC_KEY_SHA256: undefined }, true, false],
    ["malformed public key pin", { MERCADOPAGO_SHOWCASE_PUBLIC_KEY_SHA256: "not-a-digest" }, true, false],
    ["swapped public key", { MERCADOPAGO_SHOWCASE_PUBLIC_KEY: "APP_USR-different-public" }, true, false],
    ["both verified fixtures in explicit test mode", {}, true, true],
  ] as const)("guards reads and creates with %s", (_name, overrides, reads, creates) => {
    const { mercadoPago } = loadAppConfig({ ...showcasePaymentsEnvironment, ...overrides });
    expect(showcaseHasPinnedAccessToken(mercadoPago)).toBe(reads);
    expect(showcaseAllowsNewCardPayments(mercadoPago)).toBe(creates);
  });

  it("offers only the verified Mercado Pago method in showcase checkout", async () => {
    const record = (id: string) => ({ id, name: id, description: "", logoSrc: "", acceptedMethods: [], options: [{ id: "o", fee: "0%", receiveIn: "ARS", salesIn: "ARS" }], selectedOptionId: "o", status: "ACTIVE", updatedAt: new Date(0), bankConfig: { alias: "a", bankName: "b", cbuCvu: "c", cuitCuil: "d", holderName: "h" } });
    const repo = { checkoutPaymentMethods: jest.fn().mockResolvedValue([record("bank-transfer"), record("mercado-pago"), record("stripe")]) };
    const make = (overrides: Record<string, string | undefined>) => new CheckoutPaymentRules(
      repo as never,
      new ConfigService(loadAppConfig({ ...showcasePaymentsEnvironment, ...overrides })),
    );

    const closed = await make({ MERCADOPAGO_SHOWCASE_PUBLIC_KEY_SHA256: undefined }).calculate({} as never, {}, false);
    expect(closed.paymentMethods).toEqual([]);
    const open = await make({}).calculate({} as never, { paymentMethodId: "mercado-pago" }, true);
    expect(open.paymentMethods.map(({ id }) => id)).toEqual(["mercado-pago"]);
    expect(open.selectedPayment?.method.id).toBe("mercado-pago");
    const regular = await make({ SHOWCASE_MODE: "false" }).calculate({} as never, {}, false);
    expect(regular.paymentMethods.map(({ id }) => id)).toEqual(["bank-transfer", "mercado-pago", "stripe"]);
  });

  it("blocks shipping before touching the repository", async () => {
    const repository = { transaction: jest.fn() };
    const service = new SalesService(
      repository as unknown as SalesRepository,
      {} as InventoryRepository,
      { get: () => true } as never,
    );

    await expect(service.ship("sale-1", { carrier: "C", trackingCode: "T" })).rejects.toMatchObject({ status: 409 });
    expect(repository.transaction).not.toHaveBeenCalled();
  });
});
