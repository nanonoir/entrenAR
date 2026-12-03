/**
 * Shared release target guard for operator-only showcase release CLIs
 * (provision-admins, configure-commerce, CRM generation, baseline capture).
 *
 * Contract:
 *  1. `authorizeReleaseTarget` is pure with respect to the database: it reads the explicit
 *     `SHOWCASE_RELEASE_DATABASE_URL` (no fallback to DATABASE_URL or any other variable), the private
 *     purpose-specific manifest, the independently approved release inventory
 *     (`SHOWCASE_RELEASE_INVENTORY_FILE`), the operator-confirmed fingerprint and the import receipt (`--run-root`).
 *  2. `runGuardedRelease` opens a verified-TLS client, takes the exclusive `MutationGate` and, in the SAME
 *     transaction, re-verifies the connected database/role/schema/TLS and imported catalog counts before the callback.
 *  3. Nothing here reports URLs, passwords or raw exceptions; use `ReleaseTargetReport`.
 *
 * Manifest (JSON, <= 16 KiB, exact keys; `extraKeys` lets a command add its own):
 *   { purpose, inventoryId, destinationFingerprint, project, branchId, endpointId, database, role,
 *     schedulerDisabled: true, schedulerEvidence, importRunId, importManifestSha256 }
 * Inventory (JSON): { version: 1, entries: [{ id, project, branchId, endpointId, database, role }] }
 */
import { readFile, stat } from "node:fs/promises";
import { PrismaPg } from "@prisma/adapter-pg";
import type { ConnectionOptions } from "node:tls";

import { MutationGate } from "../../common/prisma/mutation-gate";
import { Prisma, PrismaClient } from "../../generated/prisma/client";
import { identifyDatabaseTarget } from "../catalog-scraper/operations/database-target";
import { RUN_STATUS, RunStore, type ImportReceiptCounts } from "../catalog-scraper/run/run-store";
import { stageTlsOptions } from "../catalog/migration/catalog-stage.guard";

export const RELEASE_DATABASE_URL_ENV = "SHOWCASE_RELEASE_DATABASE_URL";
export const RELEASE_INVENTORY_FILE_ENV = "SHOWCASE_RELEASE_INVENTORY_FILE";
const MAX_FILE_BYTES = 16_384;
const SYSTEM_DATABASES = new Set(["postgres", "template0", "template1"]);
const BASE_KEYS = ["purpose", "inventoryId", "destinationFingerprint", "project", "branchId", "endpointId", "database", "role", "schedulerDisabled", "schedulerEvidence", "importRunId", "importManifestSha256"];

export interface ReleaseInventoryEntry {
  id: string;
  project: string;
  branchId: string;
  /** Read-write Neon endpoint id, e.g. `ep-cool-name-123456` (first host label). */
  endpointId: string;
  database: string;
  role: string;
}

export interface ReleaseAuthorizationInput {
  /** Must equal the manifest `purpose`, e.g. "showcase-provision-admins". */
  purpose: string;
  authorizationPath: string;
  /** Directory containing the catalog import runs (`--run-root`). No fallback. */
  runRoot: string;
  /** Value of `--confirm-db-fingerprint`. */
  confirmedFingerprint: string;
  /** Optional private CA bundle path (`--ca-file`); otherwise the system trust store is used. */
  caFile?: string;
  /** Extra manifest keys this purpose is allowed to carry. */
  extraKeys?: readonly string[];
  env?: Record<string, string | undefined>;
}

export interface AuthorizedReleaseTarget {
  purpose: string;
  /** Credential-free fingerprint from `identifyDatabaseTarget` over the direct URL. */
  fingerprint: string;
  inventory: ReleaseInventoryEntry;
  /** Validated manifest, including any `extraKeys`. */
  manifest: Readonly<Record<string, unknown>>;
  /** Bound to the approved run; catalog counts are checked live by `runGuardedRelease`. */
  importEvidence: Readonly<{
    runId: string;
    targetFingerprint: string;
    manifestSha256: string;
    counts: Readonly<Pick<ImportReceiptCounts, "products" | "variants">>;
  }>;
  /** Sensitive: connection parameters. Never log. */
  connection: { host: string; port: number; database: string; user: string; password: string; ssl: ConnectionOptions };
}

/** Safe to print: no URL, secrets or contact data. */
export interface ReleaseTargetReport {
  purpose: string;
  fingerprint: string;
  inventoryId: string;
  database: string;
  schema: string;
}

/**
 * TLS is enforced client-side: the verified client always connects with `rejectUnauthorized` and the approved
 * servername, so a connection without a valid certificate chain and hostname never opens. `pg_stat_ssl` cannot attest
 * it on Neon, whose proxy terminates TLS and reaches the compute unencrypted inside its network.
 */
export interface ReleaseSession { database: string; role: string; schema: string }

export function reportReleaseTarget(target: AuthorizedReleaseTarget): ReleaseTargetReport {
  return { purpose: target.purpose, fingerprint: target.fingerprint, inventoryId: target.inventory.id, database: target.inventory.database, schema: "public" };
}

const reject = (reason: string): never => { throw new Error(`Release target rejected: ${reason}.`); };
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isHash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value === value.trim() && !value.includes("\0");
const isPositiveCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

async function readJson(path: string, what: string): Promise<unknown> {
  try {
    if ((await stat(path)).size > MAX_FILE_BYTES) throw new Error("size");
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return reject(`${what} cannot be read`);
  }
}

function decode(value: string): string {
  try {
    const decoded = decodeURIComponent(value);
    if (!decoded.includes("\0")) return decoded;
  } catch { /* never echo input */ }
  return reject("connection URL contains an invalid encoded component");
}

/** Validates the direct Neon URL. Returns connection parameters (sensitive) and the endpoint id. */
function parseDirectNeonUrl(url: string | undefined): { host: string; port: number; database: string; user: string; password: string; endpointId: string; fingerprint: string } {
  if (!url) return reject(`${RELEASE_DATABASE_URL_ENV} is required`);
  if (/[\s#\\]/.test(url)) return reject("connection URL contains forbidden characters");
  const scheme = /^(postgres(?:ql)?):\/\/([^/?#]*)/i.exec(url);
  if (!scheme || scheme[2]!.includes(",") || !URL.canParse(url)) return reject("connection URL is not a single-host PostgreSQL URL");
  const parsed = new URL(url);
  const keys = [...parsed.searchParams.keys()];
  if (keys.length !== 1 || keys[0] !== "sslmode" || parsed.searchParams.getAll("sslmode").length !== 1 || parsed.searchParams.get("sslmode") !== "verify-full") {
    return reject("connection URL must carry exactly sslmode=verify-full and no other option");
  }
  const host = parsed.hostname.toLowerCase();
  const match = /^(ep-[a-z0-9-]+)\.(?:[a-z0-9-]+\.)+neon\.tech$/.exec(host);
  if (!match || /pooler/.test(host)) return reject("host must be a direct (non-pooler) Neon endpoint");
  if (parsed.port !== "" && parsed.port !== "5432") return reject("port must be 5432");
  const database = decode(parsed.pathname.replace(/^\//, ""));
  if (!database || database.includes("/") || SYSTEM_DATABASES.has(database.toLowerCase())) return reject("database must be one non-system database");
  const user = decode(parsed.username);
  if (!user || !parsed.password) return reject("connection URL requires a role and password");
  const identity = identifyDatabaseTarget(url);
  if (identity.host !== host || identity.port !== 5432 || identity.schema !== "public" || identity.database !== database || identity.hostAddress !== undefined) {
    return reject("connection identity is inconsistent");
  }
  return { host, port: 5432, database, user, password: decode(parsed.password), endpointId: match[1]!, fingerprint: identity.fingerprint };
}

function parseInventory(raw: unknown): ReleaseInventoryEntry[] {
  if (!isRecord(raw) || raw["version"] !== 1 || !Array.isArray(raw["entries"]) || raw["entries"].length === 0) return reject("release inventory is invalid");
  return raw["entries"].map((entry): ReleaseInventoryEntry => {
    if (!isRecord(entry) || !["id", "project", "branchId", "endpointId", "database", "role"].every((key) => isText(entry[key]))) return reject("release inventory entry is incomplete");
    return { id: entry["id"] as string, project: entry["project"] as string, branchId: entry["branchId"] as string, endpointId: entry["endpointId"] as string, database: entry["database"] as string, role: entry["role"] as string };
  });
}

async function verifyImportEvidence(runRoot: string, manifest: Record<string, unknown>, fingerprint: string): Promise<AuthorizedReleaseTarget["importEvidence"]> {
  if (!isText(runRoot)) return reject("--run-root is required");
  const { importRunId, importManifestSha256 } = manifest;
  if (!isText(importRunId) || !isHash(importManifestSha256)) return reject("import run ID or manifest digest is invalid");
  const run = await new RunStore(runRoot).load(importRunId).catch(() => reject("import run cannot be read"));
  if (run.runId !== importRunId || run.status !== RUN_STATUS.IMPORTED) return reject("import run is not the approved IMPORTED run");
  const receipt = run.results["import"];
  if (!isRecord(receipt)) return reject("successful import receipt is missing");
  if (run.targetFingerprint !== fingerprint || receipt["targetFingerprint"] !== fingerprint) return reject("import target fingerprint does not match the approved target");
  if (run.manifestSha256 !== importManifestSha256 || receipt["manifestSha256"] !== importManifestSha256) return reject("import manifest digest does not match the approved digest");
  const counts = receipt["counts"];
  // Both receipt writers record counts; the importer requires products with variants.
  if (!isRecord(counts) || !isPositiveCount(counts["products"]) || !isPositiveCount(counts["variants"])) return reject("import receipt catalog counts are invalid");
  return Object.freeze({
    runId: importRunId, targetFingerprint: fingerprint, manifestSha256: importManifestSha256,
    counts: Object.freeze({ products: counts["products"], variants: counts["variants"] }),
  });
}

/** Validates every static input. Performs no database access. */
export async function authorizeReleaseTarget(input: ReleaseAuthorizationInput): Promise<AuthorizedReleaseTarget> {
  const env = input.env ?? process.env;
  const url = parseDirectNeonUrl(env[RELEASE_DATABASE_URL_ENV]);
  if (!isHash(input.confirmedFingerprint) || input.confirmedFingerprint !== url.fingerprint) return reject("confirmed fingerprint does not match the target");

  const manifest = await readJson(input.authorizationPath, "authorization manifest");
  const allowed = new Set([...BASE_KEYS, ...(input.extraKeys ?? [])]);
  if (!isRecord(manifest) || Object.keys(manifest).some((key) => !allowed.has(key)) || BASE_KEYS.some((key) => manifest[key] === undefined)) return reject("authorization manifest is incomplete or has unknown keys");
  if (manifest["purpose"] !== input.purpose) return reject("authorization purpose does not match this command");
  if (manifest["destinationFingerprint"] !== url.fingerprint) return reject("authorization fingerprint does not match the target");
  if (manifest["schedulerDisabled"] !== true || !isText(manifest["schedulerEvidence"])) return reject("traffic/scheduler quiescence is not attested");

  const inventoryPath = env[RELEASE_INVENTORY_FILE_ENV];
  if (!inventoryPath) return reject(`${RELEASE_INVENTORY_FILE_ENV} is required`);
  const entries = parseInventory(await readJson(inventoryPath, "release inventory"));
  const entry = entries.find((candidate) => candidate.id === manifest["inventoryId"]);
  if (!entry) return reject("target is not in the approved release inventory");
  for (const key of ["project", "branchId", "endpointId", "database", "role"] as const) {
    if (manifest[key] !== entry[key]) return reject(`manifest ${key} does not match the approved inventory`);
  }
  if (entry.endpointId !== url.endpointId || entry.database !== url.database || entry.role !== url.user) return reject("connection URL does not match the approved inventory");
  const importEvidence = await verifyImportEvidence(input.runRoot, manifest, url.fingerprint);

  let ssl: ConnectionOptions;
  if (input.caFile === undefined) {
    ssl = { rejectUnauthorized: true, servername: url.host };
  } else {
    try { ssl = stageTlsOptions(url.host, await readFile(input.caFile, "utf8")); } catch { return reject("CA file cannot be used"); }
  }
  return {
    purpose: input.purpose, fingerprint: url.fingerprint, inventory: entry, manifest: Object.freeze({ ...manifest }), importEvidence,
    connection: { host: url.host, port: url.port, database: url.database, user: url.user, password: url.password, ssl },
  };
}

export interface GuardedReleaseDeps {
  createClient?: (target: AuthorizedReleaseTarget) => PrismaClient;
  gate?: MutationGate;
}

function createVerifiedClient(target: AuthorizedReleaseTarget): PrismaClient {
  const { host, port, database, user, password, ssl } = target.connection;
  return new PrismaClient({ adapter: new PrismaPg({ host, port, database, user, password, ssl, max: 1 }, { schema: "public" }) });
}

/** Compares the live session with the authorized target. Throws without echoing values. */
export function assertReleaseSession(session: ReleaseSession | undefined, target: AuthorizedReleaseTarget): void {
  if (!session || session.database !== target.inventory.database || session.role !== target.inventory.role || session.schema !== "public") {
    reject("connected database, role or schema does not match the authorization");
  }
}

/**
 * Runs `callback` inside ONE transaction holding the exclusive MutationGate, after re-verifying the connected
 * session and catalog counts. Command-specific checks and writes must happen inside `callback`; a throw rolls everything back.
 */
export async function runGuardedRelease<T>(
  target: AuthorizedReleaseTarget,
  callback: (transaction: Prisma.TransactionClient) => Promise<T>,
  deps: GuardedReleaseDeps = {},
): Promise<T> {
  const prisma = (deps.createClient ?? createVerifiedClient)(target);
  try {
    return await (deps.gate ?? new MutationGate()).runExclusive(prisma, async (transaction) => {
      const rows = await transaction.$queryRaw<Array<ReleaseSession>>`
        SELECT current_database() AS database, current_user AS role, current_schema() AS schema`;
      assertReleaseSession(rows[0], target);
      const counts = target.importEvidence.counts;
      if (await transaction.product.count() !== counts.products) return reject("product count does not match the import receipt");
      if (await transaction.productVariant.count() !== counts.variants) return reject("variant count does not match the import receipt");
      return callback(transaction);
    });
  } finally {
    await prisma.$disconnect();
  }
}

/** Parses exactly the given `--flag value` pairs (each once). `--ca-file` is optional when listed in `optional`. */
export function parseFlags(args: readonly string[], required: readonly string[], optional: readonly string[] = []): Map<string, string> {
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]!;
    const value = args[index + 1];
    if (![...required, ...optional].includes(key) || values.has(key) || !value || value.startsWith("--")) reject(`expected ${required.join(", ")} exactly once`);
    values.set(key, value!);
  }
  if (!required.every((key) => values.has(key))) reject(`expected ${required.join(", ")} exactly once`);
  return values;
}
