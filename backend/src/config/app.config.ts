import { z } from "zod";

import { showcaseAllowsNewCardPayments } from "./showcase.policy";
import { VERCEL_STAGING_BUILD } from "./vercel-build-profile";

export const NODE_ENV = {
  DEVELOPMENT: "development",
  PRODUCTION: "production",
  TEST: "test",
} as const;

export type NodeEnvironment = (typeof NODE_ENV)[keyof typeof NODE_ENV];

export const MERCADOPAGO_ENVIRONMENT = {
  PRODUCTION: "production",
  TEST: "test",
} as const;

export type MercadoPagoEnvironment = (typeof MERCADOPAGO_ENVIRONMENT)[keyof typeof MERCADOPAGO_ENVIRONMENT];

export interface MercadoPagoConfig {
  accessToken: string;
  environment: MercadoPagoEnvironment;
  webhookSecret: string;
  /** Independently pinned credentials; loaded only for an explicitly selected test environment. */
  showcaseSandbox?: {
    accessTokenSha256: string;
    publicKey?: string | undefined;
    publicKeySha256?: string | undefined;
  };
}

export interface AppConfig {
  bodyLimitBytes: number;
  corsOrigin: string;
  corsOrigins?: string[];
  databaseUrl: string;
  frontendUrl?: string;
  jwtAccessSecret: string;
  adminGateSigningSecret?: string;
  jwtAccessTtlSeconds: number;
  jwtAdminAccessTtlSeconds?: number;
  jwtAdminRefreshTtlSeconds?: number;
  jwtRefreshSecret: string;
  jwtRefreshTtlSeconds: number;
  /** Present only when the whole Mercado Pago integration is configured. */
  mercadoPago?: MercadoPagoConfig;
  refreshConcurrencyToleranceSeconds?: number;
  nodeEnv: NodeEnvironment;
  /** Periodic payment workers (inbox, expiry, reconciliation). Off under NODE_ENV=test and when PAYMENT_WORKERS_ENABLED=false. */
  paymentWorkersEnabled?: boolean;
  port: number;
  /** Explicit showcase mode: independently pinned Sandbox card payments only; no transfers or shipping. */
  showcaseMode?: boolean;
  throttleLimit: number;
  throttleTtlSeconds: number;
}

const DEFAULT_FRONTEND_URL = "http://localhost:3000";
const httpUrlSchema = z.url({ error: "URL must be a valid URL." }).refine(
  (value) => {
    const protocol = new URL(value).protocol;
    return protocol === "http:" || protocol === "https:";
  },
  { error: "URL must use the http or https protocol." },
);
const corsOriginsSchema = z.string().transform((value, context) => {
  const entries = value.split(",").map((entry) => entry.trim()).filter(Boolean);
  const origins: string[] = [];

  entries.forEach((entry, index) => {
    const result = httpUrlSchema.safeParse(entry);
    if (!result.success) {
      context.addIssue({
        code: "custom",
        message: `CORS_ORIGINS entry ${index + 1} must be a valid HTTP(S) URL.`,
      });
      return;
    }

    origins.push(normalizeOrigin(result.data));
  });

  return origins;
});

const optionalSecretSchema = (name: string) => z.preprocess(
  (value) => typeof value === "string" && value.trim() === "" ? undefined : value,
  z.string().trim().min(8, { error: `${name} is too short to be a valid credential.` }).optional(),
);
const MERCADOPAGO_ENV_KEYS = ["MERCADOPAGO_ACCESS_TOKEN", "MERCADOPAGO_WEBHOOK_SECRET", "MERCADOPAGO_ENVIRONMENT"] as const;

const appConfigSchema = z.object({
  BODY_LIMIT_BYTES: z.coerce.number().int().min(1_024).max(10_485_760).default(104_857),
  CORS_ORIGIN: httpUrlSchema.optional(),
  CORS_ORIGINS: corsOriginsSchema.optional(),
  DATABASE_URL: z.url({ error: "DATABASE_URL must be a valid database URL." }),
  FRONTEND_URL: httpUrlSchema.optional(),
  JWT_ACCESS_SECRET: z.string().min(32, { error: "JWT_ACCESS_SECRET must contain at least 32 characters." }),
  ADMIN_GATE_SIGNING_SECRET: z.string().min(32, { error: "ADMIN_GATE_SIGNING_SECRET must contain at least 32 characters." }),
  JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().min(60).max(3_600).default(900),
  JWT_ADMIN_ACCESS_TTL_SECONDS: z.coerce.number().int().min(60).max(3_600).default(900),
  JWT_ADMIN_REFRESH_TTL_SECONDS: z.coerce.number().int().min(60).max(86_400).default(1_800),
  JWT_REFRESH_SECRET: z.string().min(32, { error: "JWT_REFRESH_SECRET must contain at least 32 characters." }),
  JWT_REFRESH_TTL_SECONDS: z.coerce.number().int().min(3_600).max(7_776_000).default(2_592_000),
  REFRESH_CONCURRENCY_TOLERANCE_SECONDS: z.coerce.number().int().min(1).max(60).default(5),
  MERCADOPAGO_ACCESS_TOKEN: optionalSecretSchema("MERCADOPAGO_ACCESS_TOKEN"),
  MERCADOPAGO_ENVIRONMENT: z.preprocess(
    (value) => typeof value === "string" && value.trim() === "" ? undefined : value,
    z.enum([MERCADOPAGO_ENVIRONMENT.TEST, MERCADOPAGO_ENVIRONMENT.PRODUCTION], {
      error: "MERCADOPAGO_ENVIRONMENT must be test or production.",
    }).optional(),
  ),
  MERCADOPAGO_WEBHOOK_SECRET: optionalSecretSchema("MERCADOPAGO_WEBHOOK_SECRET"),
  MERCADOPAGO_SHOWCASE_ACCESS_TOKEN_SHA256: z.string().trim().optional(),
  MERCADOPAGO_SHOWCASE_PUBLIC_KEY: z.string().trim().optional(),
  MERCADOPAGO_SHOWCASE_PUBLIC_KEY_SHA256: z.string().trim().optional(),
  NODE_ENV: z.enum([NODE_ENV.DEVELOPMENT, NODE_ENV.PRODUCTION, NODE_ENV.TEST]).default(NODE_ENV.DEVELOPMENT),
  PAYMENT_WORKERS_ENABLED: z.preprocess(
    (value) => typeof value === "string" && value.trim() === "" ? undefined : value,
    z.enum(["true", "false"], { error: "PAYMENT_WORKERS_ENABLED must be true or false." }).optional(),
  ),
  PORT: z.coerce.number().int().min(1).max(65_535).default(3001),
  SHOWCASE_MODE: z.preprocess(
    (value) => typeof value === "string" && value.trim() === "" ? undefined : value,
    z.enum(["true", "false"], { error: "SHOWCASE_MODE must be true or false." }).optional(),
  ),
  THROTTLE_LIMIT: z.coerce.number().int().min(1).max(1_000).default(100),
  THROTTLE_TTL_SECONDS: z.coerce.number().int().min(1).max(3_600).default(60),
}, { error: "Invalid backend environment configuration." }).superRefine((environment, context) => {
  if (environment.SHOWCASE_MODE === "true" && environment.MERCADOPAGO_ENVIRONMENT === MERCADOPAGO_ENVIRONMENT.PRODUCTION) {
    context.addIssue({
      code: "custom",
      message: "MERCADOPAGO_ENVIRONMENT=production is not allowed when SHOWCASE_MODE=true.",
      path: ["MERCADOPAGO_ENVIRONMENT"],
    });
  }
  const hasCredentials = environment.MERCADOPAGO_ACCESS_TOKEN !== undefined && environment.MERCADOPAGO_WEBHOOK_SECRET !== undefined;
  const configured = [
    environment.MERCADOPAGO_ACCESS_TOKEN,
    environment.MERCADOPAGO_WEBHOOK_SECRET,
    environment.MERCADOPAGO_ENVIRONMENT,
  ];
  if (configured.every((value) => value === undefined)) return;

  // Non-production may omit the environment when both credentials exist; it then defaults to test.
  const environmentMayDefault = hasCredentials && environment.NODE_ENV !== NODE_ENV.PRODUCTION;
  MERCADOPAGO_ENV_KEYS.forEach((key, index) => {
    if (configured[index] === undefined && !(key === "MERCADOPAGO_ENVIRONMENT" && environmentMayDefault)) {
      context.addIssue({
        code: "custom",
        message: `${key} is required when any Mercado Pago setting is configured.`,
        path: [key],
      });
    }
  });
});

type EnvironmentVariables = Readonly<Record<string, string | undefined>>;

/** Only the exact value `enabled` opens Sandbox card payments on Vercel; anything else keeps the closed profile. */
export const SHOWCASE_SANDBOX_PAYMENTS_ENABLED = "enabled";

const VERCEL_FORCED_PROFILE = {
  NODE_ENV: NODE_ENV.PRODUCTION,
  PAYMENT_WORKERS_ENABLED: "false",
  SHOWCASE_MODE: "true",
} as const;
const VERCEL_CLOSED_PAYMENTS = {
  MERCADOPAGO_ACCESS_TOKEN: undefined,
  MERCADOPAGO_ENVIRONMENT: undefined,
  MERCADOPAGO_WEBHOOK_SECRET: undefined,
  MERCADOPAGO_SHOWCASE_ACCESS_TOKEN_SHA256: undefined,
  MERCADOPAGO_SHOWCASE_PUBLIC_KEY: undefined,
  MERCADOPAGO_SHOWCASE_PUBLIC_KEY_SHA256: undefined,
} as const;

/**
 * Vercel runs a closed profile. The explicit Sandbox opt-in keeps Mercado Pago settings only when they validate as a
 * pinned Sandbox integration; any failure falls back to the closed profile (integration unavailable, backend starts).
 */
function loadVercelConfig(environment: EnvironmentVariables): AppConfig {
  const closed = parseAppConfig({ ...environment, ...VERCEL_CLOSED_PAYMENTS, ...VERCEL_FORCED_PROFILE });
  if (environment["SHOWCASE_SANDBOX_PAYMENTS"] !== SHOWCASE_SANDBOX_PAYMENTS_ENABLED) return closed;

  let reason = "invalid_payment_settings";
  if (environment["MERCADOPAGO_ENVIRONMENT"]?.trim() === MERCADOPAGO_ENVIRONMENT.TEST) {
    const result = appConfigSchema.safeParse({ ...environment, ...VERCEL_FORCED_PROFILE });
    if (result.success) {
      const opened = buildAppConfig(result.data);
      if (opened.mercadoPago && showcaseAllowsNewCardPayments(opened.mercadoPago)) return opened;
      reason = "missing_or_mismatched_pins";
    }
  } else {
    reason = "environment_not_test";
  }
  // Static message only: never log credential values, pins or parser details.
  console.warn(JSON.stringify({ event: "showcase_sandbox_payments_closed", reason }));
  return closed;
}

export function loadAppConfig(environment: EnvironmentVariables = process.env): AppConfig {
  return isVercelRuntime(environment) ? loadVercelConfig(environment) : parseAppConfig(environment);
}

function parseAppConfig(input: EnvironmentVariables): AppConfig {
  const result = appConfigSchema.safeParse(input);

  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `- ${issue.path.join(".") || "environment"}: ${issue.message}`)
      .join("\n");

    throw new Error(`Invalid backend configuration:\n${details}`);
  }

  return buildAppConfig(result.data);
}

function buildAppConfig(parsed: z.output<typeof appConfigSchema>): AppConfig {
  const accessTokenSha256 = parsed.MERCADOPAGO_SHOWCASE_ACCESS_TOKEN_SHA256;
  const publicKey = parsed.MERCADOPAGO_SHOWCASE_PUBLIC_KEY;
  const publicKeySha256 = parsed.MERCADOPAGO_SHOWCASE_PUBLIC_KEY_SHA256;
  const showcaseSandbox = parsed.SHOWCASE_MODE === "true" && parsed.MERCADOPAGO_ENVIRONMENT === MERCADOPAGO_ENVIRONMENT.TEST
    && accessTokenSha256 ? { accessTokenSha256, publicKey, publicKeySha256 } : undefined;
  const corsOrigins = uniqueOrigins([
    ...(parsed.CORS_ORIGINS ?? []),
    ...(parsed.FRONTEND_URL ? [normalizeOrigin(parsed.FRONTEND_URL)] : []),
    ...(parsed.CORS_ORIGIN ? [normalizeOrigin(parsed.CORS_ORIGIN)] : []),
  ]);

  return {
    bodyLimitBytes: parsed.BODY_LIMIT_BYTES,
    corsOrigin: corsOrigins[0] ?? DEFAULT_FRONTEND_URL,
    corsOrigins,
    databaseUrl: parsed.DATABASE_URL,
    frontendUrl: parsed.FRONTEND_URL ? normalizeOrigin(parsed.FRONTEND_URL) : undefined,
    jwtAccessSecret: parsed.JWT_ACCESS_SECRET,
    adminGateSigningSecret: parsed.ADMIN_GATE_SIGNING_SECRET,
    jwtAccessTtlSeconds: parsed.JWT_ACCESS_TTL_SECONDS,
    jwtAdminAccessTtlSeconds: parsed.JWT_ADMIN_ACCESS_TTL_SECONDS,
    jwtAdminRefreshTtlSeconds: parsed.JWT_ADMIN_REFRESH_TTL_SECONDS,
    jwtRefreshSecret: parsed.JWT_REFRESH_SECRET,
    jwtRefreshTtlSeconds: parsed.JWT_REFRESH_TTL_SECONDS,
    ...(parsed.MERCADOPAGO_ACCESS_TOKEN !== undefined && parsed.MERCADOPAGO_WEBHOOK_SECRET !== undefined
      ? {
          mercadoPago: {
            accessToken: parsed.MERCADOPAGO_ACCESS_TOKEN,
            environment: parsed.MERCADOPAGO_ENVIRONMENT ?? MERCADOPAGO_ENVIRONMENT.TEST,
            webhookSecret: parsed.MERCADOPAGO_WEBHOOK_SECRET,
            ...(showcaseSandbox ? { showcaseSandbox } : {}),
          },
        }
      : {}),
    refreshConcurrencyToleranceSeconds: parsed.REFRESH_CONCURRENCY_TOLERANCE_SECONDS,
    nodeEnv: parsed.NODE_ENV,
    paymentWorkersEnabled: parsed.PAYMENT_WORKERS_ENABLED !== "false" && parsed.NODE_ENV !== NODE_ENV.TEST,
    port: parsed.PORT,
    showcaseMode: parsed.SHOWCASE_MODE === "true",
    throttleLimit: parsed.THROTTLE_LIMIT,
    throttleTtlSeconds: parsed.THROTTLE_TTL_SECONDS,
  };
}

/** The build marker does not depend on Vercel exposing system environment variables. */
export function isVercelRuntime(environment: EnvironmentVariables = process.env): boolean {
  return VERCEL_STAGING_BUILD || environment["VERCEL"] === "1";
}

/** Typed readiness accessor: the Mercado Pago settings when fully configured, otherwise undefined (integration unavailable). */
export function getMercadoPagoConfig(config: Pick<AppConfig, "mercadoPago">): MercadoPagoConfig | undefined {
  return config.mercadoPago;
}

export function isMercadoPagoConfigured(config: Pick<AppConfig, "mercadoPago">): boolean {
  return config.mercadoPago !== undefined;
}

export function validateEnvironment(environment: Record<string, unknown>): AppConfig {
  const values: Record<string, string | undefined> = {};

  for (const [key, value] of Object.entries(environment)) {
    if (typeof value === "string") {
      values[key] = value;
    }
  }

  return loadAppConfig(values);
}

function normalizeOrigin(value: string): string {
  return new URL(value).origin;
}

function uniqueOrigins(origins: string[]): string[] {
  return [...new Set(origins.length > 0 ? origins : [DEFAULT_FRONTEND_URL])];
}
