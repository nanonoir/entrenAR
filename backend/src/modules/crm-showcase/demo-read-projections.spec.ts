import { METHOD_METADATA } from "@nestjs/common/constants";
import { RequestMethod } from "@nestjs/common";

import { ADMIN_ACCESS, DEMO_READ_METADATA_KEY } from "../../common/auth/demo-access";
import { ROLE } from "../../common/guards/roles.guard";
import type { PrismaService } from "../../common/prisma/prisma.service";
import { RefreshSessionType } from "../../generated/prisma/enums";
import { AdminAbandonedCartsController } from "../abandoned-carts/admin-abandoned-carts.controller";
import { AdminAuthController } from "../auth/admin-auth.controller";
import { AuthController } from "../auth/auth.controller";
import { AdminCatalogController } from "../catalog/admin-catalog.controller";
import { DiscountsController } from "../commerce/controllers/discounts.controller";
import { PaymentMethodsController } from "../commerce/controllers/payment-methods.controller";
import { PickupPointsController } from "../commerce/controllers/pickup-points.controller";
import { ShippingController } from "../commerce/controllers/shipping.controller";
import { CommerceRepository } from "../commerce/commerce.repository";
import { DiscountService } from "../commerce/services/discount.service";
import { AdminCustomersController } from "../customers/admin-customers.controller";
import { CustomersRepository } from "../customers/customers.repository";
import { customerListQuerySchema } from "../customers/customers.schemas";
import { CustomersService } from "../customers/customers.service";
import { InventoryController } from "../inventory/inventory.controller";
import { InventoryRepository } from "../inventory/inventory.repository";
import { inventoryHistoryQuerySchema } from "../inventory/inventory.schemas";
import { InventoryService } from "../inventory/inventory.service";
import { AdminPurchaseOrdersController } from "../purchase-orders/admin-purchase-orders.controller";
import { AdminSalesController } from "../sales/admin-sales.controller";
import { AdminStatisticsController } from "../statistics/admin-statistics.controller";
import { StatisticsRepository } from "../statistics/statistics.repository";
import { StatisticsService } from "../statistics/statistics.service";
import { AdminSuppliersController } from "../suppliers/admin-suppliers.controller";
import { DEMO_ORDER_WHERE, DEMO_SCOPE, dataScopeFor } from "./demo-scope";

const NAMESPACE = "crm-showcase:";
const CANARY = "visitor-canary";
const createdAt = new Date("2026-01-01T00:00:00.000Z");
const user = (adminAccess: "demo" | "owner") => ({ adminAccess, role: ROLE.ADMIN, sessionType: RefreshSessionType.ADMIN, userId: "admin" });
const request = (adminAccess: "demo" | "owner") => ({ user: user(adminAccess) }) as never;

describe("demo read matrix", () => {
  const controllers = [
    AdminAbandonedCartsController, AdminAuthController, AuthController, AdminCatalogController, DiscountsController,
    PaymentMethodsController, PickupPointsController, ShippingController, AdminCustomersController, InventoryController,
    AdminPurchaseOrdersController, AdminSalesController, AdminStatisticsController, AdminSuppliersController,
  ];

  it("exposes exactly the reviewed GET handlers to the demo administrator", () => {
    const allowed: string[] = [];
    for (const controller of controllers) {
      for (const name of Object.getOwnPropertyNames(controller.prototype)) {
        const handler = (controller.prototype as unknown as Record<string, unknown>)[name];
        if (typeof handler !== "function" || name === "constructor") continue;
        if (Reflect.getMetadata(DEMO_READ_METADATA_KEY, handler) !== true) continue;
        expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.GET);
        allowed.push(`${controller.name}.${name}`);
      }
    }
    expect(allowed.sort()).toEqual([
      "AdminAuthController.authProbe",
      "AdminCatalogController.categories",
      "AdminCatalogController.product",
      "AdminCatalogController.products",
      "AdminCatalogController.settings",
      "AdminCustomersController.get",
      "AdminCustomersController.list",
      "AdminSalesController.list",
      "AdminStatisticsController.getCoupons",
      "AdminStatisticsController.getCustomers",
      "AdminStatisticsController.getOverview",
      "AdminStatisticsController.getProducts",
      "AdminStatisticsController.getSales",
      "AuthController.me",
      "DiscountsController.coupons",
      "DiscountsController.shippingDiscounts",
      "InventoryController.history",
    ]);
  });

  it("scopes anything that is not an explicit owner to synthetic data", () => {
    expect(dataScopeFor(ADMIN_ACCESS.OWNER)).toBe(DEMO_SCOPE.ALL);
    expect(dataScopeFor(ADMIN_ACCESS.DEMO)).toBe(DEMO_SCOPE.DEMO);
    expect(dataScopeFor(undefined)).toBe(DEMO_SCOPE.DEMO);
  });
});

describe("demo customers", () => {
  const row = {
    id: `${NAMESPACE}customer`, fullName: "Cliente Demo", email: "crm-demo-1@example.invalid", phone: "000-000-0001", dniOrCuil: "00000001",
    tags: ["CRM-DEMO"], notes: `${CANARY} private note`, isAnonymized: false, createdAt, updatedAt: createdAt, firstInteractionDate: createdAt,
    address: null, orders: [{ id: `${NAMESPACE}order`, number: "CRM-DEMO-ORDER-1", createdAt, status: "CONFIRMED", total: "100.00", payment: { status: "PAID" } }],
  };

  function build() {
    const findMany = jest.fn().mockResolvedValue([row]);
    const count = jest.fn().mockResolvedValue(1);
    const findFirst = jest.fn().mockResolvedValue(row);
    const repository = new CustomersRepository({ customer: { findMany, count, findFirst } } as unknown as PrismaService);
    const service = new CustomersService(repository);
    return { controller: new AdminCustomersController(service), findFirst, findMany, count };
  }

  it("lists only synthetic customers, constrains search to that scope and omits private notes", async () => {
    const { controller, findMany, count } = build();
    const query = customerListQuerySchema.parse({ search: "visitor@example.test" });
    const result = await controller.list(query, request("demo"));

    expect(JSON.stringify(result)).not.toContain(CANARY);
    expect(result.items[0]).toMatchObject({ id: row.id, fullName: "Cliente Demo", summary: { ordersCount: 1, totalSpent: 100 } });
    expect(result.items[0]).not.toHaveProperty("notes");
    const where = findMany.mock.calls[0][0].where;
    expect(where.AND[0]).toEqual({ id: { startsWith: NAMESPACE }, tags: { has: "CRM-DEMO" } });
    expect(where.AND[1].OR).toBeDefined();
    expect(findMany.mock.calls[0][0].include.orders.where).toEqual(DEMO_ORDER_WHERE);
    expect(count).toHaveBeenCalledWith({ where });
  });

  it("returns a synthetic detail without notes and 404s for anything outside the scope", async () => {
    const { controller, findFirst } = build();
    const id = `${NAMESPACE}${"a".repeat(64)}`;
    const detail = await controller.get({ id }, request("demo"));
    expect(detail).not.toHaveProperty("notes");
    expect(findFirst.mock.calls[0][0].where).toEqual({ AND: [{ id: { startsWith: NAMESPACE }, tags: { has: "CRM-DEMO" } }, { id }] });

    findFirst.mockResolvedValueOnce(null);
    await expect(controller.get({ id: "real-visitor-customer" }, request("demo"))).rejects.toMatchObject({ response: { code: "CUSTOMER_NOT_FOUND" } });
  });

  it("keeps the owner list unscoped and with notes", async () => {
    const { controller, findMany } = build();
    const result = await controller.list(customerListQuerySchema.parse({}), request("owner"));
    expect(result.items[0]).toHaveProperty("notes");
    expect(findMany.mock.calls[0][0].where).toEqual({});
  });
});

describe("demo inventory history", () => {
  const item = {
    id: `${NAMESPACE}movement`, actorId: `${CANARY}-admin`, reason: `${CANARY} reason`, operation: "SUBTRACT", origin: "checkout", productId: "p1",
    variantId: "v1", delta: -1, resultingQuantity: 4, stockMode: "TRACKED", createdAt, product: { name: "Producto" }, variant: { name: "Variante" },
  };

  it("reads only synthetic movements and hides actors and reasons; the owner is unchanged", async () => {
    const findMany = jest.fn().mockResolvedValue([item]);
    const count = jest.fn().mockResolvedValue(1);
    const prisma = { inventoryHistory: { findMany, count }, $transaction: (results: Promise<unknown>[]) => Promise.all(results) } as unknown as PrismaService;
    const controller = new InventoryController(new InventoryService(new InventoryRepository(prisma)));
    const query = inventoryHistoryQuerySchema.parse({});

    const demo = await controller.history(query, request("demo"));
    expect(JSON.stringify(demo)).not.toContain(CANARY);
    expect(demo.items[0]).toMatchObject({ actor: "System", productName: "Producto" });
    expect(findMany.mock.calls[0][0].where).toEqual({ id: { startsWith: NAMESPACE } });

    const owner = await controller.history(query, request("owner"));
    expect(JSON.stringify(owner)).toContain(CANARY);
    expect(findMany.mock.calls[1][0].where).toEqual({});
  });
});

describe("demo coupons", () => {
  it("lists only synthetic coupons, hides real redemption counts and timestamps, and redacts history actors", async () => {
    const realRedemptionAt = new Date("2026-01-02T12:34:56.000Z");
    const redemptions = [
      { order: { id: `${NAMESPACE}order`, number: "CRM-DEMO-ORDER-1" } },
      { order: { id: `${CANARY}-order`, number: "ORDER-2" } },
    ];
    const coupon = {
      id: `${NAMESPACE}coupon`, code: "CRM-DEMO-COUPON-1", createdAt, updatedAt: realRedemptionAt, deletedAt: null, status: "ACTIVE", discountType: "PERCENTAGE",
      discountValue: "10", targetType: "ALL_STORE", canCombineWithPromotions: true, includeShippingCost: false, minimumCartAmount: "0", usageCount: redemptions.length,
      customerLimitType: "UNLIMITED", customerUsageLimit: null, dateLimitType: "UNLIMITED", startDate: null, endDate: null, maxDiscountType: "NONE", maxDiscountAmount: null,
      totalUsageLimitType: "UNLIMITED", totalUsageLimit: null, categories: [], products: [],
      history: [{ id: "h1", action: "CREATED", createdAt, actorName: `${CANARY} admin` }],
    };
    const findMany = jest.fn(async ({ select }: {
      where: object;
      select: { updatedAt: boolean; usageCount: boolean; _count?: { select: { redemptions: { where: { order: typeof DEMO_ORDER_WHERE } } } } };
    }) => {
      if (select.usageCount) return [coupon];
      const where = select._count?.select.redemptions.where.order;
      const count = redemptions.filter(({ order }) => !where || (
        order.id.startsWith(where.id.startsWith) && order.number.startsWith(where.number.startsWith)
      )).length;
      return [{ ...coupon, updatedAt: select.updatedAt ? coupon.updatedAt : undefined, usageCount: undefined, _count: { redemptions: count } }];
    });
    const repository = new CommerceRepository({ coupon: { findMany } } as unknown as PrismaService);
    const controller = new DiscountsController(new DiscountService(repository));

    const demo = await controller.coupons(request("demo"));
    expect(JSON.stringify(demo)).not.toContain(CANARY);
    expect(demo[0]).toMatchObject({ code: "CRM-DEMO-COUPON-1", usageCount: 1, updatedAt: createdAt.toISOString(), history: [{ userName: "System" }] });
    expect(findMany.mock.calls[0]?.[0].where).toEqual({ id: { startsWith: NAMESPACE }, code: { startsWith: "CRM-DEMO-COUPON-" }, deletedAt: null });
    expect(findMany.mock.calls[0]?.[0].select).toMatchObject({ updatedAt: false, usageCount: false, _count: { select: { redemptions: { where: { order: DEMO_ORDER_WHERE } } } } });

    const owner = await controller.coupons(request("owner"));
    expect(JSON.stringify(owner)).toContain(CANARY);
    expect(owner[0]).toMatchObject({ usageCount: 2, updatedAt: realRedemptionAt.toISOString() });
    expect(findMany.mock.calls[1]?.[0].where).toEqual({ deletedAt: null });
  });
});

describe("demo statistics", () => {
  const aggregate = jest.fn().mockResolvedValue({ _count: { _all: 2 }, _sum: { total: "250.00" } });
  const orderGroupBy = jest.fn().mockImplementation(async ({ by }: { by: string[] }) => by[0] === "customerId"
    ? [{ customerId: `${NAMESPACE}customer`, _count: { _all: 2 }, _sum: { total: "250.00" } }]
    : [{ couponCode: null, deliveryType: "PICKUP", _count: { _all: 2 }, _sum: { total: "250.00" } }]);
  const customerFindMany = jest.fn().mockResolvedValue([{ id: `${NAMESPACE}customer`, fullName: "Cliente Demo", email: "crm-demo-1@example.invalid" }]);
  const queryRaw = jest.fn().mockResolvedValue([]);
  const sessionCount = jest.fn().mockResolvedValue(3);
  const emptyGroup = jest.fn().mockResolvedValue([]);
  const prisma = {
    order: { aggregate, groupBy: orderGroupBy },
    orderPayment: { groupBy: emptyGroup },
    orderItem: { groupBy: emptyGroup },
    couponRedemption: { groupBy: emptyGroup },
    customer: { findMany: customerFindMany },
    product: { findMany: jest.fn().mockResolvedValue([]) },
    checkoutSession: { count: sessionCount },
    $queryRaw: queryRaw,
  } as unknown as PrismaService;
  const controller = new AdminStatisticsController(new StatisticsService(new StatisticsRepository(prisma)));
  const query = { period: "all-time" } as never;

  beforeEach(() => jest.clearAllMocks());

  const orderScoped = (call: unknown[]) => JSON.stringify(call).includes(`"startsWith":"${NAMESPACE}"`) && JSON.stringify(call).includes('"startsWith":"CRM-DEMO-ORDER-"');

  it("restricts every aggregate and drilldown to synthetic orders, sessions and customers for the demo administrator", async () => {
    const demo = request("demo");
    await controller.getOverview(query, demo);
    await controller.getSales(query, demo);
    await controller.getProducts(query, demo);
    const customers = await controller.getCustomers(query, demo);
    await controller.getCoupons(query, demo);

    for (const call of aggregate.mock.calls) expect(orderScoped(call)).toBe(true);
    for (const call of orderGroupBy.mock.calls) expect(orderScoped(call)).toBe(true);
    for (const call of emptyGroup.mock.calls) expect(JSON.stringify(call)).toContain('"startsWith":"CRM-DEMO-ORDER-"');
    expect(sessionCount).toHaveBeenCalledWith({ where: expect.objectContaining({ id: { startsWith: NAMESPACE } }) });
    for (const [sql] of queryRaw.mock.calls) {
      expect(sql.values).toEqual(expect.arrayContaining([`${NAMESPACE}%`, "CRM-DEMO-ORDER-%"]));
    }
    const lookup = customerFindMany.mock.calls[0][0];
    expect(lookup.where).toMatchObject({ tags: { has: "CRM-DEMO" } });
    expect(lookup.select).not.toHaveProperty("user");
    expect(JSON.stringify(customers)).toContain("crm-demo-1@example.invalid");
  });

  it("leaves owner statistics unscoped", async () => {
    await controller.getOverview(query, request("owner"));
    await controller.getCustomers(query, request("owner"));

    expect(JSON.stringify(aggregate.mock.calls)).not.toContain(NAMESPACE);
    expect(sessionCount).toHaveBeenCalledWith({ where: expect.not.objectContaining({ id: expect.anything() }) });
    expect(customerFindMany.mock.calls[0][0].select).toHaveProperty("user");
  });
});
