// Protected-target guard for the staging loader. Pure checks + read-only SELECTs.
// The identity is supplied independently of the connection URL; nothing here is
// inferred from, defaulted from, or falls back to the URL.

import { isIP } from "node:net";
import { checkServerIdentity, type ConnectionOptions } from "node:tls";

export interface ProtectedStageIdentity {
  /** Exact direct host (no pooler). */
  host: string;
  port: number;
  database: string;
  role: string;
  /** Expected value of the operator-provisioned marker row. */
  marker: string;
}

export interface StageTarget {
  host: string;
  port: number;
  database: string;
  role: string;
  password: string;
}

export interface StageQueryClient {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

/** Marker table is provisioned and owned by an operator role; the loader role may only read it. */
export const MARKER_TABLE = "ops.catalog_stage_marker";

const IDENTITY_ENV = {
  host: "CATALOG_STAGE_PROTECTED_HOST",
  database: "CATALOG_STAGE_PROTECTED_DATABASE",
  role: "CATALOG_STAGE_PROTECTED_ROLE",
  marker: "CATALOG_STAGE_PROTECTED_MARKER",
} as const;

/** Reads the independent identity; every field is mandatory. */
export function readProtectedIdentity(env: Record<string, string | undefined>): ProtectedStageIdentity {
  const read = (name: string): string => {
    const value = env[name];
    if (!value || value !== value.trim()) throw new Error(`Protected identity is incomplete: ${name} is required.`);
    return value;
  };
  const port = read("CATALOG_STAGE_PROTECTED_PORT");
  if (!/^[1-9]\d{0,4}$/.test(port)) throw new Error("Protected identity port is invalid.");
  const identity = {
    host: read(IDENTITY_ENV.host),
    port: Number(port),
    database: read(IDENTITY_ENV.database),
    role: read(IDENTITY_ENV.role),
    marker: read(IDENTITY_ENV.marker),
  };
  assertIdentity(identity);
  return identity;
}

function assertIdentity(identity: ProtectedStageIdentity): void {
  for (const key of ["host", "database", "role", "marker"] as const) {
    if (typeof identity[key] !== "string" || !identity[key] || identity[key] !== identity[key].trim() || identity[key].includes("\0")) {
      throw new Error(`Protected identity is incomplete: ${key}.`);
    }
  }
  if (/pooler/i.test(identity.host) || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i.test(identity.host)) {
    throw new Error("Protected identity host must be one exact direct host.");
  }
  if (!Number.isInteger(identity.port) || identity.port < 1 || identity.port > 65535) {
    throw new Error("Protected identity port is invalid.");
  }
}

function decodeUrlPart(value: string): string {
  try {
    const decoded = decodeURIComponent(value);
    if (!decoded.includes("\0")) return decoded;
  } catch {
    // Do not echo the malformed input.
  }
  throw new Error("Staging URL contains an invalid encoded component.");
}

/** Validates the URL against the independent identity. Never echoes URL contents. */
export function parseStageUrl(url: string, identity: ProtectedStageIdentity): StageTarget {
  assertIdentity(identity);
  if (/[\s#\\]/.test(url)) throw new Error("Staging URL must not contain whitespace, a fragment or a backslash.");
  const scheme = /^(postgres(?:ql)?):\/\/([^/?#]*)/i.exec(url);
  if (!scheme) throw new Error("Staging URL must be a postgres:// URL.");
  if (scheme[2]!.includes(",")) throw new Error("Staging URL must name exactly one host.");
  if (!URL.canParse(url)) throw new Error("Staging URL is not parseable.");
  const parsed = new URL(url);
  const params = [...parsed.searchParams.keys()];
  if (params.some((k) => k !== "sslmode") || parsed.searchParams.getAll("sslmode").length !== 1) {
    throw new Error("Staging URL must carry only a single sslmode parameter.");
  }
  if (parsed.searchParams.get("sslmode") !== "verify-full") throw new Error("Staging URL must require sslmode=verify-full.");
  if (parsed.hostname.toLowerCase() !== identity.host.toLowerCase()) throw new Error("Staging URL host does not match the protected identity.");
  const port = parsed.port ? Number(parsed.port) : 5432;
  if (port !== identity.port) throw new Error("Staging URL port does not match the protected identity.");
  const database = decodeUrlPart(parsed.pathname.replace(/^\//, ""));
  if (database !== identity.database || database.includes("/")) throw new Error("Staging URL database does not match the protected identity.");
  const role = decodeUrlPart(parsed.username);
  if (role !== identity.role) throw new Error("Staging URL role does not match the protected identity.");
  if (!parsed.password) throw new Error("Staging URL must include a password.");
  return {
    host: parsed.hostname,
    port,
    database,
    role,
    password: decodeUrlPart(parsed.password),
  };
}

/** TLS options for pg: certificate chain and hostname are always verified. */
export function stageTlsOptions(host: string, ca: string): ConnectionOptions {
  if (!ca.trim()) throw new Error("A CA certificate is required for verified TLS.");
  // TLS SNI only accepts DNS names; IP literals must match the certificate's IP SAN.
  if (isIP(host)) {
    return { ca, rejectUnauthorized: true, checkServerIdentity: (_name, cert) => checkServerIdentity(host, cert) };
  }
  return { ca, rejectUnauthorized: true, servername: host };
}

/**
 * Server-side confirmation, read-only. Must pass before any write.
 * Checks session identity, TLS in use, and that the operator marker exists with the
 * expected value while the loader role cannot modify it.
 */
export async function assertProtectedStage(client: StageQueryClient, identity: ProtectedStageIdentity): Promise<void> {
  assertIdentity(identity);
  const session = (await client.query(
    `SELECT current_database() AS db, current_user AS role,
            COALESCE((SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()), false) AS ssl,
            (SELECT rolsuper OR rolcreaterole OR rolbypassrls FROM pg_roles WHERE rolname = current_user) AS privileged`,
  )).rows[0];
  if (!session || session.db !== identity.database || session.role !== identity.role) {
    throw new Error("Connected session does not match the protected identity.");
  }
  if (session.ssl !== true) throw new Error("Connection is not using TLS.");
  if (session.privileged !== false) throw new Error("Loader role must not be superuser, createrole or bypassrls.");

  const marker = (await client.query(`SELECT marker FROM ${MARKER_TABLE}`)).rows;
  if (marker.length !== 1 || marker[0]!.marker !== identity.marker) throw new Error("Operational marker is missing or does not match.");

  const access = (await client.query(
    `SELECT (c.relowner = r.oid) AS owner,
            (has_table_privilege(r.oid, c.oid, 'INSERT') OR has_table_privilege(r.oid, c.oid, 'UPDATE')
             OR has_table_privilege(r.oid, c.oid, 'DELETE') OR has_table_privilege(r.oid, c.oid, 'TRUNCATE')) AS writable
       FROM pg_class c, pg_roles r
      WHERE c.oid = to_regclass($1) AND r.rolname = current_user`,
    [MARKER_TABLE],
  )).rows[0];
  if (!access || access.owner !== false || access.writable !== false) {
    throw new Error("Loader role must not own or be able to modify the operational marker.");
  }
}
