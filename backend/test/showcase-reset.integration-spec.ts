import { PrismaPg } from "@prisma/adapter-pg";
import { ConfigService } from "@nestjs/config";
import { randomUUID } from "node:crypto";

import { Prisma, PrismaClient } from "../src/generated/prisma/client";
import { ShowcaseBaselineCaptureService } from "../src/modules/showcase-reset/showcase-baseline-capture.service";
import { MUTATION_GATE_LOCK_KEY, MutationGate } from "../src/common/prisma/mutation-gate";
import { CartStatus, CatalogVisibility, CouponCustomerLimitType, CouponDateLimitType, CouponDiscountType, CouponMaxDiscountType, CouponStatus, CouponTargetType, CouponUsageLimitType, OrderStatus, PaymentMethodStatus, PaymentStatus, RefreshSessionType, Role } from "../src/generated/prisma/enums";
import { CatalogRepository } from "../src/modules/catalog/catalog.repository";
import { CheckoutCompletionService } from "../src/modules/checkout/checkout-completion.service";
import { CheckoutDiscountRules } from "../src/modules/checkout/checkout-discount.rules";
import { CheckoutPaymentRules } from "../src/modules/checkout/checkout-payment.rules";
import { CheckoutQuoteService } from "../src/modules/checkout/checkout-quote.service";
import { CheckoutRepository, hashCheckoutToken } from "../src/modules/checkout/checkout.repository";
import { checkoutCardPaymentRequestSchema } from "../src/modules/checkout/checkout.schemas";
import { CheckoutSnapshotBuilder } from "../src/modules/checkout/checkout-snapshot.builder";
import { CommerceRepository } from "../src/modules/commerce/commerce.repository";
import { processedAccreditedOrder } from "../src/modules/payments/mercadopago/__fixtures__/orders.fixtures";
import { PaymentReducerService } from "../src/modules/payments/payment-reducer.service";
import { PaymentsTransaction } from "../src/modules/payments/payments-transaction";
import { PaymentExpiryScheduling } from "../src/modules/payments/scheduling/payment-expiry-scheduling";
import { ScheduledWorkRepository } from "../src/modules/payments/scheduling/scheduled-work.repository";
import type { AppConfig } from "../src/config/app.config";
import {
  SHOWCASE_FIXTURE_MANIFEST,
  assertShowcaseFixtureManifest,
  getShowcaseManifestIdentityKeys,
} from "../src/modules/showcase-reset/fixtures/showcase-fixture-manifest";
import {
  SHOWCASE_RESET_FAILURE_CATEGORY,
  ShowcaseResetReport,
} from "../src/modules/showcase-reset/showcase-reset.report";
import { CatalogFixtureRestorer } from "../src/modules/showcase-reset/restorers/catalog-fixture-restorer";
import { CommerceFixtureRestorer } from "../src/modules/showcase-reset/restorers/commerce-fixture-restorer";
import { CheckoutPrerequisitesFixtureRestorer } from "../src/modules/showcase-reset/restorers/checkout-prerequisites-fixture-restorer";
import { OrderDependentCrmFixtureRestorer } from "../src/modules/showcase-reset/restorers/order-dependent-crm-fixture-restorer";
import { InventoryRepository } from "../src/modules/inventory/inventory.repository";
import { InventoryMovementKind, InventoryOperation, InventoryReferenceType, OrderInventoryPolicy, StockMode } from "../src/generated/prisma/enums";
import type { FixtureRestorer } from "../src/modules/showcase-reset/fixtures/fixture-restorer";
import { ShowcaseResetRunMutex } from "../src/modules/showcase-reset/showcase-reset.run-mutex";
import { SHOWCASE_RESET_EXIT_CODE, ShowcaseResetService } from "../src/modules/showcase-reset/showcase-reset.service";
import { PrismaService } from "../src/common/prisma/prisma.service";
import { configureCheckoutCommerce, restorePaymentMethod, restoreShippingProvider } from "./support/checkout-database-fixtures";
import { CARD_SHIPPING_METHOD, providerOrder, TEST_CARD } from "./support/payments-card.helpers";

describe("showcase reset contracts", () => {
  it("keeps canonical fixture identities explicit, unique, and complete", () => {
    const identities = getShowcaseManifestIdentityKeys(SHOWCASE_FIXTURE_MANIFEST);

    expect([...new Set(identities)]).toHaveLength(identities.length);
    expect(SHOWCASE_FIXTURE_MANIFEST.families.catalog.models.product).toContain("p-creatine");
    expect(SHOWCASE_FIXTURE_MANIFEST.families.checkout.models.checkoutSession).toEqual(["checkout-seed-session"]);
    expect(SHOWCASE_FIXTURE_MANIFEST.families.customers.models.customerAddress).toContain("cus_checkout_fixture");
    expect(SHOWCASE_FIXTURE_MANIFEST.families.abandonedCarts.models.checkoutSessionHistory).toContain(
      "abandoned-cart-seed-sent-email",
    );
    expect(SHOWCASE_FIXTURE_MANIFEST.families.sales.models.orderHistory).toEqual(["sales-crm-seed-order-created"]);
    expect(() => assertShowcaseFixtureManifest(SHOWCASE_FIXTURE_MANIFEST)).not.toThrow();
  });

  it("aggregates a bounded report without PII, session identifiers, or secrets", () => {
    const report = new ShowcaseResetReport("run-123");

    report.recordFamily("catalog", { created: 1, preserved: 2, updated: 3 });
    report.recordFailure(new Error("checkout-customer@entrenar.test session=checkout-seed-session token=secret-token"));
    const output = report.complete("failed", "mutex_held");
    const serialized = JSON.stringify(output);

    expect(output.families).toEqual([{ created: 1, name: "catalog", preserved: 2, updated: 3 }]);
    expect(output.failureCategory).toBe(SHOWCASE_RESET_FAILURE_CATEGORY.MUTEX_HELD);
    expect(serialized).not.toContain("checkout-customer@entrenar.test");
    expect(serialized).not.toContain("checkout-seed-session");
    expect(serialized).not.toContain("secret-token");
  });
});

describe("showcase reset mutation gate", () => {
  const databaseUrl = process.env["DATABASE_URL"];
  const gate = new MutationGate();
  const firstClient = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl ?? "" }) });
  const secondClient = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl ?? "" }) });

  beforeAll(() => {
    if (!databaseUrl) throw new Error("DATABASE_URL is required for mutation gate integration tests.");
  });

  afterAll(async () => {
    await Promise.all([firstClient.$disconnect(), secondClient.$disconnect()]);
  });

  it("waits for an exclusive holder, then completes the shared mutation", async () => {
    const holder = holdExclusiveGate();
    await holder.acquired;
    let sharedCompleted = false;
    const shared = gate.runShared(secondClient, async () => {
      sharedCompleted = true;
    });

    await wait(100);
    expect(sharedCompleted).toBe(false);

    holder.release();
    await Promise.all([holder.done, shared]);
    expect(sharedCompleted).toBe(true);
  });

  it("times out after more than ten seconds without cancelling the lock holder", async () => {
    const holder = holdSharedGate();
    await holder.acquired;
    const startedAt = Date.now();

    const timeoutError = await gate.runExclusive(secondClient, async () => undefined)
      .then(() => undefined, (error: unknown) => error);

    expect(timeoutError).toBeInstanceOf(Error);
    expect(timeoutError instanceof Error ? timeoutError.message : "").toContain("lock timeout");
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(10_000);

    holder.release();
    await expect(holder.done).resolves.toBeUndefined();
  }, 15_000);

  it("releases the advisory lock when a transaction callback rolls back", async () => {
    await expect(gate.runShared(firstClient, async () => {
      throw new Error("rollback shared mutation");
    })).rejects.toThrow("rollback shared mutation");

    await expect(gate.runExclusive(secondClient, async () => "exclusive completed")).resolves.toBe("exclusive completed");
  });

  function holdExclusiveGate(): GateHolder {
    return holdGate((callback) => gate.runExclusive(firstClient, callback));
  }

  function holdSharedGate(): GateHolder {
    return holdGate((callback) => gate.runShared(firstClient, callback));
  }
});

describe("showcase catalog and commerce restorers", () => {
  const databaseUrl = process.env["DATABASE_URL"];
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl ?? "" }) });
  const catalog = new CatalogFixtureRestorer();
  const commerce = new CommerceFixtureRestorer();

  beforeAll(() => {
    if (!databaseUrl) throw new Error("DATABASE_URL is required for showcase reset integration tests.");
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("restores canonical catalog and commerce records while preserving unknown records and converging", async () => {
    const unknownCategoryId = "showcase-reset-test-unknown-category";
    const unknownProductId = "showcase-reset-test-unknown-product";
    const unknownVariantId = "showcase-reset-test-unknown-variant";
    const unknownProviderId = "showcase-reset-test-unknown-provider";
    const report = new ShowcaseResetReport("catalog-commerce-test");

    await prisma.category.upsert({
      where: { id: unknownCategoryId },
      create: { id: unknownCategoryId, name: "Visitor category", slug: unknownCategoryId, sortOrder: 99 },
      update: { name: "Visitor category", sortOrder: 99 },
    });
    await prisma.shippingProvider.upsert({
      where: { id: unknownProviderId },
      create: { id: unknownProviderId, name: "Visitor provider" },
      update: { name: "Visitor provider" },
    });
    await prisma.product.upsert({
      where: { id: unknownProductId },
      create: { id: unknownProductId, name: "Visitor product", slug: unknownProductId, publicSlug: unknownProductId, price: "100.00", variants: { create: { id: unknownVariantId, name: "Visitor variant", sku: unknownVariantId, stockMode: "TRACKED", quantity: 1 } } },
      update: { name: "Visitor product" },
    });

    try {
      await prisma.$transaction(async (transaction) => {
        await catalog.restore(transaction, report);
        await commerce.restore(transaction, report);
        await transaction.product.update({ where: { id: "p-creatine" }, data: { name: "Changed fixture" } });
      });
      await prisma.$transaction(async (transaction) => {
        await catalog.restore(transaction, report);
        await commerce.restore(transaction, report);
      });

      await expect(prisma.product.findUniqueOrThrow({ where: { id: "p-creatine" } })).resolves.toMatchObject({ name: "Creatina Monohidrato 300g" });
      await expect(prisma.productCategory.findUnique({ where: { productId_categoryId: { productId: "p-creatine", categoryId: "cat-creatine-pre" } } })).resolves.not.toBeNull();
      await expect(prisma.productVariant.findUnique({ where: { id: "sin-sabor-300" } })).resolves.toMatchObject({ productId: "p-creatine" });
      await expect(prisma.weightBand.findUnique({ where: { id: "andreani-range-up-to-1kg" } })).resolves.toMatchObject({ shippingProviderId: "andreani", cost: expect.anything() });
      await expect(prisma.category.findUnique({ where: { id: unknownCategoryId } })).resolves.toMatchObject({ name: "Visitor category" });
      await expect(prisma.productVariant.findUnique({ where: { id: unknownVariantId } })).resolves.toMatchObject({ productId: unknownProductId, name: "Visitor variant" });
      await expect(prisma.shippingProvider.findUnique({ where: { id: unknownProviderId } })).resolves.toMatchObject({ name: "Visitor provider" });
    } finally {
      await prisma.productVariant.delete({ where: { id: unknownVariantId } });
      await prisma.product.delete({ where: { id: unknownProductId } });
      await prisma.shippingProvider.delete({ where: { id: unknownProviderId } });
      await prisma.category.delete({ where: { id: unknownCategoryId } });
    }
  });
});

describe("showcase checkout prerequisite restorer", () => {
  const databaseUrl = process.env["DATABASE_URL"];
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl ?? "" }) });
  const catalog = new CatalogFixtureRestorer();
  const checkout = new CheckoutPrerequisitesFixtureRestorer();

  beforeAll(() => {
    if (!databaseUrl) throw new Error("DATABASE_URL is required for showcase reset integration tests.");
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("restores only canonical checkout prerequisites and leaves refresh sessions and redemptions untouched", async () => {
    const suffix = randomUUID();
    const visitorUserId = `showcase-reset-visitor-${suffix}`;
    const visitorCartId = `showcase-reset-visitor-cart-${suffix}`;
    const visitorItemId = `showcase-reset-visitor-item-${suffix}`;
    const visitorSessionId = `showcase-reset-visitor-session-${suffix}`;
    const visitorCustomerId = `showcase-reset-visitor-customer-${suffix}`;
    const visitorCouponId = `showcase-reset-visitor-coupon-${suffix}`;
    const adminId = `showcase-reset-admin-${suffix}`;
    const adminSessionId = `showcase-reset-admin-session-${suffix}`;
    const customerSessionId = `showcase-reset-customer-session-${suffix}`;
    const report = new ShowcaseResetReport("checkout-prerequisites-test");

    await prisma.$transaction(async (transaction) => {
      await catalog.restore(transaction, report);
      await checkout.restore(transaction, report);
    });
    const redemptionBefore = await prisma.couponRedemption.findUnique({ where: { id: "checkout-seed-redemption" } });
    await prisma.user.createMany({ data: [
      { email: `${visitorUserId}@example.test`, id: visitorUserId, passwordHash: "visitor", role: Role.CUSTOMER },
      { email: `${adminId}@example.test`, id: adminId, passwordHash: "admin", role: Role.ADMIN },
    ] });
    await prisma.refreshToken.createMany({ data: [
      { expiresAt: new Date("2030-01-01T00:00:00.000Z"), id: adminSessionId, sessionType: RefreshSessionType.ADMIN, tokenHash: `admin-${suffix}`, userId: adminId },
      { expiresAt: new Date("2030-01-01T00:00:00.000Z"), id: customerSessionId, sessionType: RefreshSessionType.CUSTOMER, tokenHash: `customer-${suffix}`, userId: "checkout-seed-customer" },
    ] });
    await prisma.cart.create({ data: { id: visitorCartId, status: CartStatus.ACTIVE, userId: visitorUserId } });
    await prisma.cartItem.create({ data: { cartId: visitorCartId, id: visitorItemId, productId: "p-creatine", quantity: 2, variantId: "sin-sabor-300" } });
    await prisma.checkoutSession.create({ data: { cartId: visitorCartId, id: visitorSessionId, tokenHash: `visitor-${suffix}`, userId: visitorUserId } });
    await prisma.customer.create({ data: { email: `${visitorCustomerId}@example.test`, fullName: "Visitor Customer", id: visitorCustomerId } });
    await prisma.customerAddress.create({ data: { city: "Visitor city", country: "Argentina", customerId: visitorCustomerId, number: "1", postalCode: "1000", provinceOrState: "Visitor province", street: "Visitor street" } });
    await prisma.coupon.create({ data: { canCombineWithPromotions: false, code: `VISITOR-${suffix}`, customerLimitType: CouponCustomerLimitType.UNLIMITED, dateLimitType: CouponDateLimitType.UNLIMITED, discountType: CouponDiscountType.PERCENTAGE, discountValue: "5.00", id: visitorCouponId, includeShippingCost: false, maxDiscountType: CouponMaxDiscountType.NONE, minimumCartAmount: "0.00", status: CouponStatus.ACTIVE, targetType: CouponTargetType.ALL_STORE, totalUsageLimitType: CouponUsageLimitType.UNLIMITED } });
    await prisma.customerAddress.create({ data: { city: "Incorrect", country: "Argentina", customerId: "cus_003", number: "0", postalCode: "0000", provinceOrState: "Incorrect", street: "Incorrect" } });
    await prisma.cart.update({ data: { status: CartStatus.COMPLETED }, where: { id: "checkout-seed-cart" } });
    await prisma.coupon.update({ data: { usageCount: 99 }, where: { id: "checkout-seed-coupon" } });

    try {
      await prisma.$transaction((transaction) => checkout.restore(transaction, report));
      await prisma.$transaction((transaction) => checkout.restore(transaction, report));

      await expect(prisma.cart.findUnique({ where: { id: "checkout-seed-cart" } })).resolves.toMatchObject({ status: CartStatus.ACTIVE, userId: "checkout-seed-customer" });
      await expect(prisma.user.findUnique({ where: { id: "checkout-seed-customer" } })).resolves.toMatchObject({ email: "checkout-customer@entrenar.test", role: Role.CUSTOMER });
      await expect(prisma.customer.findUnique({ where: { id: "cus_checkout_fixture" } })).resolves.toMatchObject({ fullName: "Checkout Fixture", userId: "checkout-seed-customer" });
      await expect(prisma.cartItem.findUnique({ where: { id: "checkout-seed-cart-item" } })).resolves.toMatchObject({ cartId: "checkout-seed-cart", productId: "p-creatine", quantity: 1, variantId: "sin-sabor-300" });
      await expect(prisma.checkoutSession.findUnique({ where: { id: "checkout-seed-session" } })).resolves.toMatchObject({ cartId: "checkout-seed-cart", userId: "checkout-seed-customer" });
      await expect(prisma.customerAddress.findUnique({ where: { customerId: "cus_003" } })).resolves.toBeNull();
      await expect(prisma.coupon.findUnique({ where: { id: "checkout-seed-coupon" } })).resolves.toMatchObject({ code: "CHECKOUT-SEED-10", usageCount: 1 });
      await expect(prisma.refreshToken.findUnique({ where: { id: adminSessionId } })).resolves.toMatchObject({ sessionType: RefreshSessionType.ADMIN, tokenHash: `admin-${suffix}` });
      await expect(prisma.refreshToken.findUnique({ where: { id: customerSessionId } })).resolves.toMatchObject({ sessionType: RefreshSessionType.CUSTOMER, tokenHash: `customer-${suffix}` });
      await expect(prisma.cart.findUnique({ where: { id: visitorCartId } })).resolves.toMatchObject({ userId: visitorUserId });
      await expect(prisma.cartItem.findUnique({ where: { id: visitorItemId } })).resolves.toMatchObject({ cartId: visitorCartId, quantity: 2 });
      await expect(prisma.checkoutSession.findUnique({ where: { id: visitorSessionId } })).resolves.toMatchObject({ userId: visitorUserId });
      await expect(prisma.customerAddress.findUnique({ where: { customerId: visitorCustomerId } })).resolves.toMatchObject({ city: "Visitor city" });
      await expect(prisma.coupon.findUnique({ where: { id: visitorCouponId } })).resolves.toMatchObject({ usageCount: 0 });
      await expect(prisma.couponRedemption.findUnique({ where: { id: "checkout-seed-redemption" } })).resolves.toEqual(redemptionBefore);
    } finally {
      await prisma.refreshToken.deleteMany({ where: { id: { in: [adminSessionId, customerSessionId] } } });
      await prisma.checkoutSession.deleteMany({ where: { id: visitorSessionId } });
      await prisma.cart.deleteMany({ where: { id: visitorCartId } });
      await prisma.customer.deleteMany({ where: { id: visitorCustomerId } });
      await prisma.coupon.deleteMany({ where: { id: visitorCouponId } });
      await prisma.user.deleteMany({ where: { id: { in: [visitorUserId, adminId] } } });
    }
  });
});

describe("showcase order-dependent CRM restorer", () => {
  const databaseUrl = process.env["DATABASE_URL"];
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl ?? "" }) });
  const catalog = new CatalogFixtureRestorer();
  const checkout = new CheckoutPrerequisitesFixtureRestorer();
  const restorer = new OrderDependentCrmFixtureRestorer();

  beforeAll(() => {
    if (!databaseUrl) throw new Error("DATABASE_URL is required for showcase reset integration tests.");
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("restores explicit order families in FK order while preserving visitor rows and historical snapshots", async () => {
    const suffix = randomUUID();
    const visitorUserId = `showcase-reset-order-user-${suffix}`;
    const visitorCartId = `showcase-reset-order-cart-${suffix}`;
    const visitorOrderId = `showcase-reset-order-${suffix}`;
    const visitorPaymentId = `showcase-reset-payment-${suffix}`;
    const visitorCouponId = `showcase-reset-coupon-${suffix}`;
    const visitorRedemptionId = `showcase-reset-redemption-${suffix}`;
    const visitorHistoryId = `showcase-reset-history-${suffix}`;
    const visitorKeyId = `showcase-reset-key-${suffix}`;
    const visitorSupplierId = `showcase-reset-supplier-${suffix}`;
    const visitorSessionId = `showcase-reset-session-${suffix}`;
    const report = new ShowcaseResetReport("order-dependent-test");

    await prisma.$transaction(async (transaction) => {
      await catalog.restore(transaction, report);
      await checkout.restore(transaction, report);
      await restorer.restore(transaction, report);
    });
    await prisma.user.create({ data: { email: `${visitorUserId}@example.test`, id: visitorUserId, passwordHash: "visitor", role: Role.CUSTOMER } });
    await prisma.cart.create({ data: { id: visitorCartId, status: CartStatus.ACTIVE, userId: visitorUserId } });
    await prisma.checkoutSession.create({ data: { cartId: visitorCartId, id: visitorSessionId, tokenHash: `visitor-session-${suffix}`, userId: visitorUserId } });
    await prisma.order.create({ data: { cartId: visitorCartId, customerEmail: `${visitorUserId}@example.test`, customerFirstName: "Visitor", customerLastName: "Order", customerSnapshot: { immutable: "visitor" }, deliverySnapshot: { source: "visitor" }, deliveryType: "SHIPPING", id: visitorOrderId, number: `VIS-${suffix}`, shippingStatus: "TO_PACK", status: "PENDING", subtotal: "10.00", total: "10.00", userId: visitorUserId } });
    await prisma.orderPayment.create({ data: { amount: "10.00", id: visitorPaymentId, orderId: visitorOrderId, paymentMethodId: "visitor", paymentMethodSnapshot: { source: "visitor" }, status: "PENDING" } });
    await prisma.coupon.create({ data: { canCombineWithPromotions: false, code: `VIS-${suffix}`, customerLimitType: CouponCustomerLimitType.UNLIMITED, dateLimitType: CouponDateLimitType.UNLIMITED, discountType: CouponDiscountType.PERCENTAGE, discountValue: "5.00", id: visitorCouponId, includeShippingCost: false, maxDiscountType: CouponMaxDiscountType.NONE, minimumCartAmount: "0.00", status: CouponStatus.ACTIVE, targetType: CouponTargetType.ALL_STORE, totalUsageLimitType: CouponUsageLimitType.UNLIMITED } });
    await prisma.couponRedemption.create({ data: { couponCode: `VIS-${suffix}`, couponId: visitorCouponId, discountAmount: "1.00", id: visitorRedemptionId, orderId: visitorOrderId, userId: visitorUserId } });
    await prisma.orderHistory.create({ data: { id: visitorHistoryId, metadata: { immutable: "visitor" }, orderId: visitorOrderId, title: "Visitor history", type: "ORDER_CREATED" } });
    await prisma.checkoutIdempotencyKey.create({ data: { id: visitorKeyId, idempotencyKey: `key-${suffix}`, ownerKey: `user:${visitorUserId}`, requestHash: "visitor", status: "PENDING" } });
    await prisma.supplier.create({ data: { code: `VIS-${suffix}`, id: visitorSupplierId, name: "Visitor Supplier" } });
    try {
      await prisma.$transaction((transaction) => restorer.restore(transaction, report));
      await prisma.$transaction((transaction) => restorer.restore(transaction, report));

      await expect(prisma.order.findUnique({ where: { id: "checkout-seed-order" } })).resolves.toMatchObject({ customerSnapshot: { email: "checkout-customer@entrenar.test" }, deliverySnapshot: { providerId: "andreani" }, total: expect.anything() });
      await expect(prisma.orderItem.findUnique({ where: { id: "checkout-seed-order-item" } })).resolves.toMatchObject({ orderId: "checkout-seed-order", snapshot: { brand: "Star Nutrition" } });
      await expect(prisma.orderPayment.findUnique({ where: { id: "checkout-seed-payment" } })).resolves.toMatchObject({ orderId: "checkout-seed-order", paymentMethodId: "bank-transfer" });
      await expect(prisma.couponRedemption.findUnique({ where: { id: "checkout-seed-redemption" } })).resolves.toMatchObject({ couponId: "checkout-seed-coupon", orderId: "checkout-seed-order" });
      await expect(prisma.checkoutIdempotencyKey.findUnique({ where: { id: "checkout-seed-idempotency" } })).resolves.toMatchObject({ orderId: "checkout-seed-order", status: "COMPLETED" });
      await expect(prisma.orderHistory.findUnique({ where: { id: "sales-crm-seed-order-created" } })).resolves.toMatchObject({ orderId: "checkout-seed-order" });
      await expect(prisma.checkoutSession.findUnique({ where: { id: "abandoned-cart-seed-sent" } })).resolves.toMatchObject({ recoveryStatus: "SENT" });
      await expect(prisma.order.findUnique({ where: { id: visitorOrderId } })).resolves.toMatchObject({ customerSnapshot: { immutable: "visitor" } });
      await expect(prisma.orderPayment.findUnique({ where: { id: visitorPaymentId } })).resolves.toMatchObject({ orderId: visitorOrderId });
      await expect(prisma.couponRedemption.findUnique({ where: { id: visitorRedemptionId } })).resolves.toMatchObject({ orderId: visitorOrderId });
      await expect(prisma.orderHistory.findUnique({ where: { id: visitorHistoryId } })).resolves.toMatchObject({ metadata: { immutable: "visitor" } });
      await expect(prisma.checkoutSession.findUnique({ where: { id: visitorSessionId } })).resolves.toMatchObject({ userId: visitorUserId });
      await expect(prisma.supplier.findUnique({ where: { id: visitorSupplierId } })).resolves.toMatchObject({ name: "Visitor Supplier" });
      expect(report.complete("succeeded").families.map((family) => family.name)).toEqual(expect.arrayContaining(["abandonedCarts", "checkout", "sales"]));
    } finally {
      await prisma.checkoutIdempotencyKey.deleteMany({ where: { id: visitorKeyId } });
      await prisma.couponRedemption.deleteMany({ where: { id: visitorRedemptionId } });
      await prisma.coupon.deleteMany({ where: { id: visitorCouponId } });
      await prisma.order.deleteMany({ where: { id: visitorOrderId } });
      await prisma.checkoutSession.deleteMany({ where: { id: visitorSessionId } });
      await prisma.cart.deleteMany({ where: { id: visitorCartId } });
      await prisma.supplier.deleteMany({ where: { id: visitorSupplierId } });
      await prisma.user.deleteMany({ where: { id: visitorUserId } });
    }
  });
});

describe("showcase reset atomic inventory command", () => {
  const databaseUrl = process.env["DATABASE_URL"];
  const prisma = new PrismaService();
  const catalog = new CatalogFixtureRestorer();
  const commerce = new CommerceFixtureRestorer();
  const checkout = new CheckoutPrerequisitesFixtureRestorer();
  const orderDependent = new OrderDependentCrmFixtureRestorer();
  const mutex = new ShowcaseResetRunMutex();
  const cronDates = ["2042-01-01", "2042-01-02", "2042-01-03", "2042-01-04"].map(
    (date) => new Date(`${date}T00:00:00.000Z`),
  );

  beforeAll(() => {
    if (!databaseUrl) throw new Error("DATABASE_URL is required for showcase reset integration tests.");
  });

  afterAll(async () => {
    try {
      if (databaseUrl) await prisma.showcaseResetDay.deleteMany({ where: { operationalDate: { in: cronDates } } });
    } finally {
      await prisma.$disconnect();
    }
  });

  it("reconciles changed canonical stock, preserves unknown targets and history, and makes no-op runs history-free", async () => {
    const unknownProductId = `showcase-reset-unknown-stock-${randomUUID()}`;
    const run = createResetService();
    await restoreBaseline();
    const unknownVariantId = `${unknownProductId}-variant`;
    await prisma.product.create({ data: { id: unknownProductId, name: "Visitor stock", publicSlug: unknownProductId, price: "10.00", slug: unknownProductId, variants: { create: { id: unknownVariantId, name: "Visitor stock variant", quantity: 7, sku: unknownVariantId, stockMode: StockMode.TRACKED } } } });
    await prisma.inventoryHistory.create({ data: { delta: 1, operation: InventoryOperation.ADD, origin: "visitor", productId: "p-creatine", resultingQuantity: 25, stockMode: StockMode.TRACKED } });
    const historyBefore = await prisma.inventoryHistory.count({ where: { productId: "p-creatine" } });
    await prisma.productVariant.update({ data: { quantity: 3 }, where: { id: "sin-sabor-300" } });

    try {
      const result = await run.run();
      expect(result.exitCode).toBe(SHOWCASE_RESET_EXIT_CODE.SUCCESS);
      await expect(prisma.productVariant.findUnique({ where: { id: "sin-sabor-300" } })).resolves.toMatchObject({ quantity: 24, stockMode: StockMode.TRACKED });
      await expect(prisma.productVariant.findUnique({ where: { id: unknownVariantId } })).resolves.toMatchObject({ quantity: 7, stockMode: StockMode.TRACKED });
      const reconciliations = await prisma.inventoryHistory.findMany({ where: { origin: "showcase-reset", productId: "p-creatine" } });
      expect(reconciliations).toEqual(expect.arrayContaining([
        expect.objectContaining({ delta: 21, operation: InventoryOperation.REPLACE, referenceType: InventoryReferenceType.RECONCILIATION, resultingQuantity: 24, variantId: "sin-sabor-300" }),
      ]));
      expect(await prisma.inventoryHistory.count({ where: { productId: "p-creatine" } })).toBeGreaterThan(historyBefore);

      const reconciliationCount = await prisma.inventoryHistory.count({ where: { origin: "showcase-reset" } });
      await expect(run.run()).resolves.toMatchObject({ exitCode: SHOWCASE_RESET_EXIT_CODE.SUCCESS });
      expect(await prisma.inventoryHistory.count({ where: { origin: "showcase-reset" } })).toBe(reconciliationCount);
    } finally {
      await prisma.inventoryHistory.deleteMany({ where: { productId: unknownProductId } });
      await prisma.product.deleteMany({ where: { id: unknownProductId } });
    }
  });

  it("rejects a concurrent reset and maps a shared-gate timeout to the required exit codes", async () => {
    const run = createResetService();
    let releaseMutex: (() => void) | undefined;
    let notifyMutexAcquired: (() => void) | undefined;
    const mutexAcquired = new Promise<void>((resolve) => {
      notifyMutexAcquired = resolve;
    });
    const holder = mutex.run(prisma, async () => {
      notifyMutexAcquired?.();
      await new Promise<void>((resolve) => {
        releaseMutex = resolve;
      });
    });
    await mutexAcquired;
    await expect(run.run()).resolves.toMatchObject({ exitCode: SHOWCASE_RESET_EXIT_CODE.CONCURRENT_RUN });
    releaseMutex?.();
    await holder;

    const sharedHolder = holdGate((callback) => new MutationGate().runShared(prisma, callback));
    await sharedHolder.acquired;
    const timeoutResult = await run.run();
    expect(timeoutResult.exitCode).toBe(SHOWCASE_RESET_EXIT_CODE.LOCK_TIMEOUT);
    expect(timeoutResult.report.failureCategory).toBe("lock_timeout");
    sharedHolder.release();
    await sharedHolder.done;
  }, 15_000);

  it("lets exactly one of several simultaneous resets mutate and skips the rest without a session lock", async () => {
    await restoreBaseline();
    let release: (() => void) | undefined;
    const slowRestorer: FixtureRestorer = {
      family: "sales",
      async restore(): Promise<void> {
        await new Promise<void>((resolve) => { release = resolve; });
      },
    };
    const first = createResetService([catalog, slowRestorer]).run();
    await wait(300);
    const others = await Promise.all([createResetService().run(), createResetService().run()]);
    expect(others.map((result) => result.exitCode)).toEqual([SHOWCASE_RESET_EXIT_CODE.CONCURRENT_RUN, SHOWCASE_RESET_EXIT_CODE.CONCURRENT_RUN]);
    release?.();
    await expect(first).resolves.toMatchObject({ exitCode: SHOWCASE_RESET_EXIT_CODE.SUCCESS });

    // The transaction-scoped lock disappears with the transaction.
    await expect(createResetService().run()).resolves.toMatchObject({ exitCode: SHOWCASE_RESET_EXIT_CODE.SUCCESS });
  }, 15_000);

  it("rolls back restored families and reconciliation history when a required family fails", async () => {
    await restoreBaseline();
    await prisma.product.update({ data: { name: "Changed before rollback" }, where: { id: "p-creatine" } });
    await prisma.productVariant.update({ data: { quantity: 2 }, where: { id: "sin-sabor-300" } });
    const historyBefore = await prisma.inventoryHistory.count({ where: { origin: "showcase-reset" } });
    const failingRestorer: FixtureRestorer = {
      family: "sales",
      async restore(): Promise<void> {
        throw new Error("injected restorer failure");
      },
    };
    const run = createResetService([catalog, failingRestorer]);

    const result = await run.run();
    expect(result.exitCode).toBe(SHOWCASE_RESET_EXIT_CODE.FAILURE);
    expect(result.report.failureCategory).toBe("restoration_failed");
    await expect(prisma.product.findUnique({ where: { id: "p-creatine" } })).resolves.toMatchObject({ name: "Changed before rollback" });
    expect(await prisma.inventoryHistory.count({ where: { origin: "showcase-reset" } })).toBe(historyBefore);
    await expect(createResetService().run()).resolves.toMatchObject({ exitCode: SHOWCASE_RESET_EXIT_CODE.SUCCESS });
  });

  it("deduplicates consecutive cron invocations by UTC date without affecting manual resets", async () => {
    const invokedAt = new Date("2042-01-01T20:59:59-03:00");
    const nextUtcDay = new Date("2042-01-01T21:00:00-03:00");
    const service = createResetService();
    await expect(service.run()).resolves.toMatchObject({ exitCode: SHOWCASE_RESET_EXIT_CODE.SUCCESS });
    await expect(prisma.showcaseResetDay.findUnique({ where: { operationalDate: cronDates[0] } })).resolves.toBeNull();

    await expect(service.runForCron(invokedAt)).resolves.toMatchObject({
      report: { operationalDate: "2042-01-01", outcome: "succeeded" },
    });
    await prisma.product.update({ data: { name: "Changed after cron" }, where: { id: "p-creatine" } });
    await expect(createResetService().runForCron(invokedAt)).resolves.toMatchObject({
      exitCode: SHOWCASE_RESET_EXIT_CODE.SUCCESS,
      report: { failureCategory: "already_completed", families: [], operationalDate: "2042-01-01", outcome: "skipped" },
    });
    await expect(prisma.product.findUnique({ where: { id: "p-creatine" } })).resolves.toMatchObject({ name: "Changed after cron" });
    await expect(service.run()).resolves.toMatchObject({ exitCode: SHOWCASE_RESET_EXIT_CODE.SUCCESS });
    await expect(prisma.product.findUnique({ where: { id: "p-creatine" } })).resolves.toMatchObject({ name: "Creatina Monohidrato 300g" });
    await expect(service.runForCron(nextUtcDay)).resolves.toMatchObject({
      report: { operationalDate: "2042-01-02", outcome: "succeeded" },
    });
    await expect(prisma.showcaseResetDay.count({ where: { operationalDate: { in: cronDates.slice(0, 2) } } })).resolves.toBe(2);
  });

  it("lets only one concurrent cron reset mutate across independent database clients", async () => {
    const invokedAt = new Date("2042-01-03T12:00:00Z");
    const secondClient = new PrismaService();
    await restoreBaseline();
    const { acquired, done, release } = holdGate(async (pause) => {
      const slowRestorer: FixtureRestorer = { family: "sales", restore: pause };
      await expect(createResetService([catalog, slowRestorer]).runForCron(invokedAt)).resolves.toMatchObject({
        report: { outcome: "succeeded" },
      });
    });
    try {
      await acquired;
      await expect(secondClient.showcaseResetDay.findUnique({ where: { operationalDate: cronDates[2] } })).resolves.toBeNull();
      await expect(createResetService(undefined, secondClient).runForCron(invokedAt)).resolves.toMatchObject({
        exitCode: SHOWCASE_RESET_EXIT_CODE.CONCURRENT_RUN,
        report: { failureCategory: "mutex_held", families: [], outcome: "skipped" },
      });
    } finally {
      release();
      try {
        await done;
      } finally {
        await secondClient.$disconnect();
      }
    }
    await expect(createResetService().runForCron(invokedAt)).resolves.toMatchObject({
      report: { failureCategory: "already_completed", outcome: "skipped" },
    });
  });

  it("rolls back a cron marker with fixture changes and permits retry on the same UTC date", async () => {
    const invokedAt = new Date("2042-01-04T00:00:00Z");
    await restoreBaseline();
    await prisma.product.update({ data: { name: "Changed before cron rollback" }, where: { id: "p-creatine" } });
    const failingRestorer: FixtureRestorer = {
      family: "sales",
      async restore() {
        throw new Error("sample@example.test token=test-secret");
      },
    };
    const failed = await createResetService([catalog, failingRestorer]).runForCron(invokedAt);
    expect(failed).toMatchObject({
      exitCode: SHOWCASE_RESET_EXIT_CODE.FAILURE,
      report: {
        failureCategory: "restoration_failed",
        families: [expect.objectContaining({ created: expect.any(Number), name: "catalog", updated: expect.any(Number) })],
        outcome: "failed",
      },
    });
    expect(JSON.stringify(failed.report)).not.toMatch(/sample@example\.test|test-secret/);
    await expect(prisma.showcaseResetDay.findUnique({ where: { operationalDate: invokedAt } })).resolves.toBeNull();
    await expect(prisma.product.findUnique({ where: { id: "p-creatine" } })).resolves.toMatchObject({ name: "Changed before cron rollback" });
    await expect(createResetService().runForCron(invokedAt)).resolves.toMatchObject({ report: { outcome: "succeeded" } });
    await expect(prisma.showcaseResetDay.findUnique({ where: { operationalDate: invokedAt } })).resolves.toEqual({ operationalDate: invokedAt });
    await expect(prisma.product.findUnique({ where: { id: "p-creatine" } })).resolves.toMatchObject({ name: "Creatina Monohidrato 300g" });
  });

  function createResetService(
    restorers: readonly FixtureRestorer[] = [catalog, commerce, checkout, orderDependent],
    client = prisma,
  ): ShowcaseResetService {
    // Legacy profile is explicit: these tests exercise the development/test fixture path only.
    return new ShowcaseResetService(client, new MutationGate(), mutex, new InventoryRepository(client), restorers, { NODE_ENV: "test" });
  }

  async function restoreBaseline(): Promise<void> {
    const report = new ShowcaseResetReport("atomic-command-baseline");
    await prisma.$transaction(async (transaction) => {
      await catalog.restore(transaction, report);
      await commerce.restore(transaction, report);
      await checkout.restore(transaction, report);
      await orderDependent.restore(transaction, report);
    });
  }
});

describe("showcase hosted sealed-baseline reset", () => {
  const databaseUrl = process.env["DATABASE_URL"];
  const prisma = new PrismaService();
  const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
  const ids = {
    cart: `hosted-cart-${suffix}`, effect: `hosted-effect-${suffix}`, order: `hosted-order-${suffix}`, user: `hosted-user-${suffix}`,
    productA: `hosted-pa-${suffix}`, productB: `hosted-pb-${suffix}`,
    v1: `hosted-v1-${suffix}`, v2: `hosted-v2-${suffix}`, v3: `hosted-v3-${suffix}`, infinite: `hosted-vi-${suffix}`,
  };
  const identity = { crmEvidenceRef: "crm-evidence", importEvidenceRef: "import-evidence", releaseRef: "release-ref", targetFingerprint: "c".repeat(64) };
  const imported = [
    { productPublicSlug: `slug-a-${suffix}`, sku: `sku-1-${suffix}` },
    { productPublicSlug: `slug-a-${suffix}`, sku: `sku-2-${suffix}` },
    { productPublicSlug: `slug-b-${suffix}`, sku: `sku-3-${suffix}` },
  ];
  const cronDate = new Date("2043-03-01T00:00:00.000Z");
  const raceCronDate = new Date("2043-03-02T00:00:00.000Z");
  const throwingRestorer = (name: string): FixtureRestorer => ({
    family: "catalog",
    async restore(): Promise<void> {
      throw new Error(`legacy restorer ${name} must not run in hosted mode`);
    },
  });
  const legacyRestorers = ["catalog", "commerce", "checkout", "orderDependent"].map(throwingRestorer);
  let digest = "";

  beforeAll(async () => {
    if (!databaseUrl) throw new Error("DATABASE_URL is required for showcase reset integration tests.");
    await withSealTriggersDisabled(async (transaction) => { await transaction.showcaseStockBaselineRow.deleteMany(); await transaction.showcaseStockBaseline.deleteMany(); });
    await prisma.product.create({ data: { id: ids.productA, name: "Hosted A", publicSlug: `slug-a-${suffix}`, price: "10.00", slug: `slug-a-${suffix}`, variants: { create: [
      { id: ids.v1, name: "v1", quantity: 10, sku: `sku-1-${suffix}`, stockMode: StockMode.TRACKED },
      { id: ids.v2, name: "v2", quantity: 0, sku: `sku-2-${suffix}`, stockMode: StockMode.TRACKED },
      { id: ids.infinite, name: "inf", sku: `sku-inf-${suffix}`, stockMode: StockMode.INFINITE },
    ] } } });
    await prisma.product.create({ data: { id: ids.productB, name: "Hosted B", publicSlug: `slug-b-${suffix}`, price: "10.00", slug: `slug-b-${suffix}`, variants: { create: { id: ids.v3, name: "v3", quantity: 7, sku: `sku-3-${suffix}`, stockMode: StockMode.TRACKED } } } });
  });

  afterAll(async () => {
    try {
      if (databaseUrl) {
        await withSealTriggersDisabled(async (transaction) => { await transaction.showcaseStockBaselineRow.deleteMany(); await transaction.showcaseStockBaseline.deleteMany(); });
        await prisma.showcaseResetDay.deleteMany({ where: { operationalDate: { in: [cronDate, raceCronDate] } } });
      }
    } finally {
      await prisma.$disconnect();
    }
  });

  it("fails closed without a seal or binding, never consuming the claim or running legacy restorers", async () => {
    const invokedAt = new Date("2043-03-01T10:00:00Z");
    const noBinding = await service({ NODE_ENV: "production" }).runForCron(invokedAt);
    expect(noBinding).toMatchObject({ exitCode: SHOWCASE_RESET_EXIT_CODE.FAILURE, report: { failureCategory: "baseline_unavailable", outcome: "failed", profile: "hosted-baseline" } });
    const noSeal = await service(binding("d".repeat(64))).runForCron(invokedAt);
    expect(noSeal).toMatchObject({ exitCode: SHOWCASE_RESET_EXIT_CODE.FAILURE, report: { failureCategory: "baseline_unavailable" } });
    await expect(prisma.showcaseResetDay.findUnique({ where: { operationalDate: cronDate } })).resolves.toBeNull();
    // A malformed SHOWCASE_MODE must still select the hosted profile rather than the legacy fixtures.
    await expect(service({ NODE_ENV: "test", SHOWCASE_MODE: "maybe" }).run()).resolves.toMatchObject({ report: { failureCategory: "baseline_unavailable", profile: "hosted-baseline" } });
  });

  it("captures an insert-only seal, returns it on exact rerun and rejects mutation", async () => {
    const capture = new ShowcaseBaselineCaptureService();
    const created = await capture.capture(prisma, { ...identity, importedVariants: imported });
    expect(created).toMatchObject({ rowCount: 3, status: "created", version: 1 });
    digest = created.digest;
    await expect(capture.capture(prisma, { ...identity, importedVariants: imported })).resolves.toEqual({ ...created, status: "existing" });
    await expect(capture.capture(prisma, { ...identity, importedVariants: imported, releaseRef: "other" })).rejects.toMatchObject({ category: "baseline_mismatch" });

    await expect(prisma.showcaseStockBaselineRow.findMany({ orderBy: { variantId: "asc" } })).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ quantity: 0, stockMode: "TRACKED", variantId: ids.v2 }),
    ]));
    expect(await prisma.showcaseStockBaselineRow.count()).toBe(3);
    await expect(prisma.showcaseStockBaseline.update({ data: { version: 9 }, where: { id: "singleton" } })).rejects.toThrow();
    await expect(prisma.showcaseStockBaselineRow.deleteMany()).rejects.toThrow();
    await expect(prisma.$executeRawUnsafe('TRUNCATE TABLE "ShowcaseStockBaselineRow", "ShowcaseStockBaseline"')).rejects.toThrow();
    await expect(prisma.$executeRawUnsafe(`INSERT INTO "ShowcaseStockBaseline" ("id","version","digest","targetFingerprint","releaseRef","importEvidenceRef","crmEvidenceRef","capturedAt") VALUES ('second',1,'${digest}','x','x','x','x',now())`)).rejects.toThrow();
  });

  it("rejects seal/binding mismatches with rollback and no claim", async () => {
    const invokedAt = new Date("2043-03-01T10:00:00Z");
    await prisma.productVariant.update({ data: { quantity: 1 }, where: { id: ids.v1 } });
    const history = await prisma.inventoryHistory.count({ where: { origin: "showcase-reset", variantId: ids.v1 } });
    for (const wrong of [{ ...binding(digest), SHOWCASE_BASELINE_DB_FINGERPRINT: "e".repeat(64) }, binding("f".repeat(64))]) {
      await expect(service(wrong).runForCron(invokedAt)).resolves.toMatchObject({ exitCode: SHOWCASE_RESET_EXIT_CODE.FAILURE, report: { failureCategory: "baseline_mismatch" } });
    }
    await expect(prisma.showcaseResetDay.findUnique({ where: { operationalDate: cronDate } })).resolves.toBeNull();
    await expect(prisma.productVariant.findUnique({ where: { id: ids.v1 } })).resolves.toMatchObject({ quantity: 1 });
    expect(await prisma.inventoryHistory.count({ where: { origin: "showcase-reset", variantId: ids.v1 } })).toBe(history);
  });

  it("reconciles safe divergence once, preserves unrelated data, defers owned deductions and reports counts", async () => {
    await prisma.product.update({ data: { name: "Edited by owner" }, where: { id: ids.productA } });
    await seedOwnedDeduction(ids.v3, 7, 4);
    await prisma.productVariant.update({ data: { quantity: 1 }, where: { id: ids.v1 } });
    const invokedAt = new Date("2043-03-01T10:00:00Z");

    const first = await service(binding(digest)).runForCron(invokedAt);
    expect(first).toMatchObject({ exitCode: SHOWCASE_RESET_EXIT_CODE.SUCCESS, report: {
      operationalDate: "2043-03-01", outcome: "succeeded", profile: "hosted-baseline", seal: { digest, version: 1 },
    } });
    expect(first.report).not.toHaveProperty("failureCategory");
    expect(first.report.families).toEqual([{ created: 0, deferred: 1, name: "inventory", preserved: 1, updated: 1 }]);
    await expect(prisma.productVariant.findUnique({ where: { id: ids.v1 } })).resolves.toMatchObject({ quantity: 10, stockMode: StockMode.TRACKED });
    await expect(prisma.productVariant.findUnique({ where: { id: ids.v3 } })).resolves.toMatchObject({ quantity: 3 });
    await expect(prisma.product.findUnique({ where: { id: ids.productA } })).resolves.toMatchObject({ name: "Edited by owner" });
    await expect(prisma.inventoryHistory.findMany({ where: { origin: "showcase-reset", variantId: ids.v1 } })).resolves.toEqual([
      expect.objectContaining({ delta: 9, operation: InventoryOperation.REPLACE, referenceType: InventoryReferenceType.RECONCILIATION, resultingQuantity: 10 }),
    ]);
    await expect(prisma.inventoryHistory.count({ where: { origin: "showcase-reset", variantId: ids.v3 } })).resolves.toBe(0);

    // Duplicate cron day: skipped, nothing mutated. Manual rerun is a history-free no-op for the converged target.
    await expect(service(binding(digest)).runForCron(invokedAt)).resolves.toMatchObject({ report: { failureCategory: "already_completed", outcome: "skipped", profile: "hosted-baseline" } });
    const manual = await service(binding(digest)).run();
    expect(manual.report.families).toEqual([{ created: 0, deferred: 1, name: "inventory", preserved: 2, updated: 0 }]);
    await expect(prisma.inventoryHistory.count({ where: { origin: "showcase-reset", variantId: ids.v1 } })).resolves.toBe(1);

    // A compensated deduction no longer blocks reconciliation: the admin restoration plus the next run converge on the seal.
    const deduction = await prisma.inventoryHistory.findFirstOrThrow({ where: { inventoryEffectId: ids.effect, operation: InventoryOperation.SUBTRACT } });
    await prisma.$transaction(async (transaction) => {
      await new InventoryRepository(prisma).restoreUncompensatedDeductions(transaction, {
        inventoryEffectId: ids.effect, movementKind: InventoryMovementKind.SALE_CANCELLATION_RESTORATION, operationId: `cancel-${suffix}`,
        origin: "admin-sales-cancellation", referenceId: ids.order, referenceType: InventoryReferenceType.ORDER,
      });
    });
    await expect(prisma.productVariant.findUnique({ where: { id: ids.v3 } })).resolves.toMatchObject({ quantity: 7 });
    expect(deduction.delta).toBe(-4);
    const later = await service(binding(digest)).run();
    expect(later.report.families).toEqual([{ created: 0, deferred: 0, name: "inventory", preserved: 3, updated: 0 }]);
  });

  it("rejects a mode-changed or removed captured target without partial writes", async () => {
    await prisma.productVariant.update({ data: { quantity: 2 }, where: { id: ids.v1 } });
    await prisma.productVariant.update({ data: { quantity: null, stockMode: StockMode.INFINITE }, where: { id: ids.v2 } });
    const history = await prisma.inventoryHistory.count({ where: { origin: "showcase-reset" } });
    await expect(service(binding(digest)).run()).resolves.toMatchObject({ exitCode: SHOWCASE_RESET_EXIT_CODE.FAILURE, report: { failureCategory: "baseline_mismatch" } });
    await expect(prisma.productVariant.findUnique({ where: { id: ids.v1 } })).resolves.toMatchObject({ quantity: 2 });
    expect(await prisma.inventoryHistory.count({ where: { origin: "showcase-reset" } })).toBe(history);
    await prisma.productVariant.update({ data: { quantity: 0, stockMode: StockMode.TRACKED }, where: { id: ids.v2 } });
  });

  it("serializes real checkout reservation, payment approval and competing expiries with the hosted reset", async () => {
    // Setup and blockers use the test owner. Optionally exercise the same services with provisioned runtime ACLs.
    const target = new URL(databaseUrl ?? "");
    const runtimeUrl = new URL(process.env["SHOWCASE_TEST_RUNTIME_DATABASE_URL"] ?? target.href);
    if (runtimeUrl.host !== target.host || runtimeUrl.pathname !== target.pathname) {
      throw new Error("The runtime role must use the same test database as the fixture owner.");
    }
    const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: runtimeUrl.href }) });
    const runtime = Object.assign(client, { onModuleDestroy: () => client.$disconnect() });
    const inventory = new InventoryRepository(runtime);
    const commerce = new CommerceRepository(runtime);
    const checkout = new CheckoutRepository(runtime, inventory);
    const paymentRules = new CheckoutPaymentRules(commerce, new ConfigService<AppConfig, true>({
      mercadoPago: { accessToken: "TEST-reset-integration", environment: "test", webhookSecret: "test-only" },
      showcaseMode: false,
    }));
    const quote = new CheckoutQuoteService(checkout, new CatalogRepository(runtime), commerce, undefined, undefined, paymentRules);
    const complete = new CheckoutCompletionService(checkout, quote, new CheckoutDiscountRules(checkout, commerce));
    const snapshots = new CheckoutSnapshotBuilder(checkout, paymentRules);
    const payments = new PaymentReducerService(new PaymentsTransaction(runtime), inventory,
      new PaymentExpiryScheduling(new ScheduledWorkRepository(runtime), null));
    const mp = await prisma.paymentMethodConfig.findUniqueOrThrow({ where: { id: "mercado-pago" } });
    const bank = await prisma.paymentMethodConfig.findUniqueOrThrow({ where: { id: "bank-transfer" } });
    const shipping = await prisma.shippingProvider.findUniqueOrThrow({ include: { weightBands: true }, where: { id: "andreani" } });
    const cartIds: string[] = [];
    const categoryId = `hosted-checkout-${suffix}`;

    async function prepare(productId: string, variantId: string, label: string) {
      const selection = { items: [{ productId, quantity: 1, variantId }], shippingMethodId: CARD_SHIPPING_METHOD };
      const result = await quote.quote(selection);
      if (!result.sessionToken) throw new Error("Expected guest checkout session.");
      const { cartId } = await prisma.checkoutSession.findUniqueOrThrow({ where: { tokenHash: hashCheckoutToken(result.sessionToken) } });
      cartIds.push(cartId);
      return checkoutCardPaymentRequestSchema.parse({
        ...selection,
        address: { city: "Buenos Aires", postalCode: "C1000", province: "Buenos Aires", street: "123 Test Street" },
        card: TEST_CARD,
        customer: { email: `${label}-${suffix}@example.test`, firstName: "Checkout", lastName: "Test" },
        idempotencyKey: `hosted-${label}-${suffix}`,
        quoteId: result.quoteId,
        sessionToken: result.sessionToken,
      });
    }

    try {
      await configureCheckoutCommerce(prisma);
      await prisma.paymentMethodConfig.update({ data: { selectedOptionId: "mp-instant", status: PaymentMethodStatus.ACTIVE }, where: { id: mp.id } });
      await prisma.category.create({ data: { id: categoryId, name: "Hosted checkout", slug: categoryId, visibility: CatalogVisibility.VISIBLE } });
      await prisma.product.updateMany({ data: { price: "100.00", visibility: CatalogVisibility.VISIBLE, weightGrams: 100 }, where: { id: { in: [ids.productA, ids.productB] } } });
      await prisma.productCategory.createMany({ data: [ids.productA, ids.productB].map((productId) => ({ categoryId, productId })) });
      await prisma.productVariant.update({ data: { quantity: 10 }, where: { id: ids.v1 } });
      await prisma.productVariant.update({ data: { quantity: 1 }, where: { id: ids.v2 } });

      const expiring = await complete.placeCardOrder(await prepare(ids.productB, ids.v3, "expiry"), undefined, snapshots);
      await payments.rejectWithoutCharge(expiring.attemptId, "Test rejection");
      await prisma.orderPayment.update({ data: { retryUntil: new Date(0) }, where: { orderId: expiring.orderId } });
      const request = await prepare(ids.productA, ids.v1, "approve");
      const reset = service(binding(digest), runtime);
      const before = await prisma.inventoryHistory.findMany({ where: { variantId: { in: [ids.v1, ids.v2, ids.v3] } }, select: { id: true } });

      // Checkout must hold shared before it reaches the product row lock; reset queues for exclusive.
      const product = holdGate((pause) => prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Product" WHERE id = ${ids.productA} FOR UPDATE`;
        await pause();
      }));
      await product.acquired;
      const placement = complete.placeCardOrder(request, undefined, snapshots);
      const placementSettled = Promise.allSettled([product.done, placement]);
      let checkoutReset: ReturnType<ShowcaseResetService["run"]> | undefined;
      try {
        await expectMutationLocks({ exclusiveGranted: 0, exclusiveWaiting: 0, sharedGranted: 1, sharedWaiting: 0, rowBlocked: 1 });
        checkoutReset = reset.runForCron(raceCronDate);
        await expectMutationLocks({ exclusiveGranted: 0, exclusiveWaiting: 1, sharedGranted: 1, sharedWaiting: 0, rowBlocked: 1 });
      } finally {
        product.release();
        await placementSettled;
        await checkoutReset;
      }
      const paid = await placement;
      expect(await checkoutReset).toMatchObject({ report: { operationalDate: "2043-03-02", outcome: "succeeded", families: [
        { created: 0, deferred: 2, name: "inventory", preserved: 0, updated: 1 },
      ] } });

      // Reset must hold exclusive before the stock row lock; approval and both expiries queue before taking order locks.
      await prisma.productVariant.update({ data: { quantity: 2 }, where: { id: ids.v2 } });
      const stock = holdGate((pause) => prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "ProductVariant" WHERE id = ${ids.v2} FOR UPDATE`;
        await pause();
      }));
      await stock.acquired;
      const paymentReset = reset.run();
      let mutationsSettled: Promise<unknown> | undefined;
      try {
        await expectMutationLocks({ exclusiveGranted: 1, exclusiveWaiting: 0, sharedGranted: 0, sharedWaiting: 0, rowBlocked: 1 });
        const confirmation = payments.applyObservation(paid.attemptId, providerOrder(processedAccreditedOrder, paid.orderId));
        const expiries = [payments.expireUnpaid(expiring.orderId), payments.expireUnpaid(expiring.orderId)];
        mutationsSettled = Promise.allSettled([confirmation, ...expiries]);
        await expectMutationLocks({ exclusiveGranted: 1, exclusiveWaiting: 0, sharedGranted: 0, sharedWaiting: 3, rowBlocked: 1, sharedWaitersWithOrderLocks: 0 });
        stock.release();
        await expect(confirmation).resolves.toMatchObject({ orderStatus: OrderStatus.CONFIRMED, paymentStatus: PaymentStatus.PAID });
        expect((await Promise.all(expiries)).sort()).toEqual([false, true]);
      } finally {
        stock.release();
        await Promise.allSettled([stock.done, paymentReset, mutationsSettled]);
      }
      expect((await paymentReset).report.families).toEqual([{ created: 0, deferred: 2, name: "inventory", preserved: 0, updated: 1 }]);
      expect((await reset.run()).report.families).toEqual([{ created: 0, deferred: 1, name: "inventory", preserved: 2, updated: 0 }]);

      await expect(runtime.productVariant.findMany({
        orderBy: { id: "asc" }, select: { id: true, quantity: true }, where: { id: { in: [ids.v1, ids.v2, ids.v3] } },
      })).resolves.toEqual([{ id: ids.v1, quantity: 9 }, { id: ids.v2, quantity: 0 }, { id: ids.v3, quantity: 7 }]);
      await expect(runtime.order.findUniqueOrThrow({ where: { id: expiring.orderId } })).resolves.toMatchObject({ status: OrderStatus.CANCELLED });
      const expiredDeduction = await runtime.inventoryHistory.findFirstOrThrow({ where: { operation: InventoryOperation.SUBTRACT, referenceId: expiring.orderId, variantId: ids.v3 } });
      const movements = await runtime.inventoryHistory.findMany({
        where: { id: { notIn: before.map(({ id }) => id) }, variantId: { in: [ids.v1, ids.v2, ids.v3] } },
        select: { compensatesMovementId: true, delta: true, operation: true, origin: true, resultingQuantity: true, variantId: true },
      });
      expect(movements).toHaveLength(4);
      expect(movements).toEqual(expect.arrayContaining([
        { compensatesMovementId: null, delta: -1, operation: "SUBTRACT", origin: "checkout", resultingQuantity: 9, variantId: ids.v1 },
        { compensatesMovementId: null, delta: -1, operation: "REPLACE", origin: "showcase-reset", resultingQuantity: 0, variantId: ids.v2 },
        { compensatesMovementId: null, delta: -2, operation: "REPLACE", origin: "showcase-reset", resultingQuantity: 0, variantId: ids.v2 },
        { compensatesMovementId: expiredDeduction.id, delta: 1, operation: "ADD", origin: "payment_expiry", resultingQuantity: 7, variantId: ids.v3 },
      ]));
      expect(expiredDeduction).toMatchObject({ compensatesMovementId: null, delta: -1, origin: "checkout", resultingQuantity: 6 });
    } finally {
      await runtime.$disconnect();
      await prisma.checkoutIdempotencyKey.deleteMany({ where: { order: { cartId: { in: cartIds } } } });
      await prisma.order.deleteMany({ where: { cartId: { in: cartIds } } });
      await prisma.checkoutSession.deleteMany({ where: { cartId: { in: cartIds } } });
      await prisma.cart.deleteMany({ where: { id: { in: cartIds } } });
      await prisma.productCategory.deleteMany({ where: { categoryId } });
      await prisma.category.deleteMany({ where: { id: categoryId } });
      await restorePaymentMethod(prisma, mp);
      await restorePaymentMethod(prisma, bank);
      await restoreShippingProvider(prisma, shipping);
    }
  }, 20_000);

  async function expectMutationLocks(expected: Record<string, number>): Promise<void> {
    // Observe the queue, not elapsed time. The short retry interval is just for catalog visibility.
    const deadline = Date.now() + 2_000;
    let observed: Record<string, number> | undefined;
    do {
      [observed] = await prisma.$queryRaw<Array<Record<string, number>>>`
        SELECT count(*) FILTER (WHERE mode = 'ExclusiveLock' AND granted)::int AS "exclusiveGranted",
               count(*) FILTER (WHERE mode = 'ExclusiveLock' AND NOT granted)::int AS "exclusiveWaiting",
               count(*) FILTER (WHERE mode = 'ShareLock' AND granted)::int AS "sharedGranted",
               count(*) FILTER (WHERE mode = 'ShareLock' AND NOT granted)::int AS "sharedWaiting",
               count(*) FILTER (WHERE granted AND cardinality(pg_blocking_pids(pid)) > 0)::int AS "rowBlocked",
               count(*) FILTER (WHERE mode = 'ShareLock' AND NOT granted AND EXISTS (
                 SELECT 1 FROM pg_locks AS row_lock WHERE row_lock.pid = gate.pid AND row_lock.locktype = 'relation'
                   AND row_lock.relation IN ('"Order"'::regclass, '"OrderPayment"'::regclass)
                   AND row_lock.mode IN ('RowShareLock', 'RowExclusiveLock')
               ))::int AS "sharedWaitersWithOrderLocks"
          FROM pg_locks AS gate
         WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
           AND classid = 0 AND objid::bigint = ${MUTATION_GATE_LOCK_KEY} AND objsubid = 1`;
      if (Object.entries(expected).every(([key, value]) => observed?.[key] === value)) return;
      await wait(10);
    } while (Date.now() < deadline);
    expect(observed).toMatchObject(expected);
  }

  function binding(sha256: string): NodeJS.ProcessEnv {
    return { NODE_ENV: "test", SHOWCASE_BASELINE_DB_FINGERPRINT: identity.targetFingerprint, SHOWCASE_BASELINE_SHA256: sha256, SHOWCASE_MODE: "true" };
  }

  function service(environment: NodeJS.ProcessEnv, client = prisma): ShowcaseResetService {
    // Every legacy restorer throws: any invocation in hosted mode fails the run and these tests.
    return new ShowcaseResetService(client, new MutationGate(), mutex, new InventoryRepository(client), legacyRestorers, environment);
  }

  const mutex = new ShowcaseResetRunMutex();

  async function seedOwnedDeduction(variantId: string, baseline: number, quantity: number): Promise<void> {
    await prisma.user.create({ data: { email: `${ids.user}@example.test`, id: ids.user, passwordHash: "visitor", role: Role.CUSTOMER } });
    await prisma.cart.create({ data: { id: ids.cart, status: CartStatus.ACTIVE, userId: ids.user } });
    await prisma.order.create({ data: { cartId: ids.cart, customerEmail: `${ids.user}@example.test`, customerFirstName: "Visitor", customerLastName: "Order", customerSnapshot: {}, deliverySnapshot: {}, deliveryType: "SHIPPING", id: ids.order, inventoryEffectId: ids.effect, inventoryPolicy: OrderInventoryPolicy.LEDGER_MANAGED, number: `HOSTED-${suffix}`, shippingStatus: "TO_PACK", status: "PENDING", subtotal: "10.00", total: "10.00", userId: ids.user } });
    await prisma.productVariant.update({ data: { quantity: baseline - quantity }, where: { id: variantId } });
    await prisma.inventoryHistory.create({ data: { delta: -quantity, inventoryEffectId: ids.effect, movementKind: InventoryMovementKind.SALE_DEDUCTION, operation: InventoryOperation.SUBTRACT, origin: "checkout", productId: ids.productB, resultingQuantity: baseline - quantity, stockMode: StockMode.TRACKED, variantId } });
  }

  /** Test-only cleanup of the insert-only seal (table owner); the production role never has this path. */
  async function withSealTriggersDisabled(action: (transaction: Prisma.TransactionClient) => Promise<unknown>): Promise<void> {
    await prisma.$transaction(async (transaction) => {
      for (const table of ["ShowcaseStockBaselineRow", "ShowcaseStockBaseline"]) await transaction.$executeRawUnsafe(`ALTER TABLE "${table}" DISABLE TRIGGER USER`);
      await action(transaction);
      for (const table of ["ShowcaseStockBaselineRow", "ShowcaseStockBaseline"]) await transaction.$executeRawUnsafe(`ALTER TABLE "${table}" ENABLE TRIGGER USER`);
    });
  }
});

interface GateHolder {
  acquired: Promise<void>;
  done: Promise<void>;
  release: () => void;
}

function holdGate(run: (callback: () => Promise<void>) => Promise<void>): GateHolder {
  let resolveAcquired: (() => void) | undefined;
  let release: (() => void) | undefined;
  const acquired = new Promise<void>((resolve) => {
    resolveAcquired = resolve;
  });
  const done = run(async () => {
    resolveAcquired?.();
    await new Promise<void>((resolve) => {
      release = resolve;
    });
  });

  return {
    acquired,
    done,
    release: () => release?.(),
  };
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
