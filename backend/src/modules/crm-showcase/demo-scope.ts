import { ADMIN_ACCESS, type AdminAccess } from "../../common/auth/demo-access";
import { Prisma } from "../../generated/prisma/client";
import { SHOWCASE_NAMESPACE } from "./scenario";

/**
 * Read scopes for the restricted demo administrator. Every demo projection must
 * be constrained by these predicates so that rows created by real visitors
 * (orders, customers, checkout sessions, inventory movements, coupons) never
 * reach a demo response, including aggregates and drilldowns.
 */
export const DEMO_ORDER_NUMBER_PREFIX = "CRM-DEMO-ORDER-";
export const DEMO_CUSTOMER_TAG = "CRM-DEMO";
export const DEMO_COUPON_CODE_PREFIX = "CRM-DEMO-COUPON-";

export const DEMO_ORDER_WHERE = {
  id: { startsWith: SHOWCASE_NAMESPACE },
  number: { startsWith: DEMO_ORDER_NUMBER_PREFIX },
} as const satisfies Prisma.OrderWhereInput;

export const DEMO_CUSTOMER_WHERE = {
  id: { startsWith: SHOWCASE_NAMESPACE },
  tags: { has: DEMO_CUSTOMER_TAG },
} as const satisfies Prisma.CustomerWhereInput;

export const DEMO_COUPON_WHERE = {
  id: { startsWith: SHOWCASE_NAMESPACE },
  code: { startsWith: DEMO_COUPON_CODE_PREFIX },
} as const satisfies Prisma.CouponWhereInput;

export const DEMO_INVENTORY_HISTORY_WHERE = {
  id: { startsWith: SHOWCASE_NAMESPACE },
} as const satisfies Prisma.InventoryHistoryWhereInput;

export const DEMO_CHECKOUT_SESSION_WHERE = {
  id: { startsWith: SHOWCASE_NAMESPACE },
} as const satisfies Prisma.CheckoutSessionWhereInput;

/** Raw SQL equivalent of DEMO_ORDER_WHERE for queries that alias "Order" as o. */
export const DEMO_ORDER_SQL = Prisma.sql`o."id" LIKE ${`${SHOWCASE_NAMESPACE}%`} AND o."number" LIKE ${`${DEMO_ORDER_NUMBER_PREFIX}%`}`;

export const DEMO_SCOPE = { ALL: "all", DEMO: "demo" } as const;
export type DataScope = (typeof DEMO_SCOPE)[keyof typeof DEMO_SCOPE];

/** Fails closed: anything that is not an explicit owner reads synthetic data only. */
export function dataScopeFor(access: AdminAccess | undefined): DataScope {
  return access === ADMIN_ACCESS.OWNER ? DEMO_SCOPE.ALL : DEMO_SCOPE.DEMO;
}
