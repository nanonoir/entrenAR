import { ForbiddenException, type ExecutionContext } from "@nestjs/common";
import { Reflector } from "@nestjs/core";

import { AdminAbandonedCartsController } from "../../modules/abandoned-carts/admin-abandoned-carts.controller";
import { AdminAuthController } from "../../modules/auth/admin-auth.controller";
import { AuthController } from "../../modules/auth/auth.controller";
import { AdminCatalogController } from "../../modules/catalog/admin-catalog.controller";
import { DiscountsController } from "../../modules/commerce/controllers/discounts.controller";
import { AdminCustomersController } from "../../modules/customers/admin-customers.controller";
import { InventoryController } from "../../modules/inventory/inventory.controller";
import { AdminPurchaseOrdersController } from "../../modules/purchase-orders/admin-purchase-orders.controller";
import { AdminSalesController } from "../../modules/sales/admin-sales.controller";
import { AdminStatisticsController } from "../../modules/statistics/admin-statistics.controller";
import { AdminSuppliersController } from "../../modules/suppliers/admin-suppliers.controller";
import { ADMIN_ACCESS, type AdminAccess, resolveAdminAccess } from "../auth/demo-access";
import { DemoAccessGuard } from "./demo-access.guard";
import { ROLE, type Role } from "./roles.guard";

const guard = new DemoAccessGuard(new Reflector());
const demo = { adminAccess: ADMIN_ACCESS.DEMO, role: ROLE.ADMIN } as const;

function context(method: string, handler: Function, user?: { adminAccess?: AdminAccess; role: Role }) {
  return {
    getHandler: () => handler,
    switchToHttp: () => ({ getRequest: () => ({ method, user }) }),
  } as unknown as ExecutionContext;
}

describe("DemoAccessGuard", () => {
  it.each([
    AdminAuthController.prototype.authProbe,
    AuthController.prototype.me,
    AdminCatalogController.prototype.products,
    AdminCatalogController.prototype.product,
    AdminCatalogController.prototype.categories,
    AdminCatalogController.prototype.settings,
    AdminSalesController.prototype.list,
    DiscountsController.prototype.shippingDiscounts,
    // Reads below return projections restricted to synthetic CRM-DEMO data (see demo-read-projections.spec.ts).
    DiscountsController.prototype.coupons,
    AdminCustomersController.prototype.list,
    AdminCustomersController.prototype.get,
    InventoryController.prototype.history,
    AdminStatisticsController.prototype.getOverview,
    AdminStatisticsController.prototype.getSales,
    AdminStatisticsController.prototype.getProducts,
    AdminStatisticsController.prototype.getCustomers,
    AdminStatisticsController.prototype.getCoupons,
  ])("allows a reviewed GET handler and refuses other methods (%p)", (handler) => {
    expect(guard.canActivate(context("GET", handler, demo))).toBe(true);
    expect(() => guard.canActivate(context("POST", handler, demo))).toThrow(ForbiddenException);
  });

  it("lets the owner reach every reviewed demo read unchanged", () => {
    const owner = { role: ROLE.ADMIN, adminAccess: ADMIN_ACCESS.OWNER } as const;
    for (const handler of [AdminStatisticsController.prototype.getOverview, AdminCustomersController.prototype.list, DiscountsController.prototype.coupons]) {
      expect(guard.canActivate(context("GET", handler, owner))).toBe(true);
    }
  });

  it.each([
    ["POST", AuthController.prototype.changePassword],
    ["GET", AdminCustomersController.prototype.export],
    ["GET", AdminCustomersController.prototype.exportDetail],
    ["GET", AdminCustomersController.prototype.availability],
    ["GET", AdminAbandonedCartsController.prototype.list],
    ["GET", AdminAbandonedCartsController.prototype.get],
    ["GET", AdminSuppliersController.prototype.list],
    ["GET", AdminPurchaseOrdersController.prototype.list],
    ["GET", AdminSalesController.prototype.riskAlerts],
    ["GET", AdminSalesController.prototype.get],
    ["POST", AdminSalesController.prototype.addNote],
    ["PATCH", AdminCustomersController.prototype.updateNotes],
    ["DELETE", AdminCatalogController.prototype.deleteProduct],
    ["GET", () => undefined],
  ] as const)("denies unreviewed or sensitive %s handlers (%p)", (method, handler) => {
    expect(() => guard.canActivate(context(method, handler, demo))).toThrow(ForbiddenException);
  });

  it("denies unknown admin claims even on reviewed reads; leaves owner, customer and public traffic unchanged", () => {
    expect(() => guard.canActivate(context("GET", AuthController.prototype.me, { role: ROLE.ADMIN }))).toThrow(ForbiddenException);
    expect(guard.canActivate(context("GET", AdminSalesController.prototype.get, { role: ROLE.ADMIN, adminAccess: ADMIN_ACCESS.OWNER }))).toBe(true);
    expect(guard.canActivate(context("POST", AuthController.prototype.changePassword, { role: ROLE.CUSTOMER }))).toBe(true);
    expect(guard.canActivate(context("POST", AuthController.prototype.resetPassword))).toBe(true);
  });
});

describe("demo identity", () => {
  const identity = { ownerEmail: "owner@example.test", demoEmails: " Demo@Example.test , other@example.test " };

  it("recognizes only the explicitly configured showcase accounts, case-insensitively", () => {
    expect(resolveAdminAccess("DEMO@example.test", true, identity)).toBe(ADMIN_ACCESS.DEMO);
    expect(resolveAdminAccess("OWNER@example.test", true, identity)).toBe(ADMIN_ACCESS.OWNER);
    expect(resolveAdminAccess("unknown@example.test", true, identity)).toBeUndefined();
    expect(resolveAdminAccess("unknown@example.test", false, identity)).toBeUndefined();
    expect(resolveAdminAccess("owner@example.test", false)).toBe(ADMIN_ACCESS.OWNER);
  });

  it.each([
    {},
    { ownerEmail: identity.ownerEmail },
    { demoEmails: identity.demoEmails },
    { ...identity, demoEmails: `${identity.ownerEmail.toUpperCase()},demo@example.test` },
    { ...identity, demoEmails: "demo@example.test, typo" },
    { ...identity, ownerEmail: "invalid owner" },
  ])("fails closed on incomplete, malformed or overlapping config (%j)", (invalid) => {
    expect(resolveAdminAccess("demo@example.test", true, invalid)).toBeUndefined();
    expect(resolveAdminAccess("owner@example.test", true, invalid)).toBeUndefined();
    expect(resolveAdminAccess("owner@example.test", undefined, identity)).toBeUndefined();
  });
});
