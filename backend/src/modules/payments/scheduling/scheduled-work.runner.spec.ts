import { createHash, createHmac } from "node:crypto";

import type { QStashConfig } from "./qstash.config";
import { buildInvocationBody, type ScheduledInvocationIdentity } from "./qstash.publisher";
import type { ScheduledWorkClaim, ScheduledWorkRepository, ScheduledWorkState } from "./scheduled-work.repository";
import {
  SCHEDULED_WORK_RECOVERY_BUDGET_MS,
  ScheduledWorkRunner,
  type ScheduledWorkHandler,
  type ScheduledWorkOutcome,
} from "./scheduled-work.runner";

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const DEADLINE = new Date(NOW);
const ID = "abcDEF0123456789_-xyz";
const IDENTITY = { generation: 3, id: ID, kind: "expire" } as const;
const CONFIG: QStashConfig = {
  consumerUrl: "https://api.example.test/internal/scheduler",
  currentSigningKey: "current-key",
  nextSigningKey: "next-key",
  origin: "https://qstash-us-east-1.upstash.io",
  token: "token",
};
const CLAIM: ScheduledWorkClaim = { attempts: 1, deadline: DEADLINE, generation: 3, id: ID, kind: "expire", leaseFence: 9, subjectKey: "order-1" };

function signed(identity: ScheduledInvocationIdentity = IDENTITY, key = CONFIG.currentSigningKey) {
  const rawBody = buildInvocationBody(identity);
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = part({ alg: "HS256", typ: "JWT" });
  const payload = part({
    body: createHash("sha256").update(rawBody).digest("base64url"),
    exp: NOW / 1_000 + 300,
    iss: "Upstash",
    nbf: NOW / 1_000 - 10,
    sub: CONFIG.consumerUrl,
  });
  const signature = `${header}.${payload}.${createHmac("sha256", key).update(`${header}.${payload}`).digest("base64url")}`;
  return { rawBody, signature };
}

function harness(options: { claim?: ScheduledWorkClaim | null; state?: ScheduledWorkState; outcome?: ScheduledWorkOutcome | Error; config?: QStashConfig | null; now?: () => number } = {}) {
  const repository = {
    claim: jest.fn().mockResolvedValue(options.claim === undefined ? CLAIM : options.claim),
    complete: jest.fn().mockResolvedValue(true),
    dueCandidates: jest.fn().mockResolvedValue([]),
    fail: jest.fn().mockResolvedValue(true),
    inspect: jest.fn().mockResolvedValue(options.state ?? "stale"),
    markPublished: jest.fn().mockResolvedValue(true),
    recoveryBacklog: jest.fn().mockResolvedValue({ due: false, unpublished: false }),
    requeueDelivery: jest.fn().mockResolvedValue(true),
    retry: jest.fn().mockResolvedValue(true),
    unpublished: jest.fn().mockResolvedValue([]),
  };
  const handle = jest.fn(async () => {
    if (options.outcome instanceof Error) throw options.outcome;
    return options.outcome ?? ({ type: "done" } as const);
  });
  const repairLeased = jest.fn();
  const handler: ScheduledWorkHandler = { handle, repairLeased };
  const publish = jest.fn().mockResolvedValue({ ok: true, deduplicated: false, messageId: "m" });
  const runner = new ScheduledWorkRunner({
    config: options.config === undefined ? CONFIG : options.config,
    handlers: { expire: handler },
    now: options.now ?? (() => NOW),
    publish,
    repository: repository as unknown as ScheduledWorkRepository,
  });
  return { handle, publish, repairLeased, repository, runner };
}

describe("ScheduledWorkRunner.deliver", () => {
  it("rejects without touching state when disabled or unauthenticated", async () => {
    const disabled = harness({ config: null });
    await expect(disabled.runner.deliver(signed())).resolves.toEqual({ ack: false, status: "rejected" });
    expect(disabled.repository.claim).not.toHaveBeenCalled();

    const forged = harness();
    await expect(forged.runner.deliver(signed(IDENTITY, "other-key"))).resolves.toEqual({ ack: false, status: "rejected" });
    expect(forged.repository.claim).not.toHaveBeenCalled();
    expect(forged.handle).not.toHaveBeenCalled();
  });

  it("runs the handler, persists completion, then acknowledges", async () => {
    const { handle, repository, runner } = harness();
    await expect(runner.deliver(signed())).resolves.toEqual({ ack: true, status: "completed" });
    expect(repository.claim).toHaveBeenCalledWith(IDENTITY);
    expect(handle).toHaveBeenCalledWith(CLAIM);
    expect(repository.complete).toHaveBeenCalledWith(CLAIM);
  });

  it("acknowledges stale or terminal deliveries without running the handler", async () => {
    const { handle, runner } = harness({ claim: null, state: "stale" });
    await expect(runner.deliver(signed())).resolves.toEqual({ ack: true, status: "stale" });
    expect(handle).not.toHaveBeenCalled();
  });

  it.each([
    ["early", "early"],
    ["leased", "leased"],
    ["due", "unavailable"],
  ] as const)("does not acknowledge an unclaimable %s delivery", async (state, reason) => {
    const { handle, runner } = harness({ claim: null, state });
    await expect(runner.deliver(signed())).resolves.toEqual({ ack: false, status: "retry", reason });
    expect(handle).not.toHaveBeenCalled();
  });

  it("does not acknowledge when the database is unavailable", async () => {
    const { repository, runner } = harness();
    repository.claim.mockRejectedValue(new Error("down"));
    await expect(runner.deliver(signed())).resolves.toEqual({ ack: false, status: "retry", reason: "unavailable" });
  });

  it("requeues the same generation and NACKs while a dependent expiry is unpublished", async () => {
    const { handle, repository, runner } = harness({ outcome: { type: "retry_delivery" } });
    await expect(runner.deliver(signed())).resolves.toEqual({ ack: false, reason: "publish_failed", status: "retry" });
    expect(repository.requeueDelivery).toHaveBeenCalledWith(CLAIM);
    expect(repository.complete).not.toHaveBeenCalled();
    expect(repository.retry).not.toHaveBeenCalled();

    handle.mockResolvedValueOnce({ type: "done" });
    await expect(runner.deliver(signed())).resolves.toEqual({ ack: true, status: "completed" });
  });

  it("can repair publication after a crash even if the lease is live, without ACKing or re-running the effect", async () => {
    const { handle, repairLeased, repository, runner } = harness({ claim: null, state: "leased" });
    await expect(runner.deliver(signed())).resolves.toEqual({ ack: false, reason: "leased", status: "retry" });
    expect(repairLeased).toHaveBeenCalledWith(IDENTITY);
    expect(handle).not.toHaveBeenCalled();
    expect(repository.complete).not.toHaveBeenCalled();
  });

  it("does not acknowledge when the lease was lost before persisting the result", async () => {
    const { repository, runner } = harness();
    repository.complete.mockResolvedValue(false);
    await expect(runner.deliver(signed())).resolves.toEqual({ ack: false, status: "retry", reason: "lease_lost" });
  });

  it("leaves the lease to expire when the handler throws", async () => {
    const { repository, runner } = harness({ outcome: new Error("boom") });
    await expect(runner.deliver(signed())).resolves.toEqual({ ack: false, status: "retry", reason: "handler_error" });
    expect(repository.complete).not.toHaveBeenCalled();
    expect(repository.fail).not.toHaveBeenCalled();
  });

  it("persists the next deadline and publishes only that replacement before acknowledging", async () => {
    const next = new Date(NOW + 60_000);
    const { publish, repository, runner } = harness({ outcome: { at: next, reason: "pending", type: "retry" } });
    const unpublished = { ...IDENTITY, deadline: next, generation: 4 };
    repository.inspect.mockResolvedValueOnce({ unpublished });
    await expect(runner.deliver(signed())).resolves.toEqual({ ack: true, status: "rescheduled" });
    expect(repository.retry).toHaveBeenCalledWith(CLAIM, next, "pending");
    expect(publish.mock.calls).toEqual([[CONFIG, unpublished]]);
    expect(repository.markPublished).toHaveBeenCalledWith(unpublished);
    expect(repository.unpublished).not.toHaveBeenCalled();
    const [retryOrder, publishOrder, markOrder] = [
      repository.retry, publish, repository.markPublished,
    ].map((operation) => operation.mock.invocationCallOrder[0]);
    if (!retryOrder || !publishOrder || !markOrder) throw new Error("Expected all reschedule operations");
    expect(retryOrder).toBeLessThan(publishOrder);
    expect(publishOrder).toBeLessThan(markOrder);
  });

  it("does not acknowledge a reschedule without persistence or broker acceptance; redelivery repairs it", async () => {
    const outcome = { at: new Date(NOW + 1), type: "retry" } as const;
    const lost = harness({ outcome });
    lost.repository.retry.mockResolvedValue(false);
    await expect(lost.runner.deliver(signed())).resolves.toEqual({ ack: false, status: "retry", reason: "lease_lost" });

    const kept = harness({ outcome });
    const unpublished = { ...IDENTITY, deadline: outcome.at, generation: 4 };
    kept.repository.inspect.mockResolvedValueOnce({ unpublished }).mockResolvedValueOnce({ unpublished });
    kept.publish.mockRejectedValueOnce(new Error("network"));
    await expect(kept.runner.deliver(signed())).resolves.toEqual({ ack: false, status: "retry", reason: "publish_failed" });
    expect(kept.repository.markPublished).not.toHaveBeenCalled();
    kept.repository.claim.mockResolvedValue(null);
    await expect(kept.runner.deliver(signed())).resolves.toEqual({ ack: true, status: "stale" });
    expect(kept.repository.markPublished).toHaveBeenCalledWith(unpublished);
    expect(kept.handle).toHaveBeenCalledTimes(1);
  });

  it("repairs the commit/publish crash gap on the first old delivery without executing any handler", async () => {
    const unpublished = { ...IDENTITY, generation: 5, deadline: DEADLINE };
    const { handle, publish, repository, runner } = harness({ claim: null });
    repository.inspect.mockResolvedValueOnce({ unpublished });
    publish.mockResolvedValueOnce({ ok: true, deduplicated: true, messageId: "existing" });
    await expect(runner.deliver(signed())).resolves.toEqual({ ack: true, status: "stale" });
    expect(publish.mock.calls).toEqual([[CONFIG, unpublished]]);
    expect(repository.markPublished).toHaveBeenCalledWith(unpublished);
    expect(handle).not.toHaveBeenCalled();
  });

  it("does not ACK if another unaccepted generation replaced the one it just published", async () => {
    const next = { ...IDENTITY, generation: 4, deadline: DEADLINE };
    const { publish, repository, runner } = harness({ claim: null });
    repository.inspect.mockResolvedValueOnce({ unpublished: next })
      .mockResolvedValueOnce({ unpublished: { ...next, generation: 5 } });
    repository.markPublished.mockResolvedValueOnce(false);
    await expect(runner.deliver(signed())).resolves.toEqual({ ack: false, status: "retry", reason: "publish_failed" });
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("keeps attempting unresolved effects after a high claim count instead of silently abandoning them", async () => {
    const claim = { ...CLAIM, attempts: 100 };
    const { handle, repository, runner } = harness({ claim });
    await expect(runner.deliver(signed())).resolves.toEqual({ ack: true, status: "completed" });
    expect(handle).toHaveBeenCalledWith(claim);
    expect(repository.fail).not.toHaveBeenCalled();
  });

  it("does not acknowledge a kind without a registered handler", async () => {
    const { repository, runner } = harness({ claim: { ...CLAIM, attempts: 100, kind: "reset" } });
    await expect(runner.deliver(signed({ ...IDENTITY, kind: "reset" }))).resolves.toEqual({ ack: false, status: "retry", reason: "no_handler" });
    expect(repository.complete).not.toHaveBeenCalled();
    expect(repository.fail).not.toHaveBeenCalled();
  });
});

describe("ScheduledWorkRunner.recover", () => {
  it("reports bounded publication, due work, and remaining backlog explicitly", async () => {
    const { handle, publish, repository, runner } = harness();
    repository.unpublished.mockResolvedValue([
      { deadline: DEADLINE, generation: 1, id: ID, kind: "expire" },
      { deadline: DEADLINE, generation: 2, id: ID, kind: "expire" },
    ]);
    publish.mockResolvedValueOnce({ ok: true, deduplicated: false, messageId: "m" }).mockResolvedValueOnce({ ok: false, reason: "unavailable" });
    repository.dueCandidates.mockResolvedValue([IDENTITY]);
    repository.recoveryBacklog.mockResolvedValue({ due: true, unpublished: true });
    await expect(runner.recover(500)).resolves.toEqual({
      processed: 1, processingRetries: 0, published: 1, unpublishedFailures: 1,
      backlog: { due: true, unpublished: true }, needsContinuation: true, budgetExhausted: false,
    });
    expect(repository.dueCandidates).toHaveBeenCalledWith(20);
    expect(repository.unpublished).toHaveBeenCalledWith(20);
    expect(handle).toHaveBeenCalledTimes(1);
    expect(repository.complete).toHaveBeenCalledWith(CLAIM);
    expect(repository.markPublished).toHaveBeenCalledTimes(1);
  });

  it("claims each candidate only after the prior effect and its completion finish", async () => {
    const { repository, runner } = harness();
    const second = { ...IDENTITY, id: "second-candidate-id" };
    repository.dueCandidates.mockResolvedValue([IDENTITY, second]);
    repository.claim.mockResolvedValueOnce(CLAIM).mockResolvedValueOnce(null);
    let finish!: (value: boolean) => void;
    let started!: () => void;
    const completing = new Promise<void>((resolve) => { started = resolve; });
    repository.complete.mockImplementationOnce(() => new Promise<boolean>((resolve) => {
      finish = resolve;
      started();
    }));
    const pass = runner.recover();
    await completing;
    expect(repository.claim.mock.calls).toEqual([[IDENTITY]]);
    finish(true);
    await expect(pass).resolves.toMatchObject({ processed: 1, needsContinuation: false });
    expect(repository.claim.mock.calls).toEqual([[IDENTITY], [second]]);
  });

  it("does not publish an unpublished snapshot once that generation was claimed locally", async () => {
    const { publish, repository, runner } = harness();
    repository.dueCandidates.mockResolvedValue([IDENTITY]);
    repository.unpublished.mockResolvedValue([{ ...IDENTITY, deadline: DEADLINE }]);
    await expect(runner.recover()).resolves.toMatchObject({ processed: 1, published: 0, needsContinuation: false });
    expect(publish).not.toHaveBeenCalled();
  });

  it("does not start another claim or publication after the soft budget and reports remaining work", async () => {
    let now = NOW;
    const { publish, repository, runner } = harness({ now: () => now, outcome: new Error("temporary") });
    repository.dueCandidates.mockResolvedValue([IDENTITY, { ...IDENTITY, id: "second-candidate-id" }]);
    repository.unpublished.mockResolvedValue([{ ...IDENTITY, deadline: DEADLINE }]);
    repository.claim.mockImplementationOnce(async () => {
      now += SCHEDULED_WORK_RECOVERY_BUDGET_MS;
      return CLAIM;
    });
    repository.recoveryBacklog.mockResolvedValue({ due: true, unpublished: false });
    await expect(runner.recover(Number.NaN)).resolves.toMatchObject({
      processed: 1, processingRetries: 1, needsContinuation: true, budgetExhausted: true,
    });
    expect(repository.dueCandidates).toHaveBeenCalledWith(10);
    expect(repository.claim).toHaveBeenCalledTimes(1);
    expect(publish).not.toHaveBeenCalled();
  });

  it("publishes nothing when scheduling is disabled", async () => {
    const { publish, runner, repository } = harness({ config: null });
    repository.unpublished.mockResolvedValue([{ deadline: DEADLINE, generation: 1, id: ID, kind: "expire" }]);
    await expect(runner.recover()).resolves.toMatchObject({ published: 0, unpublishedFailures: 1 });
    expect(publish).not.toHaveBeenCalled();
  });
});
