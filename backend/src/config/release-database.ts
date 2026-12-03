/**
 * Release-time database connection resolution.
 *
 * Runtime uses `DATABASE_URL` (pooled on Neon). Migrations need a direct,
 * non-pooled connection and must never fall back to `DATABASE_URL` or a local default.
 */

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RELEASE_PARAMS = new Set(["sslmode", "sslaccept", "channel_binding"]);

export function resolveMigrationDatabaseUrl(env: NodeJS.ProcessEnv): string {
  const raw = env["DIRECT_DATABASE_URL"]?.trim();
  if (!raw) {
    throw new Error("DIRECT_DATABASE_URL is required for release migrations; DATABASE_URL is never used as a fallback.");
  }

  let url: URL;
  try {
    if (/[\u0000-\u0020\u007f\\#]/.test(raw)) {
      throw new Error();
    }
    url = new URL(raw);
  } catch {
    throw new Error("DIRECT_DATABASE_URL must be a valid PostgreSQL connection URL.");
  }

  if (!/^postgres(?:ql)?:\/\//i.test(raw)) {
    throw new Error("DIRECT_DATABASE_URL must use the postgresql:// or postgres:// scheme.");
  }
  const hostname = url.hostname.toLowerCase();
  if (
    !hostname.endsWith(".neon.tech") ||
    hostname.length > 253 ||
    !hostname.split(".").every((label) => DNS_LABEL.test(label)) ||
    (url.port !== "" && url.port !== "5432")
  ) {
    throw new Error("DIRECT_DATABASE_URL must target a valid .neon.tech hostname on PostgreSQL port 5432.");
  }
  if (hostname.includes("-pooler")) {
    throw new Error("DIRECT_DATABASE_URL must be the direct (non-pooled) connection; pooler hosts are not allowed.");
  }
  if (!/^\/[^/]+$/.test(url.pathname)) {
    throw new Error("DIRECT_DATABASE_URL must specify a database name in the path.");
  }

  // Prisma's schema engine can override the URL host and Neon routing via query parameters.
  const seen = new Set<string>();
  for (const key of url.searchParams.keys()) {
    if (!RELEASE_PARAMS.has(key) || seen.has(key)) {
      throw new Error("DIRECT_DATABASE_URL contains an unsupported or duplicate query parameter.");
    }
    seen.add(key);
  }
  // Prisma 7.6's schema engine needs this pair; it does not implement libpq's verify-full.
  if (url.searchParams.get("sslmode") !== "require" || url.searchParams.get("sslaccept") !== "strict") {
    throw new Error("DIRECT_DATABASE_URL requires sslmode=require and sslaccept=strict for verified TLS.");
  }
  if (seen.has("channel_binding") && url.searchParams.get("channel_binding") !== "require") {
    throw new Error("DIRECT_DATABASE_URL only supports channel_binding=require when specified.");
  }

  return raw;
}

/** Builds the child environment: Prisma config reads DATABASE_URL, so bind it to the direct URL. */
export function buildMigrationEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const databaseUrl = resolveMigrationDatabaseUrl(env);
  const childEnv = { ...env };
  for (const key of Object.keys(childEnv)) {
    // Windows treats environment variable names as case-insensitive.
    const name = key.toUpperCase();
    if (name === "DATABASE_URL" || name === "DOTENV_CONFIG_OVERRIDE") {
      // dotenv/config must not replace the validated URL with a value from a file.
      delete childEnv[key];
    }
  }
  return { ...childEnv, DATABASE_URL: databaseUrl };
}
