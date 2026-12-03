import {
  FIXED_WEIGHT_BANDS,
  PAYMENT_PROVIDER,
  PAYMENT_PROVIDER_DEFINITIONS,
  PICKUP_COST_TYPE,
  PICKUP_COVERAGE_TYPE,
  PICKUP_POINT_STATUS,
  PICKUP_WEEK_DAY,
  SHIPPING_MODALITY,
  SHIPPING_PROVIDER,
  SHIPPING_PROVIDER_STATUS,
} from "../commerce/commerce.constants";
import { paymentMethodUpdateSchemaFor } from "../commerce/schemas/payment.schemas";
import { pickupPointUpdateSchema, shippingProviderUpdateSchema } from "../commerce/schemas/shipping.schemas";
import { COMMERCE_DEFAULT_PREPARATION_HOURS } from "../showcase-reset/fixtures/catalog-commerce-baseline";

/**
 * Release-owned production showcase commerce profile (design section C). Uses the canonical provider/band
 * definitions and the same Zod validators as the admin commerce API. Everything here is fictitious.
 */
export const DEMO_PAYMENT_ID = PAYMENT_PROVIDER.MERCADO_PAGO;
export const DEMO_PAYMENT_OPTION_ID = "mp-instant";
export const DEMO_SHIPPING_ID = SHIPPING_PROVIDER.ANDREANI;
export const DEMO_PICKUP_ID = "retiro-principal";

/** Fixed ARS tariffs per canonical band, in band order. */
const BAND_COSTS = ["1500.00", "1800.00", "2200.00", "2600.00", "3200.00"] as const;
const PICKUP_DAYS = [PICKUP_WEEK_DAY.MONDAY, PICKUP_WEEK_DAY.TUESDAY, PICKUP_WEEK_DAY.WEDNESDAY, PICKUP_WEEK_DAY.THURSDAY, PICKUP_WEEK_DAY.FRIDAY] as const;

const provider = PAYMENT_PROVIDER_DEFINITIONS.find((candidate) => candidate.id === DEMO_PAYMENT_ID);
if (!provider || !provider.options.some((option) => option.id === DEMO_PAYMENT_OPTION_ID)) throw new Error("Canonical Mercado Pago option is missing.");

export const DEMO_PAYMENT = {
  id: DEMO_PAYMENT_ID,
  name: provider.name,
  description: provider.description,
  logoSrc: provider.logoSrc,
  acceptedMethods: [...provider.acceptedMethods],
  options: provider.options.map((option) => ({ ...option })),
  selectedOptionId: DEMO_PAYMENT_OPTION_ID,
  status: "ACTIVE" as const,
} as const;

export const DEMO_SHIPPING = {
  id: DEMO_SHIPPING_ID,
  name: "Andreani ficticio DEMO sin despacho real",
  status: "ACTIVE" as const,
  enabledModalities: [SHIPPING_MODALITY.HOME_DELIVERY] as string[],
  origin: {
    senderName: "Origen ficticio DEMO",
    email: "origen-demo@example.invalid",
    phone: "+54 11 0000-0000",
    street: "Calle Ficticia DEMO",
    number: "100",
    city: "Ciudad Demo",
    province: "Buenos Aires",
    postalCode: "1000",
  },
  weightBands: FIXED_WEIGHT_BANDS.map((band, index) => ({
    id: `${DEMO_SHIPPING_ID}-${band.id}`,
    minWeightGrams: band.minGrams,
    maxWeightGrams: band.maxGrams as number | null,
    cost: BAND_COSTS[index]!,
    sortOrder: index + 1,
  })),
} as const;

export const DEMO_PICKUP = {
  id: DEMO_PICKUP_ID,
  name: "Retiro ficticio DEMO sin entrega real",
  status: "ACTIVE" as const,
  isMain: true,
  street: "Calle Ficticia DEMO",
  number: "100",
  city: "Ciudad Demo",
  province: "Buenos Aires",
  postalCode: "1000",
  contactName: "Persona ficticia DEMO",
  contactEmail: "retiro-demo@example.invalid",
  contactPhone: "+54 11 0000-0000",
  preparationHours: COMMERCE_DEFAULT_PREPARATION_HOURS,
  costType: "FREE" as const,
  coverageType: "ALL" as const,
  schedules: PICKUP_DAYS.map((dayOfWeek, index) => ({ id: `${DEMO_PICKUP_ID}-${dayOfWeek}`, dayOfWeek, opensAt: "09:00", closesAt: "18:00", sortOrder: index })),
} as const;

/** Throws when the profile violates the canonical admin validators. Called by tests and the command. */
export function assertProfileMatchesCommerceValidators(): void {
  const payment = paymentMethodUpdateSchemaFor(DEMO_PAYMENT_ID).safeParse({ status: "active", selectedOptionId: DEMO_PAYMENT.selectedOptionId });
  const shipping = shippingProviderUpdateSchema.safeParse({
    status: SHIPPING_PROVIDER_STATUS.ACTIVE,
    enabledModalities: DEMO_SHIPPING.enabledModalities,
    origin: DEMO_SHIPPING.origin,
    weightRanges: DEMO_SHIPPING.weightBands.map((band) => ({ id: band.id.slice(DEMO_SHIPPING_ID.length + 1), minGrams: band.minWeightGrams, maxGrams: band.maxWeightGrams, cost: Number(band.cost) })),
  });
  const pickup = pickupPointUpdateSchema.safeParse({
    status: PICKUP_POINT_STATUS.ACTIVE,
    isMain: true,
    name: DEMO_PICKUP.name,
    address: { street: DEMO_PICKUP.street, number: DEMO_PICKUP.number, city: DEMO_PICKUP.city, province: DEMO_PICKUP.province, postalCode: DEMO_PICKUP.postalCode },
    contactName: DEMO_PICKUP.contactName,
    contactEmail: DEMO_PICKUP.contactEmail,
    contactPhone: DEMO_PICKUP.contactPhone,
    preparationHours: DEMO_PICKUP.preparationHours,
    costType: PICKUP_COST_TYPE.FREE,
    coverageType: PICKUP_COVERAGE_TYPE.ALL,
    provinces: [],
    schedule: DEMO_PICKUP.schedules.map((row) => ({ day: row.dayOfWeek, from: row.opensAt, to: row.closesAt })),
  });
  if (!payment.success || !shipping.success || !pickup.success) throw new Error("Showcase commerce profile violates the canonical commerce validators.");
}
