import type { PrismaService } from "../../common/prisma/prisma.service";
import { ROLE } from "../../common/guards/roles.guard";
import { RefreshSessionType } from "../../generated/prisma/enums";
import type { PaymentUnknownResolutionService } from "../payments/payment-unknown-resolution.service";
import { AdminSalesController } from "./admin-sales.controller";
import { SalesRepository } from "./sales.repository";
import { salesListQuerySchema } from "./sales.schemas";
import type { SalesService } from "./sales.service";

describe("demo sales list", () => {
  it("uses a fixture-only query and an explicit response projection, while owner reads are unchanged", async () => {
    const createdAt = new Date("2026-01-01T00:00:00.000Z");
    const row = {
      id: "crm-showcase:fixture", number: "CRM-DEMO-ORDER-1", createdAt, updatedAt: createdAt,
      currency: "ARS", deliveryType: "PICKUP", isArchived: false, shippingStatus: "PICKUP", status: "CONFIRMED", total: "100.00",
      items: [{ quantity: 2 }], payment: { status: "PAID", providerOrderId: "private-provider-id" },
      customerEmail: "visitor@example.test", internalNotes: "private note",
      shippingAddressSnapshot: { street: "Private address" },
    };
    const findMany = jest.fn().mockResolvedValue([row]);
    const count = jest.fn().mockResolvedValue(1);
    const repo = new SalesRepository({
      order: { findMany, count },
      $transaction: (results: Promise<unknown>[]) => Promise.all(results),
    } as unknown as PrismaService);
    const ownerList = jest.fn().mockResolvedValue({ items: ["unchanged"] });
    const controller = new AdminSalesController({ list: ownerList } as unknown as SalesService, {} as PaymentUnknownResolutionService, repo);
    const query = salesListQuerySchema.parse({ search: "visitor@example.test", sortBy: "customerName" });
    const request = (adminAccess: "demo" | "owner") => ({
      user: { adminAccess, role: ROLE.ADMIN, sessionType: RefreshSessionType.ADMIN, userId: "admin" },
    }) as Parameters<AdminSalesController["list"]>[1];

    await expect(controller.list(query, request("demo"))).resolves.toEqual({
      page: 1, limit: 20, total: 1,
      items: [{
        id: row.id, number: row.number, createdAt: createdAt.toISOString(), updatedAt: createdAt.toISOString(),
        currency: "ARS", deliveryType: "PICKUP", isArchived: false, shippingStatus: "PICKUP", status: "CONFIRMED", total: 100,
        itemCount: 2, paymentStatus: "PAID", customer: { email: "redacted@example.invalid", firstName: "Cliente", lastName: "Demo" },
      }],
    });
    const where = {
      id: { startsWith: "crm-showcase:" },
      number: { startsWith: "CRM-DEMO-ORDER-", contains: query.search, mode: "insensitive" },
    };
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where, orderBy: [{ number: "desc" }, { id: "desc" }],
      select: {
        id: true, number: true, createdAt: true, updatedAt: true, currency: true, deliveryType: true,
        isArchived: true, shippingStatus: true, status: true, total: true,
        items: { select: { quantity: true } }, payment: { select: { status: true } },
      },
    }));
    expect(count).toHaveBeenCalledWith({ where });
    expect(ownerList).not.toHaveBeenCalled();

    await expect(controller.list(query, request("owner"))).resolves.toEqual({ items: ["unchanged"] });
    expect(ownerList).toHaveBeenCalledWith(query);
    expect(findMany).toHaveBeenCalledTimes(1);
  });
});
