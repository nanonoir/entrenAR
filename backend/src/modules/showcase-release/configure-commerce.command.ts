import type { Prisma } from "../../generated/prisma/client";
import { PaymentMethodStatus, PickupCostType, PickupCoverageType, PickupPointStatus, ShippingProviderStatus } from "../../generated/prisma/enums";
import { assertProfileMatchesCommerceValidators, DEMO_PAYMENT, DEMO_PICKUP, DEMO_SHIPPING } from "./demo-commerce-profile";
import { authorizeReleaseTarget, parseFlags, reportReleaseTarget, runGuardedRelease, type GuardedReleaseDeps } from "./release-target";

export const CONFIGURE_COMMERCE_PURPOSE = "showcase-configure-commerce";

export interface ConfigureCommerceResult {
  status: "created" | "unchanged";
  /** Families written by this run (empty on a no-op). */
  created: Array<"payment" | "shipping" | "pickup">;
}

const reject = (reason: string): never => { throw new Error(`Commerce configuration rejected: ${reason}.`); };

/** Key-order-independent serialization for JSON columns. */
function canon(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canon).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, inner]) => `${JSON.stringify(key)}:${canon(inner)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}
const money = (value: unknown): string | null => (value === null || value === undefined ? null : Number(String(value)).toFixed(2));

/**
 * Checks and writes inside the caller's gated transaction. Every family is validated before the first write.
 * Absent canonical rows are created; exact rows are left alone; any other state (unexpected active rows,
 * unknown payment configuration, partial or drifted canonical rows) is rejected without cleanup.
 */
export async function configureCommerce(tx: Prisma.TransactionClient): Promise<ConfigureCommerceResult> {
  assertProfileMatchesCommerceValidators();

  const [payments, providers, bands, pickups, schedules] = await Promise.all([
    tx.paymentMethodConfig.findMany(),
    tx.shippingProvider.findMany(),
    tx.weightBand.findMany(),
    tx.pickupPoint.findMany(),
    tx.pickupPointSchedule.findMany(),
  ]);

  // Unexpected state outside the canonical rows.
  for (const row of payments) {
    if (row.id === DEMO_PAYMENT.id) continue;
    if (row.status !== PaymentMethodStatus.INACTIVE || row.selectedOptionId !== null || (row.bankConfig !== null && row.bankConfig !== undefined)) return reject("an unexpected payment method is active or configured");
  }
  for (const row of providers) if (row.id !== DEMO_SHIPPING.id && row.status === ShippingProviderStatus.ACTIVE) return reject("an unexpected shipping provider is active");
  for (const row of pickups) if (row.id !== DEMO_PICKUP.id && (row.status === PickupPointStatus.ACTIVE || row.isMain)) return reject("an unexpected pickup point is active or main");

  const payment = payments.find((row) => row.id === DEMO_PAYMENT.id);
  const provider = providers.find((row) => row.id === DEMO_SHIPPING.id);
  const providerBands = bands.filter((row) => row.shippingProviderId === DEMO_SHIPPING.id);
  const pickup = pickups.find((row) => row.id === DEMO_PICKUP.id);
  const pickupSchedules = schedules.filter((row) => row.pickupPointId === DEMO_PICKUP.id);

  const paymentExact = payment !== undefined
    && payment.name === DEMO_PAYMENT.name && payment.description === DEMO_PAYMENT.description && payment.logoSrc === DEMO_PAYMENT.logoSrc
    && canon(payment.acceptedMethods) === canon(DEMO_PAYMENT.acceptedMethods) && canon(payment.options) === canon(DEMO_PAYMENT.options)
    && payment.status === PaymentMethodStatus.ACTIVE && payment.selectedOptionId === DEMO_PAYMENT.selectedOptionId && (payment.bankConfig === null || payment.bankConfig === undefined);

  const origin = DEMO_SHIPPING.origin;
  const shippingExact = provider !== undefined
    && provider.name === DEMO_SHIPPING.name && provider.status === ShippingProviderStatus.ACTIVE && canon(provider.enabledModalities) === canon(DEMO_SHIPPING.enabledModalities)
    && provider.originSenderName === origin.senderName && provider.originEmail === origin.email && provider.originPhone === origin.phone
    && provider.originStreet === origin.street && provider.originNumber === origin.number && provider.originCity === origin.city
    && provider.originProvince === origin.province && provider.originPostalCode === origin.postalCode
    && [provider.originCuitCuil, provider.originFloor, provider.originApartment, provider.originReference].every((value) => (value ?? null) === null)
    && money(provider.freeShippingThreshold) === null
    && providerBands.length === DEMO_SHIPPING.weightBands.length
    && DEMO_SHIPPING.weightBands.every((expected) => {
      const band = providerBands.find((row) => row.id === expected.id);
      return band !== undefined && band.minWeightGrams === expected.minWeightGrams && band.maxWeightGrams === expected.maxWeightGrams && money(band.cost) === expected.cost && band.sortOrder === expected.sortOrder;
    });

  const pickupExact = pickup !== undefined
    && pickup.name === DEMO_PICKUP.name && pickup.status === PickupPointStatus.ACTIVE && pickup.isMain === DEMO_PICKUP.isMain
    && pickup.street === DEMO_PICKUP.street && pickup.number === DEMO_PICKUP.number && pickup.city === DEMO_PICKUP.city
    && pickup.province === DEMO_PICKUP.province && pickup.postalCode === DEMO_PICKUP.postalCode
    && pickup.contactName === DEMO_PICKUP.contactName && pickup.contactEmail === DEMO_PICKUP.contactEmail && pickup.contactPhone === DEMO_PICKUP.contactPhone
    && pickup.preparationHours === DEMO_PICKUP.preparationHours && pickup.costType === PickupCostType.FREE && money(pickup.fixedCost) === null
    && pickup.coverageType === PickupCoverageType.ALL && canon(pickup.provinces) === canon([])
    && pickupSchedules.length === DEMO_PICKUP.schedules.length
    && DEMO_PICKUP.schedules.every((expected) => {
      const row = pickupSchedules.find((candidate) => candidate.id === expected.id);
      return row !== undefined && row.dayOfWeek === expected.dayOfWeek && row.opensAt === expected.opensAt && row.closesAt === expected.closesAt && row.sortOrder === expected.sortOrder;
    });

  // A family is either entirely absent (create) or exactly canonical (leave); anything else is drift.
  const paymentAbsent = payment === undefined;
  const shippingAbsent = provider === undefined && providerBands.length === 0;
  const pickupAbsent = pickup === undefined && pickupSchedules.length === 0;
  if (!paymentAbsent && !paymentExact) return reject("the Mercado Pago configuration differs from the showcase profile");
  if (!shippingAbsent && !shippingExact) return reject("the shipping configuration differs from the showcase profile");
  if (!pickupAbsent && !pickupExact) return reject("the pickup configuration differs from the showcase profile");

  const created: ConfigureCommerceResult["created"] = [];
  if (paymentAbsent) {
    await tx.paymentMethodConfig.create({ data: {
      id: DEMO_PAYMENT.id, name: DEMO_PAYMENT.name, description: DEMO_PAYMENT.description, logoSrc: DEMO_PAYMENT.logoSrc,
      acceptedMethods: [...DEMO_PAYMENT.acceptedMethods], options: DEMO_PAYMENT.options.map((option) => ({ ...option })),
      selectedOptionId: DEMO_PAYMENT.selectedOptionId, status: PaymentMethodStatus.ACTIVE,
    } });
    created.push("payment");
  }
  if (shippingAbsent) {
    await tx.shippingProvider.create({ data: {
      id: DEMO_SHIPPING.id, name: DEMO_SHIPPING.name, status: ShippingProviderStatus.ACTIVE, enabledModalities: [...DEMO_SHIPPING.enabledModalities],
      originSenderName: origin.senderName, originEmail: origin.email, originPhone: origin.phone, originStreet: origin.street, originNumber: origin.number,
      originCity: origin.city, originProvince: origin.province, originPostalCode: origin.postalCode,
    } });
    await tx.weightBand.createMany({ data: DEMO_SHIPPING.weightBands.map((band) => ({ ...band, shippingProviderId: DEMO_SHIPPING.id })) });
    created.push("shipping");
  }
  if (pickupAbsent) {
    const { schedules: rows, ...fields } = DEMO_PICKUP;
    await tx.pickupPoint.create({ data: { ...fields, status: PickupPointStatus.ACTIVE, costType: PickupCostType.FREE, coverageType: PickupCoverageType.ALL, fixedCost: null, provinces: [] } });
    await tx.pickupPointSchedule.createMany({ data: rows.map((row) => ({ ...row, pickupPointId: DEMO_PICKUP.id })) });
    created.push("pickup");
  }
  return { status: created.length === 0 ? "unchanged" : "created", created };
}

export async function runConfigureCommerceCommand(
  args: readonly string[],
  env: Record<string, string | undefined> = process.env,
  deps?: GuardedReleaseDeps,
): Promise<ConfigureCommerceResult & { fingerprint: string }> {
  const flags = parseFlags(args, ["--authorization", "--confirm-db-fingerprint", "--run-root"], ["--ca-file"]);
  const caFile = flags.get("--ca-file");
  const target = await authorizeReleaseTarget({
    purpose: CONFIGURE_COMMERCE_PURPOSE,
    authorizationPath: flags.get("--authorization")!,
    runRoot: flags.get("--run-root")!,
    confirmedFingerprint: flags.get("--confirm-db-fingerprint")!,
    ...(caFile === undefined ? {} : { caFile }),
    env,
  });
  const result = await runGuardedRelease(target, (tx) => configureCommerce(tx), deps);
  return { ...result, fingerprint: reportReleaseTarget(target).fingerprint };
}
