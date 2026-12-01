import { buildMigrationEnv, resolveMigrationDatabaseUrl } from "./release-database";

const host = "ep-example.us-east-2.aws.neon.tech";
const base = `postgresql://owner:secret@${host}/db`;
const tls = "sslmode=require&sslaccept=strict";
const direct = `${base}?${tls}`;

describe("release database resolution", () => {
  it("requires DIRECT_DATABASE_URL and never falls back to DATABASE_URL", () => {
    expect(() => resolveMigrationDatabaseUrl({ DATABASE_URL: direct })).toThrow(/DIRECT_DATABASE_URL is required/);
    expect(() => resolveMigrationDatabaseUrl({ DIRECT_DATABASE_URL: "  " })).toThrow(/required/);
  });

  it.each<[string, RegExp]>([
    ["not a url", /valid/],
    ["mysql://u:p@db.example.com/x", /scheme/],
    ...[
      "127.0.0.1",
      "[::1]",
      "localhost",
      "db.example.com",
      "neon.tech",
      "db.fakeneon.tech",
      "db.neon.tech.example.com",
      "db.neon.tech.",
      "db..neon.tech",
      "bad_label.neon.tech",
      "-bad.neon.tech",
      "bad-.neon.tech",
      `${"a".repeat(64)}.neon.tech`,
      "%65p-example.neon.tech",
      `${host}:6543`,
    ].map<[string, RegExp]>((invalidHost) => [
      `postgresql://u:p@${invalidHost}/db?${tls}`, /valid \.neon\.tech hostname/,
    ]),
    [`postgresql://u:p@EP-example-POOLER.us-east-2.aws.neon.tech/db?${tls}`, /non-pooled/],
    [`postgresql://u:p@${host}/?${tls}`, /database name/],
    [`${direct}#fragment`, /valid/],
    [`${base.replace(host, "ep-exam\tple.neon.tech")}?${tls}`, /valid/],
    ...[
      "",
      "?sslmode=require",
      "?sslaccept=strict",
      "?sslmode=prefer&sslaccept=strict",
      "?sslmode=verify-full&sslaccept=strict",
      "?sslmode=require&sslaccept=accept_invalid_certs",
    ].map<[string, RegExp]>((query) => [`${base}${query}`, /verified TLS/]),
    ...[
      "host=localhost",
      "%68ost=localhost",
      "hostaddr=127.0.0.1",
      "port=6543",
      "dbname=other",
      "schema=other",
      "options=endpoint%3Dother",
      "pgbouncer=true",
      "sslcert=other.pem",
      "sslmode=disable",
      "sslaccept=accept_invalid_certs",
      "ssl%61ccept=strict",
      "channel_binding=require&channel_binding=disable",
    ].map<[string, RegExp]>((query) => [`${direct}&${query}`, /unsupported or duplicate/]),
    [`${direct}&channel_binding=disable`, /only supports channel_binding=require/],
  ])("rejects %s", (value, message) => {
    expect(() => resolveMigrationDatabaseUrl({ DIRECT_DATABASE_URL: value })).toThrow(message);
  });

  it.each([
    direct,
    `postgres://owner:p%40ss%23word@${host.toUpperCase()}:5432/db?${tls}&channel_binding=require`,
  ])("accepts a direct Neon URL with verified TLS", (value) => {
    expect(resolveMigrationDatabaseUrl({ DIRECT_DATABASE_URL: value })).toBe(value);
  });

  it("does not include rejected connection details in its error", () => {
    const value = `${direct}&private-option=extra-secret`;
    expect(() => resolveMigrationDatabaseUrl({ DIRECT_DATABASE_URL: value })).toThrow(
      /^DIRECT_DATABASE_URL contains an unsupported or duplicate query parameter\.$/,
    );
  });

  it("binds DATABASE_URL to the direct URL only for the migration child env", () => {
    const pooled = "postgresql://u:p@ep-example-pooler.us-east-2.aws.neon.tech/db";
    const source = { DATABASE_URL: pooled, DIRECT_DATABASE_URL: direct };
    const env = buildMigrationEnv(source);
    expect(env["DATABASE_URL"]).toBe(direct);
    expect(source.DATABASE_URL).toBe(pooled);
  });

  it.each(["DOTENV_CONFIG_OVERRIDE", "dotenv_config_override"])(
    "prevents %s from replacing the validated URL with a dotenv value",
    (override) => {
      const source = { database_url: "local", DIRECT_DATABASE_URL: direct, [override]: "true" };
      const env = buildMigrationEnv(source);
      expect(env).toEqual({ DIRECT_DATABASE_URL: direct, DATABASE_URL: direct });
      expect(source[override]).toBe("true");
    },
  );
});
