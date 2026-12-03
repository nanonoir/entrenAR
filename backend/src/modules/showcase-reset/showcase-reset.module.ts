import { Module } from "@nestjs/common";

import { InventoryModule } from "../inventory/inventory.module";
import type { FixtureRestorer } from "./fixtures/fixture-restorer";
import { CatalogFixtureRestorer } from "./restorers/catalog-fixture-restorer";
import { CheckoutPrerequisitesFixtureRestorer } from "./restorers/checkout-prerequisites-fixture-restorer";
import { CommerceFixtureRestorer } from "./restorers/commerce-fixture-restorer";
import { OrderDependentCrmFixtureRestorer } from "./restorers/order-dependent-crm-fixture-restorer";
import { SHOWCASE_RESET_PROFILE, resolveShowcaseResetProfile } from "./showcase-reset.profile";
import { ShowcaseResetRunMutex } from "./showcase-reset.run-mutex";
import { SHOWCASE_RESET_ENVIRONMENT, SHOWCASE_RESET_RESTORERS, ShowcaseResetService } from "./showcase-reset.service";

@Module({
  exports: [ShowcaseResetService],
  imports: [InventoryModule],
  providers: [
    ShowcaseResetRunMutex,
    ShowcaseResetService,
    { provide: SHOWCASE_RESET_ENVIRONMENT, useFactory: () => process.env },
    {
      provide: SHOWCASE_RESET_RESTORERS,
      // Legacy fixture writers exist only for provably non-hosted development/test runtimes; hosted,
      // production and ambiguous configurations receive none (fail closed).
      useFactory: (environment: NodeJS.ProcessEnv): readonly FixtureRestorer[] =>
        resolveShowcaseResetProfile(environment) === SHOWCASE_RESET_PROFILE.LEGACY
          ? [
              new CatalogFixtureRestorer(),
              new CommerceFixtureRestorer(),
              new CheckoutPrerequisitesFixtureRestorer(),
              new OrderDependentCrmFixtureRestorer(),
            ]
          : [],
      inject: [SHOWCASE_RESET_ENVIRONMENT],
    },
  ],
})
export class ShowcaseResetModule {}
