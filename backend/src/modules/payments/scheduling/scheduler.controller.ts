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
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";

import { Public } from "../../../common/auth/public.decorator";
import { ERROR_CODE } from "../../../common/errors/api-error.response";
import { SHOWCASE_RESET_FAILURE_CATEGORY, SHOWCASE_RESET_OUTCOME, ShowcaseResetReport, type ShowcaseResetReportOutput } from "../../showcase-reset/showcase-reset.report";
import { PAYMENT_CRON_TOTAL_BUDGET_MS, PAYMENT_CRON_WORK_BUDGET_MS, emptyFallbackDomainResult, type PaymentCronFallbackResult, type PaymentCronFallbackRunner } from "./payment-cron-fallback.service";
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

export const SHOWCASE_RESET_RUNNER = Symbol("SHOWCASE_RESET_RUNNER");
export const PAYMENT_FALLBACK_RUNNER = Symbol("PAYMENT_FALLBACK_RUNNER");

export type ScheduledWorkHandlers = Partial<Record<ScheduledInvocationKind, ScheduledWorkHandler>>;

/** Cron-only port; the manual command uses the service's separate entry point. */
export interface ShowcaseResetRunner {
  runForCron(invokedAt: Date): Promise<{ report: ShowcaseResetReportOutput }>;
}

export interface CronResetResult {
  durationMs?: number;
  failureCategory?: string;
  outcome: string;
  runId?: string;
}

export interface CronResponse {
  ok: true;
  fallback?: PaymentCronFallbackResult;
  reset?: CronResetResult;
  status: string;
  summary?: RecoverySummary;
}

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
    @Inject(SHOWCASE_RESET_RUNNER) private readonly resetRunner: ShowcaseResetRunner,
    @Inject(PAYMENT_FALLBACK_RUNNER) private readonly fallbackRunner: PaymentCronFallbackRunner,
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

  /**
   * One daily invocation drives two independent capabilities: bounded payment recovery (needs the payment
   * scheduler gate plus a registered handler) and the showcase reset (needs its own explicit gate). A failure
   * or absence of one never prevents or masks the other.
   */
  @Get(SCHEDULER_CRON_ROUTE)
  async cron(@Headers("authorization") authorization: unknown): Promise<CronResponse> {
    const invocationStopAt = performance.now() + PAYMENT_CRON_TOTAL_BUDGET_MS;
    const secret = this.runtime.cronSecret;
    if (!secret) throw this.notFound();
    if (typeof authorization !== "string" || !timingSafeEqual(digest(authorization), digest(`Bearer ${secret}`))) {
      throw new UnauthorizedException({ code: ERROR_CODE.UNAUTHORIZED, message: "Invalid credentials.", ok: false });
    }

    const invokedAt = new Date();
    // Give reset first use of the invocation; payment delays must not consume its slot.
    const reset = this.runtime.showcaseReset ? await this.runReset(invokedAt) : undefined;
    const recovery = await this.runRecovery();
    const fallback = this.runtime.paymentFallback
      ? await this.runFallback(Math.min(performance.now() + PAYMENT_CRON_WORK_BUDGET_MS, invocationStopAt))
      : undefined;
    if (recovery.failed || reset?.failed || fallback?.failed) throw this.unavailable();
    return {
      ok: true,
      status: recovery.status,
      ...(fallback ? { fallback: fallback.result } : {}),
      ...(recovery.summary ? { summary: recovery.summary } : {}),
      ...(reset ? { reset: reset.result } : {}),
    };
  }

  private async runRecovery(): Promise<{ status: string; summary?: RecoverySummary; failed?: true }> {
    // Without handlers a claim could only be abandoned; keep the database untouched until a domain registers one.
    if (!this.runtime.qstash || Object.keys(this.handlers).length === 0) return { status: "no_handlers" };
    if (this.recovery) return { status: "in_progress" };

    const pass = this.runner.recover();
    this.recovery = pass;
    try {
      return { status: "recovered", summary: await pass };
    } catch {
      this.logger.error(JSON.stringify({ event: "scheduler_recovery_failed" }));
      return { failed: true, status: "failed" };
    } finally {
      this.recovery = null;
    }
  }

  private async runFallback(stopAt: number): Promise<{ result: PaymentCronFallbackResult; failed?: true }> {
    let result: PaymentCronFallbackResult;
    try {
      result = await this.fallbackRunner.run(stopAt);
    } catch {
      const failed = { ...emptyFallbackDomainResult(), failed: true, needsContinuation: true };
      result = { financial: failed, inbox: failed, pending: failed };
    }
    const domains = [result.inbox, result.financial, result.pending];
    const failed = domains.some((domain) => domain.failed);
    const entry = JSON.stringify({ event: "payment_cron_fallback_finished", ...result });
    if (failed) this.logger.error(entry);
    else if (domains.some((domain) => domain.needsContinuation)) this.logger.warn(entry);
    else this.logger.log(entry);
    return { result, ...(failed ? { failed: true as const } : {}) };
  }

  private async runReset(invokedAt: Date): Promise<{ result: CronResetResult; failed?: true }> {
    const fallback = new ShowcaseResetReport(randomUUID(), invokedAt.toISOString().slice(0, 10));
    let report: ShowcaseResetReportOutput;
    try {
      ({ report } = await this.resetRunner.runForCron(invokedAt));
    } catch {
      report = fallback.complete(SHOWCASE_RESET_OUTCOME.FAILED, SHOWCASE_RESET_FAILURE_CATEGORY.UNEXPECTED);
    }
    const entry = JSON.stringify({ event: "showcase_reset_finished", ...report });
    const result: CronResetResult = {
      durationMs: report.durationMs,
      ...(report.failureCategory === undefined ? {} : { failureCategory: report.failureCategory }),
      outcome: report.outcome,
      runId: report.runId,
    };
    if (report.outcome === SHOWCASE_RESET_OUTCOME.FAILED) {
      this.logger.error(entry);
      return { failed: true, result };
    }
    this.logger.log(entry);
    return { result };
  }

  private notFound(): NotFoundException {
    return new NotFoundException({ code: ERROR_CODE.NOT_FOUND, message: "Not found.", ok: false });
  }

  private unavailable(): ServiceUnavailableException {
    return new ServiceUnavailableException({ code: ERROR_CODE.SERVICE_UNAVAILABLE, message: "Try again later.", ok: false });
  }
}
