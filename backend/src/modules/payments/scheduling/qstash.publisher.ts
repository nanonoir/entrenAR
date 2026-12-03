import { createHash } from "node:crypto";

import type { QStashConfig } from "./qstash.config";

export const QSTASH_PUBLISH_TIMEOUT_MS = 10_000;
/** Free plan: max delay 7 days. Deadlines beyond it are rejected instead of silently truncated. */
export const QSTASH_MAX_DELAY_MS = 7 * 24 * 60 * 60 * 1_000;
/** Total deliveries = 1 + retries; every attempt counts against the Free quota (1,000 messages/day). */
export const QSTASH_RETRIES = 2;
export const QSTASH_DELIVERY_TIMEOUT = "30s";

const OPAQUE_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const KINDS = ["expire", "reconcile", "reset"] as const;

export type ScheduledInvocationKind = (typeof KINDS)[number];

export interface ScheduledInvocationIdentity {
  /** Persisted schedule revision. Reuse it on a retry; advance it on any reschedule. */
  readonly generation: number;
  /** Opaque identifier of the persisted work item. No order, customer or payment data. */
  readonly id: string;
  readonly kind: ScheduledInvocationKind;
}

export interface ScheduledInvocation extends ScheduledInvocationIdentity {
  /** Persisted deadline, immutable for this generation. */
  readonly deadline: Date;
}

export type PublishFailure = "invalid_input" | "deadline_out_of_range" | "rejected" | "unavailable" | "bad_response";

export type PublishResult =
  | { ok: true; deduplicated: boolean; messageId: string }
  | { ok: false; reason: PublishFailure; status?: number };

type FetchFunction = typeof fetch;

export function isOpaqueId(value: unknown): value is string {
  return typeof value === "string" && OPAQUE_ID_PATTERN.test(value);
}

export function isInvocationGeneration(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function isInvocationKind(value: unknown): value is ScheduledInvocationKind {
  return KINDS.some((kind) => kind === value);
}

/** Body contract shared with the consumer; no deadline or business data. */
export function buildInvocationBody({ generation, id, kind }: ScheduledInvocationIdentity): string {
  return JSON.stringify({ generation, id, kind, v: 1 });
}

export async function publishScheduledInvocation(
  config: QStashConfig,
  invocation: ScheduledInvocation,
  options: { fetchFunction?: FetchFunction; nowMs?: number } = {},
): Promise<PublishResult> {
  const nowMs = options.nowMs ?? Date.now();
  const deadlineMs = invocation.deadline.getTime();

  if (
    !isOpaqueId(invocation.id) || !isInvocationGeneration(invocation.generation)
    || !isInvocationKind(invocation.kind) || !Number.isFinite(deadlineMs)
  ) return { ok: false, reason: "invalid_input" };
  if (deadlineMs - nowMs > QSTASH_MAX_DELAY_MS) return { ok: false, reason: "deadline_out_of_range" };

  // The dedup key identifies the persisted generation, not this send attempt.
  const body = buildInvocationBody(invocation);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.token}`,
    "Content-Type": "application/json",
    "Upstash-Deduplication-Id": createHash("sha256").update(body).digest("base64url"),
    "Upstash-Retries": String(QSTASH_RETRIES),
    "Upstash-Timeout": QSTASH_DELIVERY_TIMEOUT,
  };
  // A deadline already due is published for immediate delivery.
  if (deadlineMs > nowMs) headers["Upstash-Not-Before"] = String(Math.ceil(deadlineMs / 1_000));

  const send = options.fetchFunction ?? ((input, init) => fetch(input, init));
  let response: Response;
  try {
    response = await send(`${config.origin}/v2/publish/${config.consumerUrl}`, {
      body,
      headers,
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(QSTASH_PUBLISH_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, reason: "unavailable" };
  }

  if (response.status >= 500 || response.status === 429) return { ok: false, reason: "unavailable", status: response.status };
  if (!response.ok) return { ok: false, reason: "rejected", status: response.status };

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return { ok: false, reason: "bad_response" };
  }
  const { deduplicated, messageId } = (payload ?? {}) as { deduplicated?: unknown; messageId?: unknown };
  if (typeof messageId !== "string" || messageId.length === 0) return { ok: false, reason: "bad_response" };

  return { ok: true, deduplicated: response.status === 202 || deduplicated === true, messageId };
}
