/** Synthetic configuration only. Digests are fixed independently of the runtime credential values. */
export const showcasePaymentsEnvironment = {
  DATABASE_URL: "postgresql://fixture:fixture@invalid.example/fixture",
  JWT_ACCESS_SECRET: "a".repeat(32),
  JWT_REFRESH_SECRET: "b".repeat(32),
  ADMIN_GATE_SIGNING_SECRET: "c".repeat(32),
  SHOWCASE_MODE: "true",
  MERCADOPAGO_ENVIRONMENT: "test",
  MERCADOPAGO_ACCESS_TOKEN: "APP_USR-synthetic-sandbox-token",
  MERCADOPAGO_WEBHOOK_SECRET: "synthetic-webhook-secret",
  MERCADOPAGO_SHOWCASE_ACCESS_TOKEN_SHA256: "d793ae36147892284e0d16ca5922eb3c85d7494b74e980470cee47f7535768f6",
  MERCADOPAGO_SHOWCASE_PUBLIC_KEY: "APP_USR-synthetic-sandbox-public",
  MERCADOPAGO_SHOWCASE_PUBLIC_KEY_SHA256: "a06560719273be26dff644cac9cad3e47579f83c22e0173ab0e235391ed45014",
};
