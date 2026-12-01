import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from "@nestjs/core";
import { Module } from "@nestjs/common";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { ScheduleModule } from "@nestjs/schedule";
import { ThrottlerGuard, ThrottlerModule } from "@nestjs/throttler";

import { AppConfig, validateEnvironment } from "./config/app.config";
import { readCrmAdminIdentity } from "./common/auth/demo-access";
import { JwtAuthenticationGuard } from "./common/auth/jwt-authentication.guard";
import { HttpExceptionFilter } from "./common/filters/http-exception.filter";
import { DemoAccessGuard } from "./common/guards/demo-access.guard";
import { RolesGuard } from "./common/guards/roles.guard";
import { LoggingInterceptor } from "./common/interceptors/logging.interceptor";
import { PrismaModule } from "./common/prisma/prisma.module";
import { AuthModule } from "./modules/auth/auth.module";
import { AccountModule } from "./modules/account/account.module";
import { AbandonedCartsModule } from "./modules/abandoned-carts/abandoned-carts.module";
import { CatalogModule } from "./modules/catalog/catalog.module";
import { CatalogImportModule } from "./modules/catalog-import/catalog-import.module";
import { CatalogScraperModule } from "./modules/catalog-scraper/catalog-scraper.module";
import { CommerceModule } from "./modules/commerce/commerce.module";
import { HealthModule } from "./modules/health/health.module";
import { InventoryModule } from "./modules/inventory/inventory.module";
import { PaymentsModule } from "./modules/payments/payments.module";
import { WishlistModule } from "./modules/wishlist/wishlist.module";
import { CheckoutModule } from "./modules/checkout/checkout.module";
import { CustomersModule } from "./modules/customers/customers.module";
import { PurchaseOrdersModule } from "./modules/purchase-orders/purchase-orders.module";
import { SalesModule } from "./modules/sales/sales.module";
import { StatisticsModule } from "./modules/statistics/statistics.module";
import { SuppliersModule } from "./modules/suppliers/suppliers.module";
import { ShowcaseResetModule } from "./modules/showcase-reset/showcase-reset.module";

@Module({
  imports: [
    ConfigModule.forRoot({
      cache: true,
      isGlobal: true,
      validate: (environment) => ({
        ...validateEnvironment(environment),
        crmAdminIdentity: readCrmAdminIdentity(environment),
      }),
    }),
    ThrottlerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (configService: ConfigService<AppConfig, true>) => [
        {
          limit: configService.getOrThrow("throttleLimit", { infer: true }),
          ttl: configService.getOrThrow("throttleTtlSeconds", { infer: true }) * 1_000,
        },
      ],
    }),
    ScheduleModule.forRoot(),
    PrismaModule,
    AuthModule,
    AccountModule,
    AbandonedCartsModule,
    CatalogModule,
    CatalogImportModule,
    CatalogScraperModule,
    CommerceModule,
    HealthModule,
    PaymentsModule,
    InventoryModule,
    WishlistModule,
    CheckoutModule,
    CustomersModule,
    SalesModule,
    StatisticsModule,
    SuppliersModule,
    PurchaseOrdersModule,
    ShowcaseResetModule,
  ],
  providers: [
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
    {
      provide: APP_GUARD,
      useClass: JwtAuthenticationGuard,
    },
    {
      provide: APP_GUARD,
      useClass: RolesGuard,
    },
    {
      provide: APP_GUARD,
      useClass: DemoAccessGuard,
    },
    {
      provide: APP_FILTER,
      useClass: HttpExceptionFilter,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: LoggingInterceptor,
    },
  ],
})
export class AppModule {}
