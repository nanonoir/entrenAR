import { Body, Controller, Logger, NotFoundException, Post, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { ScheduleModule } from "@nestjs/schedule";
import { Test } from "@nestjs/testing";
import { createHash, createHmac } from "node:crypto";

import { configureHttpApplication } from "../../../app.setup";
import { PrismaModule } from "../../../common/prisma/prisma.module";
import { PrismaService } from "../../../common/prisma/prisma.service";
import { loadAppConfig } from "../../../config/app.config";
import { PaymentsModule } from "../payments.module";
import type { PaymentNotificationProcessorService } from "../payment-notification-processor.service";
import type { PaymentReconciliationService } from "../payment-reconciliation.service";
import {
  emptyFallbackDomainResult,
  FINANCIAL_WORK_MARGIN_MS,
  INBOX_WORK_MARGIN_MS,
  PAYMENT_CRON_TOTAL_BUDGET_MS,
  PAYMENT_CRON_WORK_BUDGET_MS,
  PaymentCronFallbackService,
} from "./payment-cron-fallback.service";
import { QSTASH_MAX_BODY_BYTES } from "./qstash.verifier";
import { ScheduledWorkRepository } from "./scheduled-work.repository";
import type { ScheduledWorkRunner } from "./scheduled-work.runner";
import { loadSchedulerRuntime, type SchedulerRuntime } from "./scheduler.config";
import { SCHEDULED_WORK_HANDLERS, SCHEDULER_RUNTIME, SchedulerController, type ScheduledWorkHandlers } from "./scheduler.controller";

const SECRET = "s".repeat(32);
const QSTASH_ENV = {
  PAYMENT_SCHEDULER_CONSUMER_URL: "https://api.example.test/api/v1/internal/scheduler/qstash",
  PAYMENT_SCHEDULER_ENABLED: "true",
  QSTASH_CURRENT_SIGNING_KEY: "current",
  QSTASH_NEXT_SIGNING_KEY: "next",
  QSTASH_TOKEN: "token",
  QSTASH_URL: "https://qstash-us-east-1.upstash.io",
  CRON_SECRET: SECRET,
};
const SUMMARY = {
  backlog: { due: false, unpublished: false }, budgetExhausted: false, needsContinuation: false,
  processed: 0, processingRetries: 0, published: 0, unpublishedFailures: 0,
};

const RESET_RESULT = { durationMs: 5, outcome: "succeeded", runId: "run-1" };
const RESET_REPORT = {
  ...RESET_RESULT,
  families: [{ created: 1, deferred: 2, name: "inventory", preserved: 3, updated: 4 }],
  lockState: "acquired",
  operationalDate: "2042-01-01",
};

const DOMAIN_OK = { ...emptyFallbackDomainResult(), processed: 1 };
const FALLBACK_RESULT = { financial: { ...DOMAIN_OK, needsContinuation: true }, inbox: DOMAIN_OK, pending: DOMAIN_OK };

function build(options: { runtime?: Partial<SchedulerRuntime>; handlers?: ScheduledWorkHandlers; deliver?: unknown; recover?: unknown; reset?: unknown; fallback?: unknown } = {}) {
  const runtime = loadSchedulerRuntime(QSTASH_ENV);
  const runner = {
    deliver: jest.fn().mockResolvedValue(options.deliver ?? { ack: true, status: "completed" }),
    recover: jest.fn().mockImplementation(() => Promise.resolve(options.recover ?? SUMMARY)),
  };
  const resetRunner = { runForCron: jest.fn().mockResolvedValue(options.reset ?? { exitCode: 0, report: RESET_REPORT }) };
  const fallbackRunner = { run: jest.fn().mockResolvedValue(options.fallback ?? FALLBACK_RESULT) };
  const handlers = options.handlers ?? { expire: { handle: jest.fn() } };
  const controller = new SchedulerController(runner as unknown as ScheduledWorkRunner, { ...runtime, ...options.runtime }, handlers, resetRunner, fallbackRunner);
  return { controller, fallbackRunner, resetRunner, runner };
}

describe("loadSchedulerRuntime", () => {
  it("is disabled by default and unless explicitly true", () => {
    expect(loadSchedulerRuntime({})).toEqual({ cronSecret: null, paymentFallback: false, paymentsEnabled: false, qstash: null, showcaseReset: false });
    expect(loadSchedulerRuntime({ ...QSTASH_ENV, PAYMENT_SCHEDULER_ENABLED: "yes" })).toEqual({ cronSecret: null, paymentFallback: false, paymentsEnabled: false, qstash: null, showcaseReset: false });
    expect(loadSchedulerRuntime({ ...QSTASH_ENV, SHOWCASE_RESET_CRON_ENABLED: "1" }).showcaseReset).toBe(false);
    expect(loadSchedulerRuntime({ ...QSTASH_ENV, PAYMENT_FALLBACK_CRON_ENABLED: "1" }).paymentFallback).toBe(false);
  });

  it("gates the payment fallback independently", () => {
    expect(loadSchedulerRuntime({ CRON_SECRET: SECRET, PAYMENT_FALLBACK_CRON_ENABLED: "true" }))
      .toEqual({ cronSecret: SECRET, paymentFallback: true, paymentsEnabled: false, qstash: null, showcaseReset: false });
    expect(loadSchedulerRuntime({ ...QSTASH_ENV }).paymentFallback).toBe(false);
  });

  it("gates the reset independently from the payment scheduler", () => {
    const resetOnly = loadSchedulerRuntime({ CRON_SECRET: SECRET, SHOWCASE_RESET_CRON_ENABLED: "true" });
    expect(resetOnly).toEqual({ cronSecret: SECRET, paymentFallback: false, paymentsEnabled: false, qstash: null, showcaseReset: true });
    expect(loadSchedulerRuntime({ SHOWCASE_RESET_CRON_ENABLED: "true" })).toMatchObject({ cronSecret: null, showcaseReset: true });
    expect(loadSchedulerRuntime({ ...QSTASH_ENV, SHOWCASE_RESET_CRON_ENABLED: "" }).showcaseReset).toBe(false);
  });

  it("fails closed per capability", () => {
    expect(loadSchedulerRuntime({ ...QSTASH_ENV, CRON_SECRET: "short" }).cronSecret).toBeNull();
    expect(loadSchedulerRuntime({ ...QSTASH_ENV, CRON_SECRET: "short" }).qstash).not.toBeNull();
    expect(loadSchedulerRuntime({ ...QSTASH_ENV, QSTASH_TOKEN: "" }).qstash).toBeNull();
    expect(loadSchedulerRuntime(QSTASH_ENV).cronSecret).toBe(SECRET);
  });
});

describe("SchedulerController.deliver", () => {
  it("returns 404 and never reaches the runner while disabled", async () => {
    const { controller, runner } = build({ runtime: { qstash: null } });
    await expect(controller.deliver("sig", Buffer.from("{}"))).rejects.toBeInstanceOf(NotFoundException);
    expect(runner.deliver).not.toHaveBeenCalled();
  });

  it("forwards the raw body bytes and signature", async () => {
    const { controller, runner } = build();
    await expect(controller.deliver("sig", Buffer.from('{"a": 1}'))).resolves.toEqual({ ok: true, status: "completed" });
    expect(runner.deliver).toHaveBeenCalledWith({ rawBody: '{"a": 1}', signature: "sig" });
  });

  it("treats a non-buffer body as empty", async () => {
    const { controller, runner } = build();
    await controller.deliver("sig", {});
    expect(runner.deliver).toHaveBeenCalledWith({ rawBody: "", signature: "sig" });
  });

  it("maps rejection to 401 and retryable results to 503", async () => {
    await expect(build({ deliver: { ack: false, status: "rejected" } }).controller.deliver("x", Buffer.alloc(0)))
      .rejects.toBeInstanceOf(UnauthorizedException);
    await expect(build({ deliver: { ack: false, reason: "early", status: "retry" } }).controller.deliver("x", Buffer.alloc(0)))
      .rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});

describe("SchedulerController.cron", () => {
  it("is 404 without a configured secret", async () => {
    const { controller, runner } = build({ runtime: { cronSecret: null } });
    await expect(controller.cron(`Bearer ${SECRET}`)).rejects.toBeInstanceOf(NotFoundException);
    expect(runner.recover).not.toHaveBeenCalled();
  });

  it.each([undefined, "", SECRET, `bearer ${SECRET}`, `Bearer ${SECRET}x`, "Bearer wrong"])("rejects credential %p before the database", async (header) => {
    const { controller, runner } = build();
    await expect(controller.cron(header)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(runner.recover).not.toHaveBeenCalled();
  });

  it("runs one bounded recovery pass when authenticated", async () => {
    const { controller, runner } = build();
    await expect(controller.cron(`Bearer ${SECRET}`)).resolves.toEqual({ ok: true, status: "recovered", summary: SUMMARY });
    expect(runner.recover).toHaveBeenCalledTimes(1);
  });

  it("does not touch the database while no handler is registered", async () => {
    const { controller, runner } = build({ handlers: {} });
    await expect(controller.cron(`Bearer ${SECRET}`)).resolves.toMatchObject({ status: "no_handlers" });
    expect(runner.recover).not.toHaveBeenCalled();
  });

  it("never runs the reset while its gate is off, even when recovery runs", async () => {
    const { controller, resetRunner } = build();
    const response = await controller.cron(`Bearer ${SECRET}`);
    expect(resetRunner.runForCron).not.toHaveBeenCalled();
    expect(response).not.toHaveProperty("reset");
  });

  it("runs the reset with an empty registry and without the payment scheduler", async () => {
    const { controller, resetRunner, runner } = build({ handlers: {}, runtime: { qstash: null, showcaseReset: true } });
    await expect(controller.cron(`Bearer ${SECRET}`)).resolves.toEqual({ ok: true, reset: RESET_RESULT, status: "no_handlers" });
    expect(resetRunner.runForCron).toHaveBeenCalledTimes(1);
    expect(resetRunner.runForCron).toHaveBeenCalledWith(expect.any(Date));
    expect(runner.recover).not.toHaveBeenCalled();
  });

  it("never runs the fallback while its gate is off", async () => {
    const { controller, fallbackRunner } = build();
    expect(await controller.cron(`Bearer ${SECRET}`)).not.toHaveProperty("fallback");
    expect(fallbackRunner.run).not.toHaveBeenCalled();
  });

  it("runs the fallback with an empty registry, reporting safe backlog counts", async () => {
    const { controller, fallbackRunner, runner } = build({ handlers: {}, runtime: { paymentFallback: true, qstash: null } });
    await expect(controller.cron(`Bearer ${SECRET}`)).resolves.toEqual({ fallback: FALLBACK_RESULT, ok: true, status: "no_handlers" });
    expect(fallbackRunner.run).toHaveBeenCalledTimes(1);
    expect(runner.recover).not.toHaveBeenCalled();
  });

  it("runs reset first and still gives every fallback domain a claim after slow reset and recovery", async () => {
    jest.useFakeTimers();
    try {
      const { controller, fallbackRunner, resetRunner, runner } = build({ runtime: { paymentFallback: true, showcaseReset: true } });
      const start = performance.now();
      resetRunner.runForCron.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 12_000));
        return { report: RESET_REPORT };
      });
      runner.recover.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 20_000));
        return SUMMARY;
      });

      // Worst case: inbox and financial each use their whole work margin before pending gets its turn.
      const slow = (ms: number) => async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, ms));
        return "applied" as const;
      };
      const inbox = { processDueOne: jest.fn().mockResolvedValue(null).mockImplementationOnce(slow(INBOX_WORK_MARGIN_MS)) };
      const reconciliation = {
        reconcileFinancialDueOne: jest.fn().mockResolvedValue(null).mockImplementationOnce(slow(FINANCIAL_WORK_MARGIN_MS)),
        reconcileUnresolvedDueOne: jest.fn().mockResolvedValue(null).mockImplementationOnce(slow(0)),
      };
      const service = new PaymentCronFallbackService(
        inbox as unknown as PaymentNotificationProcessorService, reconciliation as unknown as PaymentReconciliationService,
      );
      fallbackRunner.run.mockImplementationOnce((stopAt: number) => service.run(stopAt));

      const result = controller.cron(`Bearer ${SECRET}`);
      expect(resetRunner.runForCron).toHaveBeenCalledTimes(1);
      expect(runner.recover).not.toHaveBeenCalled();
      expect(fallbackRunner.run).not.toHaveBeenCalled();
      await jest.runAllTimersAsync();
      await expect(result).resolves.toMatchObject({
        fallback: { financial: { processed: 1 }, inbox: { processed: 1 }, pending: { processed: 1 } },
        reset: RESET_RESULT,
        status: "recovered",
      });
      expect(fallbackRunner.run).toHaveBeenCalledWith(start + 32_000 + PAYMENT_CRON_WORK_BUDGET_MS);
      expect(performance.now() - start).toBeLessThan(PAYMENT_CRON_TOTAL_BUDGET_MS);
    } finally {
      jest.useRealTimers();
    }
  });

  it("never extends the fallback past the invocation budget", async () => {
    jest.useFakeTimers();
    try {
      const { controller, fallbackRunner, runner } = build({ runtime: { paymentFallback: true } });
      const start = performance.now();
      runner.recover.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 200_000));
        return SUMMARY;
      });
      const result = controller.cron(`Bearer ${SECRET}`);
      await jest.runAllTimersAsync();
      await result;
      expect(fallbackRunner.run).toHaveBeenCalledWith(start + PAYMENT_CRON_TOTAL_BUDGET_MS);
    } finally {
      jest.useRealTimers();
    }
  });

  it("warns with fallback counts when rows remain unresolved or scheduled to retry", async () => {
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    try {
      const fallback = {
        financial: { ...DOMAIN_OK, failures: 1, needsContinuation: true, unresolved: 1 },
        inbox: { ...DOMAIN_OK, needsContinuation: true, retries: 1 },
        pending: DOMAIN_OK,
      };
      const { controller } = build({ fallback, runtime: { paymentFallback: true } });
      await expect(controller.cron(`Bearer ${SECRET}`)).resolves.toMatchObject({ fallback, ok: true });
      expect(warn).toHaveBeenCalledWith(JSON.stringify({ event: "payment_cron_fallback_finished", ...fallback }));
    } finally {
      warn.mockRestore();
    }
  });

  it("authenticates before the fallback", async () => {
    const { controller, fallbackRunner } = build({ runtime: { paymentFallback: true } });
    await expect(controller.cron("Bearer nope")).rejects.toBeInstanceOf(UnauthorizedException);
    expect(fallbackRunner.run).not.toHaveBeenCalled();
  });

  it("isolates fallback failures from recovery and reset", async () => {
    const error = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    try {
      const partial = { ...FALLBACK_RESULT, inbox: { ...DOMAIN_OK, failed: true, processed: 0 } };
      const failed = build({ fallback: partial, runtime: { paymentFallback: true, showcaseReset: true } });
      await expect(failed.controller.cron(`Bearer ${SECRET}`)).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(failed.runner.recover).toHaveBeenCalledTimes(1);
      expect(failed.resetRunner.runForCron).toHaveBeenCalledTimes(1);

      const thrown = build({ runtime: { paymentFallback: true, showcaseReset: true } });
      thrown.fallbackRunner.run.mockRejectedValueOnce(new Error("visitor@example.test"));
      await expect(thrown.controller.cron(`Bearer ${SECRET}`)).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(thrown.resetRunner.runForCron).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(error.mock.calls)).not.toContain("visitor@example.test");

      const recoveryDown = build({ runtime: { paymentFallback: true } });
      recoveryDown.runner.recover.mockRejectedValueOnce(new Error("db down"));
      await expect(recoveryDown.controller.cron(`Bearer ${SECRET}`)).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(recoveryDown.fallbackRunner.run).toHaveBeenCalledTimes(1);
    } finally {
      error.mockRestore();
    }
  });

  it("authenticates before the reset", async () => {
    const { controller, resetRunner } = build({ runtime: { showcaseReset: true } });
    await expect(controller.cron("Bearer nope")).rejects.toBeInstanceOf(UnauthorizedException);
    expect(resetRunner.runForCron).not.toHaveBeenCalled();
  });

  it("isolates reset and recovery failures from each other", async () => {
    const failedReset = build({ runtime: { showcaseReset: true }, reset: { exitCode: 1, report: { ...RESET_REPORT, failureCategory: "restoration_failed", outcome: "failed" } } });
    await expect(failedReset.controller.cron(`Bearer ${SECRET}`)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(failedReset.runner.recover).toHaveBeenCalledTimes(1);

    const failedRecovery = build({ runtime: { showcaseReset: true } });
    failedRecovery.runner.recover.mockRejectedValueOnce(new Error("db down"));
    await expect(failedRecovery.controller.cron(`Bearer ${SECRET}`)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(failedRecovery.resetRunner.runForCron).toHaveBeenCalledTimes(1);

    const thrown = build({ runtime: { showcaseReset: true } });
    thrown.resetRunner.runForCron.mockRejectedValueOnce(new Error("boom"));
    await expect(thrown.controller.cron(`Bearer ${SECRET}`)).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(thrown.controller.cron(`Bearer ${SECRET}`)).resolves.toMatchObject({ reset: { outcome: "succeeded" } });
  });

  it.each(["mutex_held", "already_completed"])("reports %s as a sanitized, non-error skip", async (failureCategory) => {
    const log = jest.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    const report = { ...RESET_REPORT, failureCategory, families: [], outcome: "skipped" };
    try {
      const { controller } = build({ runtime: { showcaseReset: true }, reset: { report } });
      await expect(controller.cron(`Bearer ${SECRET}`)).resolves.toMatchObject({ reset: { failureCategory, outcome: "skipped" } });
      expect(log).toHaveBeenCalledWith(JSON.stringify({ event: "showcase_reset_finished", ...report }));
    } finally {
      log.mockRestore();
    }
  });

  it("logs family counts on success and failure, and never logs an unexpected error's private details", async () => {
    const log = jest.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    const error = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    try {
      const { controller, resetRunner } = build({ runtime: { showcaseReset: true } });
      await controller.cron(`Bearer ${SECRET}`);
      expect(log).toHaveBeenCalledWith(JSON.stringify({ event: "showcase_reset_finished", ...RESET_REPORT }));

      const failed = { ...RESET_REPORT, outcome: "failed", failureCategory: "restoration_failed" };
      resetRunner.runForCron.mockResolvedValueOnce({ report: failed });
      await expect(controller.cron(`Bearer ${SECRET}`)).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(error).toHaveBeenCalledWith(JSON.stringify({ event: "showcase_reset_finished", ...failed }));

      resetRunner.runForCron.mockRejectedValueOnce(new Error("visitor@example.test token=private"));
      await expect(controller.cron(`Bearer ${SECRET}`)).rejects.toBeInstanceOf(ServiceUnavailableException);
      const message: unknown = error.mock.calls[1]?.[0];
      if (typeof message !== "string") throw new Error("Expected a structured reset log.");
      expect(JSON.parse(message)).toMatchObject({ failureCategory: "unexpected", families: [], outcome: "failed" });
      expect(message).not.toMatch(/visitor@example\.test|token=private/);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });

  it("does not overlap passes and reports failures as 503", async () => {
    const { controller, runner } = build();
    let finish: (value: unknown) => void = () => undefined;
    runner.recover.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const first = controller.cron(`Bearer ${SECRET}`);
    await expect(controller.cron(`Bearer ${SECRET}`)).resolves.toMatchObject({ status: "in_progress" });
    finish(SUMMARY);
    await first;

    runner.recover.mockRejectedValueOnce(new Error("db down"));
    await expect(controller.cron(`Bearer ${SECRET}`)).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(controller.cron(`Bearer ${SECRET}`)).resolves.toMatchObject({ status: "recovered" });
  });
});

@Controller("scheduler-test-json")
class JsonProbeController {
  @Post()
  echo(@Body() body: unknown): unknown {
    return body;
  }
}

function signDelivery(body: string): string {
  const nowSeconds = Math.floor(Date.now() / 1_000);
  const header = Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    body: createHash("sha256").update(body).digest("base64url"),
    exp: nowSeconds + 60,
    iss: "Upstash",
    nbf: nowSeconds - 1,
    sub: QSTASH_ENV.PAYMENT_SCHEDULER_CONSUMER_URL,
  })).toString("base64url");
  const input = `${header}.${payload}`;
  return `${input}.${createHmac("sha256", QSTASH_ENV.QSTASH_CURRENT_SIGNING_KEY).update(input).digest("base64url")}`;
}

describe("SchedulerController HTTP wiring", () => {
  it("verifies the exact bytes at the real route without invoking a broker or database", async () => {
    const config = loadAppConfig({
      ADMIN_GATE_SIGNING_SECRET: SECRET,
      DATABASE_URL: "postgresql://fixture:fixture@localhost:5432/unused",
      JWT_ACCESS_SECRET: SECRET,
      JWT_REFRESH_SECRET: SECRET,
      NODE_ENV: "test",
    });
    const repository = { claim: jest.fn().mockResolvedValue(null), inspect: jest.fn().mockResolvedValue("stale") };
    const fixture = Test.createTestingModule({
      controllers: [JsonProbeController],
      imports: [
        ConfigModule.forRoot({ ignoreEnvFile: true, isGlobal: true, load: [() => config], skipProcessEnv: true }),
        ScheduleModule.forRoot(),
        PrismaModule,
        PaymentsModule,
      ],
    })
      .overrideProvider(PrismaService).useValue({})
      .overrideProvider(ScheduledWorkRepository).useValue(repository)
      .overrideProvider(SCHEDULER_RUNTIME).useValue(loadSchedulerRuntime(QSTASH_ENV))
      // Transport test: keep the database untouched by recovery regardless of the domain handlers.
      .overrideProvider(SCHEDULED_WORK_HANDLERS).useValue({});
    const app = (await fixture.compile()).createNestApplication({ bodyParser: false, logger: false });
    const request = globalThis.fetch;
    const outboundFetch = jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("External HTTP disabled for this test"));

    try {
      configureHttpApplication(app, config);
      await app.listen(0, "127.0.0.1");
      const origin = await app.getUrl();
      const identity = { generation: 1, id: "abcDEF0123456789_-xyz", kind: "expire" };
      const raw = `{ "v": 1,\n  "id": "${identity.id}", "kind": "expire", "generation": 1 }`;
      const headers = { "content-type": "application/json", "upstash-signature": signDelivery(raw) };
      const deliver = (body: string) =>
        request(`${origin}/api/v1/internal/scheduler/qstash`, { body, headers, method: "POST" });

      const accepted = await deliver(raw);
      expect(accepted.status).toBe(200);
      await expect(accepted.json()).resolves.toEqual({ ok: true, status: "stale" });
      expect(repository.claim).toHaveBeenCalledWith(identity);
      expect(repository.inspect).toHaveBeenCalledWith(identity);

      expect((await deliver(`${raw} `)).status).toBe(401);
      expect((await deliver("x".repeat(QSTASH_MAX_BODY_BYTES + 1))).status).toBe(413);

      const cron = await request(`${origin}/api/v1/internal/scheduler/cron`, {
        headers: { authorization: `Bearer ${SECRET}` },
      });
      expect(cron.status).toBe(200);
      await expect(cron.json()).resolves.toEqual({ ok: true, status: "no_handlers" });
      expect(repository.claim).toHaveBeenCalledTimes(1);
      expect(repository.inspect).toHaveBeenCalledTimes(1);
      expect(outboundFetch).not.toHaveBeenCalled();

      const other = await request(`${origin}/api/v1/scheduler-test-json`, {
        body: raw, headers: { "content-type": "application/json" }, method: "POST",
      });
      expect(other.status).toBe(201);
      await expect(other.json()).resolves.toEqual({ ...identity, v: 1 });
    } finally {
      outboundFetch.mockRestore();
      await app.close();
    }
  });
});
