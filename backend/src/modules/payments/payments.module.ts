import { Module } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";

import type { AppConfig } from "../../config/app.config";
import { InventoryModule } from "../inventory/inventory.module";
import { MercadoPagoHttpOrdersAdapter } from "./mercadopago/mercadopago-orders.http-adapter";
import { MERCADOPAGO_ORDERS_PORT } from "./mercadopago/mercadopago-orders.port";
import { MercadoPagoWebhookController } from "./mercadopago/mercadopago-webhook.controller";
import { PaymentAttentionService } from "./payment-attention.service";
import { PaymentNotificationProcessorService } from "./payment-notification-processor.service";
import { PaymentReconciliationService } from "./payment-reconciliation.service";
import { PaymentWorkersService } from "./payment-workers.service";
import { PaymentNotificationService } from "./payment-notification.service";
import { PaymentCircuitService } from "./payment-circuit.service";
import { PaymentDispatchService } from "./payment-dispatch.service";
import { PaymentReducerService } from "./payment-reducer.service";
import { PaymentUnknownResolutionService } from "./payment-unknown-resolution.service";
import { PaymentRetryService } from "./payment-retry.service";
import { PaymentStatusService } from "./payment-status.service";
import { PaymentsController } from "./payments.controller";
import { PaymentsRepository } from "./payments.repository";
import { PaymentsTransaction } from "./payments-transaction";
import { PaymentExpiryHandler, PaymentReconcileHandler } from "./scheduling/payment-scheduled-work.handlers";
import { PaymentExpiryScheduling } from "./scheduling/payment-expiry-scheduling";
import { ScheduledWorkRepository } from "./scheduling/scheduled-work.repository";
import { ScheduledWorkRunner } from "./scheduling/scheduled-work.runner";
import { PaymentSchedulingAdmission, paymentAdmissionMode } from "./scheduling/payment-scheduling-admission";
import { loadSchedulerRuntime, type SchedulerRuntime } from "./scheduling/scheduler.config";
import { PaymentCronFallbackService } from "./scheduling/payment-cron-fallback.service";
import { PAYMENT_FALLBACK_RUNNER, SCHEDULED_WORK_HANDLERS, SCHEDULER_RUNTIME, SHOWCASE_RESET_RUNNER, SchedulerController, type ScheduledWorkHandlers } from "./scheduling/scheduler.controller";
import { ShowcaseResetModule } from "../showcase-reset/showcase-reset.module";
import { ShowcaseResetService } from "../showcase-reset/showcase-reset.service";

@Module({
  controllers: [PaymentsController, MercadoPagoWebhookController, SchedulerController],
  exports: [
    MERCADOPAGO_ORDERS_PORT,
    PaymentCircuitService,
    PaymentDispatchService,
    PaymentNotificationProcessorService,
    PaymentReducerService,
    PaymentSchedulingAdmission,
    PaymentStatusService,
    PaymentUnknownResolutionService,
  ],
  imports: [InventoryModule, ShowcaseResetModule],
  providers: [
    { provide: MERCADOPAGO_ORDERS_PORT, useClass: MercadoPagoHttpOrdersAdapter },
    PaymentCircuitService,
    PaymentDispatchService,
    PaymentAttentionService,
    PaymentNotificationProcessorService,
    PaymentNotificationService,
    PaymentReconciliationService,
    PaymentReducerService,
    PaymentRetryService,
    PaymentStatusService,
    PaymentUnknownResolutionService,
    PaymentWorkersService,
    PaymentsRepository,
    PaymentsTransaction,
    ScheduledWorkRepository,
    { provide: SCHEDULER_RUNTIME, useFactory: () => loadSchedulerRuntime(process.env) },
    {
      inject: [ScheduledWorkRepository, SCHEDULER_RUNTIME],
      provide: PaymentExpiryScheduling,
      useFactory: (repository: ScheduledWorkRepository, runtime: SchedulerRuntime) =>
        new PaymentExpiryScheduling(repository, runtime.qstash),
    },
    // Expire/reconcile handlers only run once the scheduler is configured (QStash config present). Reset has its own cron gate.
    {
      inject: [PaymentReconciliationService, PaymentsRepository, PaymentExpiryScheduling],
      provide: SCHEDULED_WORK_HANDLERS,
      useFactory: (reconciliation: PaymentReconciliationService, repository: PaymentsRepository, expiry: PaymentExpiryScheduling): ScheduledWorkHandlers => ({
        expire: new PaymentExpiryHandler(reconciliation, repository),
        reconcile: new PaymentReconcileHandler(reconciliation, repository, expiry),
      }),
    },
    // The daily cron reaches the reset only through this port; it runs solely behind SHOWCASE_RESET_CRON_ENABLED.
    { provide: SHOWCASE_RESET_RUNNER, useExisting: ShowcaseResetService },
    // Bounded daily inbox + financial sweep; reached only behind PAYMENT_FALLBACK_CRON_ENABLED.
    PaymentCronFallbackService,
    { provide: PAYMENT_FALLBACK_RUNNER, useExisting: PaymentCronFallbackService },
    {
      inject: [ScheduledWorkRepository, SCHEDULER_RUNTIME, SCHEDULED_WORK_HANDLERS],
      provide: ScheduledWorkRunner,
      useFactory: (repository: ScheduledWorkRepository, runtime: SchedulerRuntime, handlers: ScheduledWorkHandlers) =>
        new ScheduledWorkRunner({ config: runtime.qstash, handlers, repository }),
    },
    {
      inject: [ScheduledWorkRepository, ScheduledWorkRunner, SCHEDULER_RUNTIME, SCHEDULED_WORK_HANDLERS, ConfigService],
      provide: PaymentSchedulingAdmission,
      useFactory: (
        store: ScheduledWorkRepository, publisher: ScheduledWorkRunner, runtime: SchedulerRuntime,
        handlers: ScheduledWorkHandlers, config: ConfigService<AppConfig, true>,
      ) => new PaymentSchedulingAdmission({
        mode: paymentAdmissionMode(runtime, config.get("paymentWorkersEnabled", { infer: true }) === true,
          Boolean(handlers.reconcile && handlers.expire)),
        publisher,
        store,
      }),
    },
  ],
})
export class PaymentsModule {}
