import { PAYMENT_SUBMISSION_STALLED_MS } from "../payment-reconcile.cadence";
import type { ScheduleRequest } from "./scheduled-work.repository";

/**
 * Delay of the first durable wake-up of a new payment attempt. It must exceed the admission lead
 * (SCHEDULED_WORK_ADMISSION_MIN_LEAD_MS) with room for the broker round trip; the reconcile handler then follows the
 * persisted cadence by itself.
 */
export const PAYMENT_ATTEMPT_FIRST_WAKE_MS = PAYMENT_SUBMISSION_STALLED_MS;

/** Reconcile obligation of an attempt, keyed by the attempt id that the business transaction will create. */
export function attemptWakeRequest(attemptId: string, nowMs: number = Date.now()): ScheduleRequest {
  return { deadline: new Date(nowMs + PAYMENT_ATTEMPT_FIRST_WAKE_MS), kind: "reconcile", subjectKey: attemptId };
}
