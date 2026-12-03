import { SCHEDULER_QSTASH_PATH } from "./scheduler.routes";

/**
 * Upstash QStash scheduler configuration. Independent from AppConfig: it fails closed, so any missing or invalid
 * value yields a disabled result and no scheduling or consumer verification is possible.
 */

export const QSTASH_ENV = {
  CONSUMER_URL: "PAYMENT_SCHEDULER_CONSUMER_URL",
  CURRENT_SIGNING_KEY: "QSTASH_CURRENT_SIGNING_KEY",
  NEXT_SIGNING_KEY: "QSTASH_NEXT_SIGNING_KEY",
  TOKEN: "QSTASH_TOKEN",
  URL: "QSTASH_URL",
} as const;

export interface QStashConfig {
  /** Fixed destination for every published message; callers can never choose it. */
  consumerUrl: string;
  currentSigningKey: string;
  nextSigningKey: string;
  /** Regional API origin, without trailing slash. */
  origin: string;
  token: string;
}

export type QStashConfigResult =
  | { ok: true; config: QStashConfig }
  | { ok: false; invalid: string[] };

const QSTASH_HOST_PATTERN = /^qstash(?:-[a-z0-9-]+)?\.upstash\.io$/;

function present(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function parseHttpsUrl(value: string | undefined): URL | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return undefined;
    return url;
  } catch {
    return undefined;
  }
}

export function parseQStashConfig(env: Readonly<Record<string, string | undefined>>): QStashConfigResult {
  const invalid: string[] = [];

  const token = present(env[QSTASH_ENV.TOKEN]);
  if (!token) invalid.push(QSTASH_ENV.TOKEN);

  const currentSigningKey = present(env[QSTASH_ENV.CURRENT_SIGNING_KEY]);
  if (!currentSigningKey) invalid.push(QSTASH_ENV.CURRENT_SIGNING_KEY);

  const nextSigningKey = present(env[QSTASH_ENV.NEXT_SIGNING_KEY]);
  if (!nextSigningKey) invalid.push(QSTASH_ENV.NEXT_SIGNING_KEY);

  const originUrl = parseHttpsUrl(present(env[QSTASH_ENV.URL]));
  if (!originUrl || !QSTASH_HOST_PATTERN.test(originUrl.hostname) || originUrl.pathname !== "/") {
    invalid.push(QSTASH_ENV.URL);
  }

  const consumer = parseHttpsUrl(present(env[QSTASH_ENV.CONSUMER_URL]));
  if (!consumer || consumer.pathname !== SCHEDULER_QSTASH_PATH) invalid.push(QSTASH_ENV.CONSUMER_URL);

  if (invalid.length > 0 || !token || !currentSigningKey || !nextSigningKey || !originUrl || !consumer) {
    return { ok: false, invalid };
  }

  return {
    ok: true,
    config: {
      consumerUrl: consumer.toString(),
      currentSigningKey,
      nextSigningKey,
      origin: originUrl.origin,
      token,
    },
  };
}
