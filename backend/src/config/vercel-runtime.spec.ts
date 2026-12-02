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
