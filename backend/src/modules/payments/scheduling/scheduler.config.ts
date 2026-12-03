import { parseQStashConfig, type QStashConfig } from "./qstash.config";

export const SCHEDULER_ENV = {
  CRON_SECRET: "CRON_SECRET",
  ENABLED: "PAYMENT_SCHEDULER_ENABLED",
  FALLBACK_ENABLED: "PAYMENT_FALLBACK_CRON_ENABLED",
  SHOWCASE_RESET_ENABLED: "SHOWCASE_RESET_CRON_ENABLED",
} as const;

export const SCHEDULER_CRON_SECRET_MIN_LENGTH = 32;

export interface SchedulerRuntime {
  /** Null while disabled or when any broker setting is missing/invalid: the consumer rejects everything. */
  qstash: QStashConfig | null;
  /** True only when the durable payment scheduler was explicitly requested, even if misconfigured. */
  paymentsEnabled: boolean;
  /** Null unless a sufficiently long secret is set and a cron capability is enabled: the cron route rejects everything. */
  cronSecret: string | null;
  /** True only with an explicit SHOWCASE_RESET_CRON_ENABLED=true. Independent from the payment scheduler gate. */
  showcaseReset: boolean;
  /** True only with an explicit PAYMENT_FALLBACK_CRON_ENABLED=true: bounded daily inbox + financial sweep. Independent gate. */
  paymentFallback: boolean;
}

/**
 * Fail-closed, default-disabled. Deliberately independent from AppConfig so a bad scheduler setting can never
 * prevent the backend from booting, and so nothing here can enable payments. The showcase reset gate does not
 * depend on, and cannot enable, the payment scheduler (and vice versa).
 */
export function loadSchedulerRuntime(env: Readonly<Record<string, string | undefined>>): SchedulerRuntime {
  const paymentsEnabled = env[SCHEDULER_ENV.ENABLED]?.trim() === "true";
  const showcaseReset = env[SCHEDULER_ENV.SHOWCASE_RESET_ENABLED]?.trim() === "true";
  const paymentFallback = env[SCHEDULER_ENV.FALLBACK_ENABLED]?.trim() === "true";
  const secret = env[SCHEDULER_ENV.CRON_SECRET]?.trim();
  const cronSecret = (paymentsEnabled || showcaseReset || paymentFallback) && secret && secret.length >= SCHEDULER_CRON_SECRET_MIN_LENGTH ? secret : null;
  if (!paymentsEnabled) return { cronSecret, paymentFallback, paymentsEnabled, qstash: null, showcaseReset };
  const parsed = parseQStashConfig(env);
  return { cronSecret, paymentFallback, paymentsEnabled, qstash: parsed.ok ? parsed.config : null, showcaseReset };
}
