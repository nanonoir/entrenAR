import { MutationGate } from "../../common/prisma/mutation-gate";
import type { PrismaService } from "../../common/prisma/prisma.service";
import { Prisma, type PrismaClient } from "../../generated/prisma/client";
import { OrderHistoryEventType } from "../../generated/prisma/enums";
import { digestGeneratedGraph, generatedGraph, HistoricalWriter } from "./historical-writer";
import { assembleScenario, COMPLETION_ID, digest, SHOWCASE_COUNTS, SHOWCASE_NAMESPACE, SHOWCASE_VERSION, type ScenarioInput } from "./scenario";
import { neonProvenance, type AuthorizedTarget, type NeonImportReceipt, type NeonReleaseEvidence } from "./target-policy";
import { runGuardedRelease, type AuthorizedReleaseTarget, type GuardedReleaseDeps } from "../showcase-release/release-target";

export const BASELINE_TABLES = ["Category", "Product", "ProductVariant", "ProductImage", "ProductCategory", "CatalogSettings", "InventoryHistory", "PaymentMethodConfig", "ShippingProvider", "WeightBand", "PickupPoint", "PickupPointSchedule", "ShippingDiscount", "ShippingDiscountCategory", "User", "UserAddress", "RefreshToken", "PasswordResetToken", "WishlistItem", "Customer", "CustomerAddress", "Supplier", "PurchaseOrder", "PurchaseOrderItem", "Coupon", "CouponCategory", "CouponProduct", "CouponHistory", "CouponRedemption", "Cart", "CartItem", "CheckoutSession", "CheckoutSessionHistory", "CheckoutIdempotencyKey", "Order", "OrderItem", "OrderPayment", "OrderHistory", "CartRecoverySettings"] as const;
export type Baseline = Record<string, Record<string, unknown>[]>;
export interface ShowcaseResult { status: string; destinationFingerprint: string; counts?: typeof SHOWCASE_COUNTS; manifestDigest?: string; }
export const FAULT_POINT = { AFTER_LEDGER: "after-ledger", AFTER_FLAGS: "after-flags" } as const;
export type FaultPoint = (typeof FAULT_POINT)[keyof typeof FAULT_POINT];

export class CrmShowcaseService {
  constructor(private readonly prisma: PrismaService, private readonly target: AuthorizedTarget) {}

  async run(input: ScenarioInput, testFault?: (point: FaultPoint) => void): Promise<ShowcaseResult> {
    const scenario = assembleScenario(input);
    return new MutationGate().runExclusive(this.prisma, async (tx) => {
      await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '120s'");
      await this.assertConnectedIdentity(tx);
      const marker = await tx.orderHistory.findUnique({ where: { id: COMPLETION_ID } });
      if (marker) {
        assertCompletionMarker(marker);
        return { status: "already-generated", destinationFingerprint: this.target.identity.fingerprint };
      }
      const baseline = await readBaseline(tx);
      assertBaselinePrerequisites(baseline, this.target.authorization.trustedOwner === true);
      if (digest(baseline) !== this.target.authorization.baselineDigest) throw new Error("Showcase baseline digest does not match authorization.");
      await assertPersistencePrerequisites(tx);
      const writer = new HistoricalWriter(this.prisma);
      const evidence = await writer.write(tx, scenario, baseline, testFault);
      await tx.orderHistory.create({ data: {
        id: COMPLETION_ID, orderId: scenario.id("order", 0), type: OrderHistoryEventType.NOTE_ADDED,
        title: "CRM showcase simulation complete", createdAt: input.referenceDate,
        metadata: json({ complete: true, version: SHOWCASE_VERSION, seed: input.seed, referenceInstant: input.referenceDate.toISOString(), baselineDigest: digest(baseline), manifestDigest: evidence.manifestDigest, counts: SHOWCASE_COUNTS, initialBalances: evidence.initialBalances }),
      } });
      return { status: "generated", destinationFingerprint: this.target.identity.fingerprint, counts: SHOWCASE_COUNTS, manifestDigest: evidence.manifestDigest };
    }, { timeout: 120_000, maxWait: 15_000, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  private async assertConnectedIdentity(tx: Prisma.TransactionClient): Promise<void> {
    const [identity] = await tx.$queryRaw<{ database: string; schema: string; address: string | null }[]>`SELECT current_database() AS database, current_schema() AS schema, inet_server_addr()::text AS address`;
    if (!identity || identity.database !== this.target.identity.database || identity.schema !== "public" || identity.address !== this.target.authorization.serverAddress) {
      throw new Error("Connected showcase destination does not match authorization.");
    }
  }
}

export function assertCompletionMarker(marker: { orderId: string; type: string; title: string; metadata: unknown; createdAt: Date }): void {
  const metadata = marker.metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) throw new Error("Malformed showcase completion marker.");
  const value = metadata as Record<string, unknown>;
  if (marker.type !== OrderHistoryEventType.NOTE_ADDED || marker.title !== "CRM showcase simulation complete" || !marker.orderId.startsWith(SHOWCASE_NAMESPACE) ||
      value.complete !== true || value.version !== SHOWCASE_VERSION || typeof value.seed !== "string" || !value.seed.trim() ||
      typeof value.referenceInstant !== "string" || value.referenceInstant !== marker.createdAt.toISOString() ||
      !/^[a-f0-9]{64}$/.test(String(value.baselineDigest)) || !/^[a-f0-9]{64}$/.test(String(value.manifestDigest)) ||
      digest(value.counts) !== digest(SHOWCASE_COUNTS) || !value.initialBalances || typeof value.initialBalances !== "object" || Array.isArray(value.initialBalances) ||
      !Object.keys(value.initialBalances).length || Object.entries(value.initialBalances).some(([key, balance]) => !key || balance !== null && (typeof balance !== "number" || !Number.isSafeInteger(balance) || balance < 0))) {
    throw new Error("Malformed showcase completion marker.");
  }
  if (assembleScenario({ seed: value.seed as string, referenceDate: marker.createdAt }).id("order", 0) !== marker.orderId) throw new Error("Malformed showcase completion marker.");
}

export async function readBaseline(tx: Prisma.TransactionClient): Promise<Baseline> {
  const baseline: Baseline = {};
  for (const table of BASELINE_TABLES) {
    // Identifiers are a static whitelist, never operator input. JSON normalizes decimals and dates across clients.
    const rows = await tx.$queryRawUnsafe<{ row: Record<string, unknown> }[]>(`SELECT row_to_json(t) AS row FROM public."${table}" t`);
    baseline[table] = rows.map(({ row }) => row).sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0);
  }
  return baseline;
}

export function assertBaselinePrerequisites(baseline: Baseline, preserveAdministrators = false): void {
  for (const rows of Object.values(baseline)) {
    if (rows.some((row) => Object.values(row).some((value) => typeof value === "string" && (value.startsWith(SHOWCASE_NAMESPACE) || /^CRM-DEMO-/i.test(value))))) {
      throw new Error("Showcase namespace collision or incomplete scenario.");
    }
  }
  const emptyTables = ["Customer", "CustomerAddress", "Order", "OrderItem", "OrderPayment", "OrderHistory", "Supplier", "PurchaseOrder", "PurchaseOrderItem", "Cart", "CartItem", "CheckoutSession", "CheckoutSessionHistory", "CheckoutIdempotencyKey", "Coupon", "CouponHistory", "CouponRedemption", "RefreshToken", "PasswordResetToken", "UserAddress", "WishlistItem"];
  const requiredEmpty = preserveAdministrators ? emptyTables.filter((table) => !["RefreshToken", "PasswordResetToken"].includes(table)) : emptyTables;
  if (requiredEmpty.some((table) => baseline[table]?.length)) throw new Error("Showcase requires an uncontaminated commercial baseline without sessions or personal data.");
  if (baseline.User?.some((user) => user.role !== "ADMIN" || !preserveAdministrators && (typeof user.email !== "string" || !/@example\.(invalid|com|test)$/.test(user.email) || ["firstName", "lastName", "dni", "phone", "birthDate"].some((key) => user[key] != null)))) {
    throw new Error("Showcase baseline contains unverified personal data.");
  }
  if (preserveAdministrators) {
    const administrators = new Set(baseline.User?.map((user) => user.id));
    if ([...(baseline.RefreshToken ?? []), ...(baseline.PasswordResetToken ?? [])].some((token) => !administrators.has(token.userId))) {
      throw new Error("Preserved authentication tokens must belong to baseline administrators.");
    }
  }
  if (!baseline.Product?.length || !baseline.ProductVariant?.length || !baseline.ProductImage?.length || !baseline.ProductCategory?.length) throw new Error("Imported catalog prerequisites are missing.");
  if (!baseline.PaymentMethodConfig?.some((row) => row.status === "ACTIVE") || !baseline.ShippingProvider?.some((row) => row.status === "ACTIVE") || !baseline.PickupPoint?.some((row) => row.status === "ACTIVE")) {
    throw new Error("Showcase requires active payment, shipping and pickup configuration; configuration repair is outside scope.");
  }
}

async function assertPersistencePrerequisites(tx: Prisma.TransactionClient): Promise<void> {
  const triggers = await tx.$queryRaw<{ name: string }[]>`SELECT t.tgname AS name FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND NOT t.tgisinternal AND t.tgenabled IN ('O','A')`;
  for (const name of ["InventoryHistory_append_only", "Order_snapshot_immutable", "OrderItem_snapshot_immutable", "OrderPayment_snapshot_immutable"]) {
    if (!triggers.some((row) => row.name === name)) throw new Error("Showcase immutable persistence prerequisites are missing.");
  }
  const constraints = await tx.$queryRaw<{ name: string }[]>`SELECT conname AS name FROM pg_constraint WHERE connamespace='public'::regnamespace AND convalidated`;
  for (const name of ["Order_inventoryPolicy_inventoryEffectId_check", "OrderItem_line_subtotal_check", "ProductVariant_stockState_check", "InventoryHistory_compensatesMovementId_fkey"]) {
    if (!constraints.some((row) => row.name === name)) throw new Error("Showcase persistence constraints are missing.");
  }
}

export function json(value: unknown): Prisma.InputJsonValue { return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue; }

// ---------------------------------------------------------------------------------------------------------------
// Neon release purpose (`crm-showcase-neon-release`). Target identity comes from the shared release guard; this
// section owns the pristine-target contract, the digest binding and the completion provenance.
// ---------------------------------------------------------------------------------------------------------------

/** Pre-auth, pre-traffic: no tokens, visitor or commercial rows. `User` is checked separately (must be empty). */
const NEON_EMPTY_TABLES = ["User", "UserAddress", "RefreshToken", "PasswordResetToken", "WishlistItem", "Customer", "CustomerAddress", "Supplier", "PurchaseOrder", "PurchaseOrderItem", "Coupon", "CouponCategory", "CouponProduct", "CouponHistory", "CouponRedemption", "Cart", "CartItem", "CheckoutSession", "CheckoutSessionHistory", "CheckoutIdempotencyKey", "Order", "OrderItem", "OrderPayment", "OrderHistory"] as const;
/** Not part of `readBaseline`; counted under the gate. Generation precedes baseline capture and any traffic. */
const NEON_EMPTY_EXTRA_TABLES = ["PaymentAttempt", "PaymentNotification", "ScheduledWork", "ShowcaseResetDay", "ShowcaseStockBaselineRow", "ShowcaseStockBaseline"] as const;
const NEON_PAYMENT_METHOD_ID = "mercado-pago";
const NEON_PAYMENT_OPTION_ID = "mp-instant";

export interface NeonInspectResult {
  status: "inspected";
  destinationFingerprint: string;
  baselineDigest: string;
  completionMarker: "absent" | "present";
  /** `satisfied` or a list of failed prerequisite codes; never row contents. */
  prerequisites: "satisfied" | string[];
  persistence: "satisfied" | "missing";
  counts: Record<string, number>;
}

/** Failed prerequisite codes for a pristine post-import, post-commerce, pre-auth target. Pure and content-free. */
export function neonPrerequisiteFailures(baseline: Baseline): string[] {
  const failures: string[] = [];
  const residue = Object.values(baseline).some((rows) => rows.some((row) => Object.values(row).some((value) => typeof value === "string" && (value.startsWith(SHOWCASE_NAMESPACE) || /^CRM-DEMO-/i.test(value)))));
  if (residue) failures.push("namespace-residue");
  if (baseline.User?.length) failures.push("users-present");
  if (NEON_EMPTY_TABLES.some((table) => table !== "User" && baseline[table]?.length)) failures.push("sessions-or-commercial-data-present");
  if (!baseline.Product?.length || !baseline.ProductVariant?.length || !baseline.ProductImage?.length || !baseline.ProductCategory?.length) failures.push("catalog-missing");
  const activePayments = (baseline.PaymentMethodConfig ?? []).filter((row) => row.status === "ACTIVE");
  const [payment] = activePayments;
  const options = Array.isArray(payment?.options) ? payment.options as { id?: unknown }[] : [];
  if (activePayments.length !== 1 || payment?.id !== NEON_PAYMENT_METHOD_ID || payment.selectedOptionId !== NEON_PAYMENT_OPTION_ID || payment.bankConfig != null || !options.some((option) => option.id === NEON_PAYMENT_OPTION_ID)) failures.push("payment-profile-mismatch");
  if (!baseline.ShippingProvider?.some((row) => row.status === "ACTIVE") || !baseline.PickupPoint?.some((row) => row.status === "ACTIVE")) failures.push("shipping-or-pickup-missing");
  return failures;
}

export function assertNeonPrerequisites(baseline: Baseline): void {
  const failures = neonPrerequisiteFailures(baseline);
  if (failures.length) throw new Error(`Showcase release prerequisites failed: ${failures.join(", ")}.`);
}

/** The import receipt's counts must describe the catalog actually present. */
export function assertImportReceiptMatches(baseline: Baseline, receipt: NeonImportReceipt): void {
  const { counts } = receipt;
  if (baseline.Product?.length !== counts.products || baseline.ProductVariant?.length !== counts.variants || baseline.ProductImage?.length !== counts.images || baseline.ProductCategory?.length !== counts.categoryLinks) {
    throw new Error("Showcase import receipt does not match the imported catalog.");
  }
}

function safeCounts(baseline: Baseline): Record<string, number> {
  return Object.fromEntries(Object.entries(baseline).map(([table, rows]) => [table, rows.length]));
}

async function extraTableCounts(tx: Prisma.TransactionClient): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  // Identifiers are a static whitelist, never operator input.
  for (const table of NEON_EMPTY_EXTRA_TABLES) counts[table] = Number((await tx.$queryRawUnsafe<{ n: bigint | number }[]>(`SELECT count(*) AS n FROM public."${table}"`))[0]?.n ?? -1);
  return counts;
}

/** Marker must carry this exact release provenance; local-style or foreign markers fail closed. */
export function assertNeonMarker(metadata: unknown, provenance: ReturnType<typeof neonProvenance>): void {
  const value = metadata as Record<string, unknown>;
  if (!isPlainRecord(value) || !isPlainRecord(value.release) || digest(value.release) !== digest(provenance) || value.baselineDigest !== provenance.baselineDigest) {
    throw new Error("Showcase completion marker does not belong to this release target.");
  }
}

async function assertNamespaceComplete(tx: Prisma.TransactionClient, metadata: unknown): Promise<void> {
  const expected = isPlainRecord(metadata) ? metadata.graphDigest : undefined;
  if (typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected) || digestGeneratedGraph(await generatedGraph(tx)) !== expected) {
    throw new Error("Showcase namespace is incomplete or differs from its completion marker.");
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }

/** Rejects any use outside the guarded transaction: the repositories must only receive `tx`. */
function transactionOnlyClient(): PrismaService {
  return new Proxy({}, { get() { throw new Error("Release generation must use only the guarded transaction."); } }) as unknown as PrismaService;
}

/**
 * Budget of the one-shot Neon release transaction. The atomic graph issues thousands of sequential statements, and an
 * operator far from the database region pays the round trip on each one (measured: >120 s from Argentina to São Paulo).
 * The graph stays in one transaction; only this pre-traffic, gate-exclusive CLI gets the wider bound.
 */
export const NEON_RELEASE_TRANSACTION_TIMEOUT_MS = 900_000;

/** The mutation gate's default 12 s budget is too short for the atomic graph; widen it for this command only. */
class LongTransactionGate extends MutationGate {
  override runExclusive<T>(prisma: PrismaClient, callback: (transaction: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return super.runExclusive(prisma, callback, { timeout: NEON_RELEASE_TRANSACTION_TIMEOUT_MS, maxWait: 15_000, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }
}

export class NeonShowcaseRelease {
  constructor(private readonly target: AuthorizedReleaseTarget, private readonly deps: GuardedReleaseDeps = {}) {}

  private guarded<T>(callback: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return runGuardedRelease(this.target, async (tx) => { await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '${NEON_RELEASE_TRANSACTION_TIMEOUT_MS / 1000}s'`); return callback(tx); }, { ...this.deps, gate: this.deps.gate ?? new LongTransactionGate() });
  }

  /** Read-only: same target verification and gate, emits the digest and safe prerequisite counts only. */
  inspect(): Promise<NeonInspectResult> {
    return this.guarded(async (tx) => {
      await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
      const marker = await tx.orderHistory.findUnique({ where: { id: COMPLETION_ID }, select: { id: true } });
      const baseline = await readBaseline(tx);
      const failures = neonPrerequisiteFailures(baseline);
      const extra = await extraTableCounts(tx);
      if (Object.values(extra).some((count) => count !== 0)) failures.push("provider-or-reset-state-present");
      const persistence = await assertPersistencePrerequisites(tx).then(() => "satisfied" as const, () => "missing" as const);
      return { status: "inspected", destinationFingerprint: this.target.fingerprint, baselineDigest: digest(baseline), completionMarker: marker ? "present" : "absent", prerequisites: failures.length ? failures : "satisfied", persistence, counts: { ...safeCounts(baseline), ...extra } };
    });
  }

  async run(input: ScenarioInput, evidence: NeonReleaseEvidence, testFault?: (point: FaultPoint) => void): Promise<ShowcaseResult> {
    const scenario = assembleScenario(input);
    const provenance = neonProvenance(this.target.fingerprint, evidence);
    return this.guarded(async (tx) => {
      const marker = await tx.orderHistory.findUnique({ where: { id: COMPLETION_ID } });
      if (marker) {
        assertCompletionMarker(marker);
        assertNeonMarker(marker.metadata, provenance);
        await assertNamespaceComplete(tx, marker.metadata);
        return { status: "already-generated", destinationFingerprint: this.target.fingerprint };
      }
      const baseline = await readBaseline(tx);
      assertNeonPrerequisites(baseline);
      if (digest(baseline) !== evidence.baselineDigest) throw new Error("Showcase baseline digest does not match authorization.");
      assertImportReceiptMatches(baseline, evidence.importEvidence);
      if (Object.values(await extraTableCounts(tx)).some((count) => count !== 0)) throw new Error("Showcase release target holds provider or reset state.");
      await assertPersistencePrerequisites(tx);
      const generated = await new HistoricalWriter(transactionOnlyClient(), { historicalPayment: true }).write(tx, scenario, baseline, testFault);
      await tx.orderHistory.create({ data: {
        id: COMPLETION_ID, orderId: scenario.id("order", 0), type: OrderHistoryEventType.NOTE_ADDED,
        title: "CRM showcase simulation complete", createdAt: input.referenceDate,
        metadata: json({ complete: true, version: SHOWCASE_VERSION, seed: input.seed, referenceInstant: input.referenceDate.toISOString(), baselineDigest: evidence.baselineDigest, manifestDigest: generated.manifestDigest, graphDigest: generated.graphDigest, counts: SHOWCASE_COUNTS, initialBalances: generated.initialBalances, release: provenance }),
      } });
      return { status: "generated", destinationFingerprint: this.target.fingerprint, counts: SHOWCASE_COUNTS, manifestDigest: generated.manifestDigest };
    });
  }
}
