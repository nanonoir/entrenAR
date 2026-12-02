import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import type { QStashConfig } from "./qstash.config";
import {
  isInvocationGeneration,
  isInvocationKind,
  isOpaqueId,
  type ScheduledInvocationIdentity,
} from "./qstash.publisher";

export const QSTASH_CLOCK_TOLERANCE_MS = 5_000;
export const QSTASH_MAX_BODY_BYTES = 1_024;

export type QStashVerificationFailure = "malformed" | "invalid_signature" | "invalid_claims" | "body_mismatch" | "invalid_body";

export type QStashVerificationResult =
  | { ok: true; invocation: ScheduledInvocationIdentity }
  | { ok: false; reason: QStashVerificationFailure };

export interface QStashVerificationInput {
  /** Raw request body exactly as received; never re-serialized parsed JSON. */
  rawBody: string;
  signature: unknown;
  nowMs: number;
  /** Absolute URL of the consumer as published (`QStashConfig.consumerUrl`). */
  url: string;
}

function decodeCanonicalSegment(segment: string): Buffer | undefined {
  const bytes = Buffer.from(segment, "base64url");
  return segment !== "" && bytes.toString("base64url") === segment ? bytes : undefined;
}

function decodeJson(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    return undefined;
  }
}

function safeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Verifies authenticity only, using current and next signing keys (rotation).
 * Pending consumer work: atomically check the persisted generation and enforce
 * durable idempotency/replay protection, including concurrent redeliveries.
 * A valid JWT can be replayed during its validity window; QStash's 10-minute
 * publish dedup window does not protect the consumer.
 */
export function verifyQStashRequest(
  config: Pick<QStashConfig, "currentSigningKey" | "nextSigningKey">,
  input: QStashVerificationInput,
): QStashVerificationResult {
  const { signature } = input;
  if (typeof signature !== "string" || signature.length === 0 || signature.length > 4_096) return { ok: false, reason: "malformed" };
  if (Buffer.byteLength(input.rawBody, "utf8") > QSTASH_MAX_BODY_BYTES) return { ok: false, reason: "invalid_body" };

  const parts = signature.split(".");
  if (parts.length !== 3) return { ok: false, reason: "malformed" };
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  const headerBytes = decodeCanonicalSegment(headerPart);
  const payloadBytes = decodeCanonicalSegment(payloadPart);
  const received = decodeCanonicalSegment(signaturePart);
  if (!headerBytes || !payloadBytes || !received) return { ok: false, reason: "malformed" };

  const header = decodeJson(headerBytes);
  if (!isRecord(header) || header.alg !== "HS256") return { ok: false, reason: "malformed" };

  const signingInput = `${headerPart}.${payloadPart}`;
  const authentic = [config.currentSigningKey, config.nextSigningKey].some((key) =>
    safeEqual(received, createHmac("sha256", key).update(signingInput).digest()),
  );
  if (!authentic) return { ok: false, reason: "invalid_signature" };

  const claims = decodeJson(payloadBytes);
  if (!isRecord(claims)) return { ok: false, reason: "malformed" };

  const { body, exp, iss, nbf, sub } = claims;
  if (
    iss !== "Upstash"
    || sub !== input.url
    || typeof exp !== "number"
    || typeof nbf !== "number"
    || input.nowMs > exp * 1_000 + QSTASH_CLOCK_TOLERANCE_MS
    || input.nowMs < nbf * 1_000 - QSTASH_CLOCK_TOLERANCE_MS
  ) {
    return { ok: false, reason: "invalid_claims" };
  }

  // Upstash's examples and SDK allow a padded body hash; SHA-256 needs one "=".
  const bodyHash = createHash("sha256").update(input.rawBody, "utf8").digest("base64url");
  if (body !== bodyHash && body !== `${bodyHash}=`) {
    return { ok: false, reason: "body_mismatch" };
  }

  const invocation = parseInvocationBody(input.rawBody);
  return invocation ? { ok: true, invocation } : { ok: false, reason: "invalid_body" };
}

function parseInvocationBody(rawBody: string): ScheduledInvocationIdentity | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || parsed.v !== 1 || Object.keys(parsed).length !== 4) return undefined;
  const { generation, id, kind } = parsed;
  if (!isInvocationGeneration(generation) || !isOpaqueId(id) || !isInvocationKind(kind)) return undefined;
  return { generation, id, kind };
}
