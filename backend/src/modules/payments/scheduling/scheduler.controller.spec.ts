import { Body, Controller, NotFoundException, Post, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { ScheduleModule } from "@nestjs/schedule";
import { Test } from "@nestjs/testing";
import { createHash, createHmac } from "node:crypto";

import { configureHttpApplication } from "../../../app.setup";
import { PrismaModule } from "../../../common/prisma/prisma.module";
import { PrismaService } from "../../../common/prisma/prisma.service";
import { loadAppConfig } from "../../../config/app.config";
import { PaymentsModule } from "../payments.module";
import { QSTASH_MAX_BODY_BYTES } from "./qstash.verifier";
import { ScheduledWorkRepository } from "./scheduled-work.repository";
import type { ScheduledWorkRunner } from "./scheduled-work.runner";
import { loadSchedulerRuntime, type SchedulerRuntime } from "./scheduler.config";
import { SCHEDULER_RUNTIME, SchedulerController, type ScheduledWorkHandlers } from "./scheduler.controller";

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

function build(options: { runtime?: Partial<SchedulerRuntime>; handlers?: ScheduledWorkHandlers; deliver?: unknown; recover?: unknown } = {}) {
  const runtime = loadSchedulerRuntime(QSTASH_ENV);
  const runner = {
    deliver: jest.fn().mockResolvedValue(options.deliver ?? { ack: true, status: "completed" }),
    recover: jest.fn().mockImplementation(() => Promise.resolve(options.recover ?? SUMMARY)),
  };
  const handlers = options.handlers ?? { expire: { handle: jest.fn() } };
  const controller = new SchedulerController(runner as unknown as ScheduledWorkRunner, { ...runtime, ...options.runtime }, handlers);
  return { controller, runner };
}

describe("loadSchedulerRuntime", () => {
  it("is disabled by default and unless explicitly true", () => {
    expect(loadSchedulerRuntime({})).toEqual({ cronSecret: null, qstash: null });
    expect(loadSchedulerRuntime({ ...QSTASH_ENV, PAYMENT_SCHEDULER_ENABLED: "yes" })).toEqual({ cronSecret: null, qstash: null });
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
      .overrideProvider(SCHEDULER_RUNTIME).useValue(loadSchedulerRuntime(QSTASH_ENV));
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
