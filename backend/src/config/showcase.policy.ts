import { createHash } from "node:crypto";

import { MERCADOPAGO_ENVIRONMENT, type AppConfig, type MercadoPagoConfig } from "./app.config";

/** Showcase mode is explicit (SHOWCASE_MODE=true). */
export function isShowcaseMode(config: Pick<AppConfig, "showcaseMode"> | undefined): boolean {
  return config?.showcaseMode === true;
}

/** Never trust read results from an unpinned account: a false absence can cancel an existing order. */
export function showcaseHasPinnedAccessToken(config: MercadoPagoConfig | undefined): boolean {
  return config?.environment === MERCADOPAGO_ENVIRONMENT.TEST
    && sha256(config.accessToken) === config.showcaseSandbox?.accessTokenSha256;
}

/** Match independently recorded Sandbox pins; neither the token prefix nor a test label is proof. */
export function showcaseAllowsNewCardPayments(config: MercadoPagoConfig | undefined): boolean {
  const sandbox = config?.showcaseSandbox;
  return showcaseHasPinnedAccessToken(config)
    && Boolean(sandbox?.publicKey && sha256(sandbox.publicKey) === sandbox.publicKeySha256);
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
