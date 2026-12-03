import { loadAppConfig, validateEnvironment } from "./app.config";
import { showcasePaymentsEnvironment } from "./__fixtures__/showcase-payments.fixture";
import { showcaseAllowsNewCardPayments } from "./showcase.policy";

const base = {
  DATABASE_URL: "postgresql://user:password@localhost:5432/entrenar",
  JWT_ACCESS_SECRET: "a".repeat(32),
  JWT_REFRESH_SECRET: "b".repeat(32),
  ADMIN_GATE_SIGNING_SECRET: "c".repeat(32),
  MERCADOPAGO_ACCESS_TOKEN: "APP_USR-token-value",
  MERCADOPAGO_WEBHOOK_SECRET: "webhook-secret",
  MERCADOPAGO_ENVIRONMENT: "test",
  PAYMENT_WORKERS_ENABLED: "true",
};

describe("Vercel staging runtime profile", () => {
  const conflictingEnvironment = {
    ...base,
    NODE_ENV: "development",
    SHOWCASE_MODE: "false",
    MERCADOPAGO_ACCESS_TOKEN: "short",
    MERCADOPAGO_ENVIRONMENT: "invalid",
    MERCADOPAGO_WEBHOOK_SECRET: undefined,
  };
  const closedProfile = {
    nodeEnv: "production",
    paymentWorkersEnabled: false,
    showcaseMode: true,
  };

  it("ignores invalid payment configuration before parsing and still validates unrelated settings", () => {
    const environment = { ...conflictingEnvironment, VERCEL: "1" };
    expect(loadAppConfig(environment)).toMatchObject(closedProfile);
    expect(validateEnvironment(environment).mercadoPago).toBeUndefined();
    expect(() => loadAppConfig({ ...environment, DATABASE_URL: "invalid" })).toThrow(/DATABASE_URL/);
  });

  it("closes the built Vercel artifact with no exposed system variables or runtime opt-in", () => {
    jest.isolateModules(() => {
      jest.doMock("./vercel-build-profile", () => ({ VERCEL_STAGING_BUILD: true }));
      try {
        const builtConfig = jest.requireActual<typeof import("./app.config")>("./app.config");
        for (const environment of [conflictingEnvironment, { ...base, ...showcasePaymentsEnvironment }]) {
          const config = builtConfig.validateEnvironment(environment);
          expect(config).toMatchObject(closedProfile);
          expect(config.mercadoPago).toBeUndefined();
        }
      } finally {
        jest.dontMock("./vercel-build-profile");
      }
    });
  });

  describe("explicit Sandbox opt-in (SHOWCASE_SANDBOX_PAYMENTS=enabled)", () => {
    const optIn = { ...base, ...showcasePaymentsEnvironment, VERCEL: "1", SHOWCASE_SANDBOX_PAYMENTS: "enabled" };
    let warn: jest.SpyInstance;
    beforeEach(() => { warn = jest.spyOn(console, "warn").mockImplementation(() => undefined); });
    afterEach(() => warn.mockRestore());

    it("stays closed by default and for any value other than the exact opt-in", () => {
      for (const value of [undefined, "", "true", "ENABLED", "enabled ", "1"]) {
        const config = loadAppConfig({ ...optIn, SHOWCASE_SANDBOX_PAYMENTS: value });
        expect(config).toMatchObject(closedProfile);
        expect(config.mercadoPago).toBeUndefined();
      }
    });

    it("opens pinned Sandbox payments but still forbids resident workers", () => {
      const config = loadAppConfig({ ...optIn, NODE_ENV: "development", PAYMENT_WORKERS_ENABLED: "true", SHOWCASE_MODE: "false" });
      expect(config).toMatchObject(closedProfile);
      expect(config.mercadoPago?.environment).toBe("test");
      expect(showcaseAllowsNewCardPayments(config.mercadoPago)).toBe(true);
      expect(warn).not.toHaveBeenCalled();
    });

    it.each([
      ["a missing access token pin", { MERCADOPAGO_SHOWCASE_ACCESS_TOKEN_SHA256: undefined }],
      ["a missing public key", { MERCADOPAGO_SHOWCASE_PUBLIC_KEY: undefined }],
      ["a missing public key pin", { MERCADOPAGO_SHOWCASE_PUBLIC_KEY_SHA256: undefined }],
      ["a mismatched access token pin", { MERCADOPAGO_SHOWCASE_ACCESS_TOKEN_SHA256: "0".repeat(64) }],
      ["a mismatched public key", { MERCADOPAGO_SHOWCASE_PUBLIC_KEY: "APP_USR-other-public-key" }],
      ["a missing webhook secret", { MERCADOPAGO_WEBHOOK_SECRET: undefined }],
      ["an invalid access token", { MERCADOPAGO_ACCESS_TOKEN: "short" }],
      ["a missing environment", { MERCADOPAGO_ENVIRONMENT: undefined }],
      ["production", { MERCADOPAGO_ENVIRONMENT: "production" }],
      ["production with SHOWCASE_MODE=false", { MERCADOPAGO_ENVIRONMENT: "production", SHOWCASE_MODE: "false" }],
    ])("fails closed without throwing or logging secrets for %s", (_name, override) => {
      const config = loadAppConfig({ ...optIn, ...override });
      expect(config).toMatchObject(closedProfile);
      expect(config.mercadoPago).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
      const logged = String(warn.mock.calls[0]?.[0]);
      expect(logged).toContain("showcase_sandbox_payments_closed");
      expect(logged).not.toContain("APP_USR");
      expect(logged).not.toContain(showcasePaymentsEnvironment.MERCADOPAGO_SHOWCASE_ACCESS_TOKEN_SHA256);
    });

    it("still validates unrelated settings", () => {
      expect(() => loadAppConfig({ ...optIn, DATABASE_URL: "invalid" })).toThrow(/DATABASE_URL/);
    });
  });

  it("leaves Docker and local behaviour unchanged", () => {
    const config = loadAppConfig(base);
    expect(config.mercadoPago).toBeDefined();
    expect(config.paymentWorkersEnabled).toBe(true);
    expect(config.showcaseMode).toBe(false);
  });

  it("preserves explicit Sandbox opt-in for local and Docker showcase runs", () => {
    const config = loadAppConfig({ ...base, ...showcasePaymentsEnvironment });
    expect(config.showcaseMode).toBe(true);
    expect(showcaseAllowsNewCardPayments(config.mercadoPago)).toBe(true);
  });
});
