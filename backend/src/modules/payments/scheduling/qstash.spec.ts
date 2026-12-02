import { createHash, createHmac } from "node:crypto";

import { parseQStashConfig, type QStashConfig } from "./qstash.config";
import { publishScheduledInvocation, QSTASH_MAX_DELAY_MS, buildInvocationBody, type ScheduledInvocation } from "./qstash.publisher";
import { verifyQStashRequest } from "./qstash.verifier";

const ENV = {
  PAYMENT_SCHEDULER_CONSUMER_URL: "https://api.example.test/api/v1/internal/scheduler/qstash",
  QSTASH_CURRENT_SIGNING_KEY: "fixture-current-key",
  QSTASH_NEXT_SIGNING_KEY: "fixture-next-key",
  QSTASH_TOKEN: "fixture-token",
  QSTASH_URL: "https://qstash-us-east-1.upstash.io",
};

const CONFIG: QStashConfig = {
  consumerUrl: ENV.PAYMENT_SCHEDULER_CONSUMER_URL,
  currentSigningKey: ENV.QSTASH_CURRENT_SIGNING_KEY,
  nextSigningKey: ENV.QSTASH_NEXT_SIGNING_KEY,
  origin: ENV.QSTASH_URL,
  token: ENV.QSTASH_TOKEN,
};

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const ID = "abcDEF0123456789_-xyz";
const IDENTITY = { generation: 1, id: ID, kind: "expire" } as const;

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function sign(body: string, overrides: Record<string, unknown> = {}, key = ENV.QSTASH_CURRENT_SIGNING_KEY, alg = "HS256"): string {
  const header = b64({ alg, typ: "JWT" });
  const payload = b64({
    body: createHash("sha256").update(body).digest("base64url"),
    exp: NOW / 1_000 + 300,
    iss: "Upstash",
    nbf: NOW / 1_000 - 10,
    sub: CONFIG.consumerUrl,
    ...overrides,
  });
  return `${header}.${payload}.${createHmac("sha256", key).update(`${header}.${payload}`).digest("base64url")}`;
}

describe("parseQStashConfig", () => {
  it("accepts a complete configuration", () => {
    expect(parseQStashConfig(ENV)).toEqual({ ok: true, config: CONFIG });
  });

  it.each([
    "/",
    "/internal/scheduler/qstash",
    "/api/v1/internal/scheduler/cron",
    "/api/v1/internal/scheduler/qstash/",
    "/api/v1/internal/scheduler/QSTASH",
    "/api/v1/internal/scheduler/%71stash",
  ])("rejects consumer path %s", (path) => {
    expect(parseQStashConfig({ ...ENV, PAYMENT_SCHEDULER_CONSUMER_URL: `https://api.example.test${path}` }))
      .toEqual({ ok: false, invalid: ["PAYMENT_SCHEDULER_CONSUMER_URL"] });
  });

  it("fails closed and names invalid keys without echoing values", () => {
    const result = parseQStashConfig({ ...ENV, QSTASH_TOKEN: " ", QSTASH_URL: "https://evil.example.test", PAYMENT_SCHEDULER_CONSUMER_URL: "http://x.test/a" });
    expect(result).toEqual({ ok: false, invalid: ["QSTASH_TOKEN", "QSTASH_URL", "PAYMENT_SCHEDULER_CONSUMER_URL"] });
    expect(parseQStashConfig({}).ok).toBe(false);
  });
});

describe("publishScheduledInvocation", () => {
  const response = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

  it("publishes an opaque body to the fixed destination with deadline headers", async () => {
    const fetchFunction = jest.fn().mockResolvedValue(response(200, { messageId: "msg_1" }));
    const deadline = new Date(NOW + 3_600_000);
    const result = await publishScheduledInvocation(CONFIG, { ...IDENTITY, deadline }, { fetchFunction, nowMs: NOW });

    expect(result).toEqual({ ok: true, deduplicated: false, messageId: "msg_1" });
    const [url, init] = fetchFunction.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${CONFIG.origin}/v2/publish/${CONFIG.consumerUrl}`);
    expect(init.body).toBe(`{"generation":1,"id":"${ID}","kind":"expire","v":1}`);
    expect(init.headers).toMatchObject({
      Authorization: "Bearer fixture-token",
      "Upstash-Deduplication-Id": expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      "Upstash-Not-Before": String(deadline.getTime() / 1_000),
    });
  });

  it("omits Not-Before for due deadlines", async () => {
    const fetchFunction = jest.fn().mockResolvedValue(response(200, { messageId: "m" }));
    const result = await publishScheduledInvocation(CONFIG, { ...IDENTITY, deadline: new Date(NOW - 1), kind: "reset" }, { fetchFunction, nowMs: NOW });
    expect(result).toMatchObject({ ok: true, deduplicated: false });
    expect((fetchFunction.mock.calls[0] as [string, RequestInit])[1].headers).not.toHaveProperty("Upstash-Not-Before");
  });

  it("reuses publication identity on retry and separates generations when rescheduled", async () => {
    const fetchFunction = jest.fn()
      .mockResolvedValueOnce(response(200, { messageId: "m1" }))
      .mockResolvedValueOnce(response(202, { messageId: "m1" }))
      .mockResolvedValueOnce(response(200, { messageId: "m2" }));
    const invocation = { ...IDENTITY, deadline: new Date(NOW + 1_000) };
    const send = (work: ScheduledInvocation, nowMs: number) =>
      publishScheduledInvocation(CONFIG, work, { fetchFunction, nowMs });

    expect(await send(invocation, NOW)).toEqual({ ok: true, deduplicated: false, messageId: "m1" });
    expect(await send(invocation, NOW + 2_000)).toEqual({ ok: true, deduplicated: true, messageId: "m1" });
    expect(await send({ ...invocation, generation: 2, deadline: new Date(NOW + 60_000) }, NOW + 2_000))
      .toEqual({ ok: true, deduplicated: false, messageId: "m2" });

    const [original, retry, rescheduled] = fetchFunction.mock.calls.map(([, init]: [string, RequestInit]) => init);
    if (!original || !retry || !rescheduled) throw new Error("Expected three publish requests");
    const dedup = (init: RequestInit) => new Headers(init.headers).get("Upstash-Deduplication-Id");
    expect(dedup(retry)).toBe(dedup(original));
    expect(retry.body).toBe(original.body);
    expect(dedup(rescheduled)).not.toBe(dedup(original));
    expect(rescheduled.body).toBe(`{"generation":2,"id":"${ID}","kind":"expire","v":1}`);
    expect(new Headers(rescheduled.headers).get("Upstash-Not-Before")).toBe(String(NOW / 1_000 + 60));
  });

  it("rejects invalid identity and out-of-range deadlines without calling the network", async () => {
    const fetchFunction = jest.fn();
    const options = { fetchFunction, nowMs: NOW };
    const invocation = { ...IDENTITY, deadline: new Date(NOW) };
    expect(await publishScheduledInvocation(CONFIG, { ...invocation, id: "order-123@x.com" }, options))
      .toEqual({ ok: false, reason: "invalid_input" });
    for (const generation of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(await publishScheduledInvocation(CONFIG, { ...invocation, generation }, options))
        .toEqual({ ok: false, reason: "invalid_input" });
    }
    expect(await publishScheduledInvocation(CONFIG, { ...invocation, deadline: new Date(NOW + QSTASH_MAX_DELAY_MS + 1) }, options))
      .toEqual({ ok: false, reason: "deadline_out_of_range" });
    expect(fetchFunction).not.toHaveBeenCalled();
  });

  it("classifies provider failures", async () => {
    const run = (fetchFunction: jest.Mock) => publishScheduledInvocation(CONFIG, { ...IDENTITY, deadline: new Date(NOW) }, { fetchFunction, nowMs: NOW });
    expect(await run(jest.fn().mockResolvedValue(response(429, {})))).toEqual({ ok: false, reason: "unavailable", status: 429 });
    expect(await run(jest.fn().mockResolvedValue(response(401, {})))).toEqual({ ok: false, reason: "rejected", status: 401 });
    expect(await run(jest.fn().mockRejectedValue(new Error("boom")))).toEqual({ ok: false, reason: "unavailable" });
    expect(await run(jest.fn().mockResolvedValue(response(200, {})))).toEqual({ ok: false, reason: "bad_response" });
  });
});

describe("verifyQStashRequest", () => {
  const identity = { ...IDENTITY, kind: "reconcile" } as const;
  const body = buildInvocationBody(identity);
  const verify = (signature: unknown, rawBody = body, url = CONFIG.consumerUrl) => verifyQStashRequest(CONFIG, { nowMs: NOW, rawBody, signature, url });

  it("accepts a valid signature with the current or next key", () => {
    expect(verify(sign(body))).toEqual({ ok: true, invocation: identity });
    expect(verify(sign(body, {}, ENV.QSTASH_NEXT_SIGNING_KEY)).ok).toBe(true);
  });

  it("requires unpadded canonical JWT segments", () => {
    const segments = sign(body).split(".");
    for (const index of [0, 1, 2]) {
      const padded = segments.map((segment, position) => position === index ? `${segment}=` : segment);
      expect(verify(padded.join("."))).toEqual({ ok: false, reason: "malformed" });
    }
    expect(verify(`${segments[0]}.${segments[1]}.A`)).toEqual({ ok: false, reason: "malformed" });
  });

  it("accepts only the canonical body hash with or without its RFC 4648 padding", () => {
    const hash = createHash("sha256").update(body).digest("base64url");
    expect(verify(sign(body, { body: `${hash}=` }))).toEqual({ ok: true, invocation: identity });
    for (const invalid of [`${hash}==`, `${hash}\n`, ` ${hash}`]) {
      expect(verify(sign(body, { body: invalid }))).toEqual({ ok: false, reason: "body_mismatch" });
    }
  });

  it("rejects unsigned, wrong-key, wrong-alg and malformed signatures", () => {
    expect(verify(undefined)).toEqual({ ok: false, reason: "malformed" });
    expect(verify("a.b")).toEqual({ ok: false, reason: "malformed" });
    expect(verify(sign(body, {}, "other-key"))).toEqual({ ok: false, reason: "invalid_signature" });
    expect(verify(sign(body, {}, ENV.QSTASH_CURRENT_SIGNING_KEY, "none"))).toEqual({ ok: false, reason: "malformed" });
  });

  it("binds the signature to the raw body and the destination", () => {
    expect(verify(sign(body), `${body} `)).toEqual({ ok: false, reason: "body_mismatch" });
    expect(verify(sign(body), body, "https://api.example.test/other")).toEqual({ ok: false, reason: "invalid_claims" });
  });

  it("rejects wrong issuer and expired or not-yet-valid tokens", () => {
    expect(verify(sign(body, { iss: "Other" }))).toEqual({ ok: false, reason: "invalid_claims" });
    expect(verify(sign(body, { exp: NOW / 1_000 - 60 }))).toEqual({ ok: false, reason: "invalid_claims" });
    expect(verify(sign(body, { nbf: NOW / 1_000 + 60 }))).toEqual({ ok: false, reason: "invalid_claims" });
  });

  it("rejects authentic bodies that break the opaque contract", () => {
    const base = { ...identity, v: 1 };
    for (const invalid of [
      { ...base, orderId: "1" },
      { ...base, kind: "refund" },
      { ...base, generation: undefined },
      { ...base, generation: "1" },
      { ...base, generation: 0 },
    ]) {
      const raw = JSON.stringify(invalid);
      expect(verify(sign(raw), raw)).toEqual({ ok: false, reason: "invalid_body" });
    }
  });
});
