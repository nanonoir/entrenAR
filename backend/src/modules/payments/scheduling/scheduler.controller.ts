import {
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Logger,
  NotFoundException,
  Post,
  ServiceUnavailableException,
  UnauthorizedException,
  Body,
} from "@nestjs/common";
import { ApiExcludeController } from "@nestjs/swagger";
import { SkipThrottle } from "@nestjs/throttler";
import { createHash, timingSafeEqual } from "node:crypto";

import { Public } from "../../../common/auth/public.decorator";
import { ERROR_CODE } from "../../../common/errors/api-error.response";
import type { SchedulerRuntime } from "./scheduler.config";
import {
  SCHEDULER_CONTROLLER_PATH,
  SCHEDULER_CRON_ROUTE,
  SCHEDULER_QSTASH_ROUTE,
} from "./scheduler.routes";
import { ScheduledWorkRunner, type RecoverySummary, type ScheduledWorkHandler } from "./scheduled-work.runner";
import type { ScheduledInvocationKind } from "./qstash.publisher";

export const SCHEDULER_RUNTIME = Symbol("SCHEDULER_RUNTIME");
export const SCHEDULED_WORK_HANDLERS = Symbol("SCHEDULED_WORK_HANDLERS");

export type ScheduledWorkHandlers = Partial<Record<ScheduledInvocationKind, ScheduledWorkHandler>>;

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Transport only. Authentication happens before any database access: QStash deliveries are verified by the
 * runner against the raw body, the cron route by a constant-time bearer comparison. Business effects live in
 * kind-specific handlers registered under SCHEDULED_WORK_HANDLERS.
 */
@ApiExcludeController()
@Controller(SCHEDULER_CONTROLLER_PATH)
@Public()
@SkipThrottle()
export class SchedulerController {
  private readonly logger = new Logger(SchedulerController.name);
  private recovery: Promise<RecoverySummary> | null = null;

  constructor(
    private readonly runner: ScheduledWorkRunner,
    @Inject(SCHEDULER_RUNTIME) private readonly runtime: SchedulerRuntime,
    @Inject(SCHEDULED_WORK_HANDLERS) private readonly handlers: ScheduledWorkHandlers,
  ) {}

  @Post(SCHEDULER_QSTASH_ROUTE)
  @HttpCode(HttpStatus.OK)
  async deliver(
    @Headers("upstash-signature") signature: unknown,
    // Raw Buffer, set by the byte-exact parser mounted for this path in configureHttpApplication.
    @Body() body: unknown,
  ): Promise<{ ok: true; status: string }> {
    if (!this.runtime.qstash) throw this.notFound();
    const rawBody = Buffer.isBuffer(body) ? body.toString("utf8") : "";
    const result = await this.runner.deliver({ rawBody, signature });
    if (result.ack) return { ok: true, status: result.status };
    if (result.status === "rejected") {
      this.logger.warn(JSON.stringify({ event: "scheduler_delivery_rejected" }));
      throw new UnauthorizedException({ code: ERROR_CODE.UNAUTHORIZED, message: "Invalid delivery.", ok: false });
    }
    // Non-2xx makes the broker redeliver within its bounded retries.
    this.logger.warn(JSON.stringify({ event: "scheduler_delivery_retry", reason: result.reason }));
    throw this.unavailable();
  }

  @Get(SCHEDULER_CRON_ROUTE)
  async cron(@Headers("authorization") authorization: unknown): Promise<{ ok: true; status: string; summary?: RecoverySummary }> {
    const secret = this.runtime.cronSecret;
    if (!secret) throw this.notFound();
    if (typeof authorization !== "string" || !timingSafeEqual(digest(authorization), digest(`Bearer ${secret}`))) {
      throw new UnauthorizedException({ code: ERROR_CODE.UNAUTHORIZED, message: "Invalid credentials.", ok: false });
    }
    // Without handlers a claim could only be abandoned; keep the database untouched until a domain registers one.
    if (!this.runtime.qstash || Object.keys(this.handlers).length === 0) return { ok: true, status: "no_handlers" };
    if (this.recovery) return { ok: true, status: "in_progress" };

    const pass = this.runner.recover();
    this.recovery = pass;
    try {
      return { ok: true, status: "recovered", summary: await pass };
    } catch {
      this.logger.error(JSON.stringify({ event: "scheduler_recovery_failed" }));
      throw this.unavailable();
    } finally {
      this.recovery = null;
    }
  }

  private notFound(): NotFoundException {
    return new NotFoundException({ code: ERROR_CODE.NOT_FOUND, message: "Not found.", ok: false });
  }

  private unavailable(): ServiceUnavailableException {
    return new ServiceUnavailableException({ code: ERROR_CODE.SERVICE_UNAVAILABLE, message: "Try again later.", ok: false });
  }
}
