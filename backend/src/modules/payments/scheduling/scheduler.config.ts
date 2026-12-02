import { parseQStashConfig, type QStashConfig } from "./qstash.config";

export const SCHEDULER_ENV = {
  CRON_SECRET: "CRON_SECRET",
  ENABLED: "PAYMENT_SCHEDULER_ENABLED",
} as const;

export const SCHEDULER_CRON_SECRET_MIN_LENGTH = 32;

export interface SchedulerRuntime {
  /** Null while disabled or when any broker setting is missing/invalid: the consumer rejects everything. */
  qstash: QStashConfig | null;
  /** Null unless a sufficiently long secret is set: the cron route rejects everything. */
  cronSecret: string | null;
}

/**
 * Fail-closed, default-disabled. Deliberately independent from AppConfig so a bad scheduler setting can never
 * prevent the backend from booting, and so nothing here can enable payments.
 */
export function loadSchedulerRuntime(env: Readonly<Record<string, string | undefined>>): SchedulerRuntime {
  if (env[SCHEDULER_ENV.ENABLED]?.trim() !== "true") return { cronSecret: null, qstash: null };
  const parsed = parseQStashConfig(env);
  const secret = env[SCHEDULER_ENV.CRON_SECRET]?.trim();
  return {
    cronSecret: secret && secret.length >= SCHEDULER_CRON_SECRET_MIN_LENGTH ? secret : null,
    qstash: parsed.ok ? parsed.config : null,
  };
}
