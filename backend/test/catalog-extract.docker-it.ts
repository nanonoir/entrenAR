import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";

import { extractCatalogSnapshot } from "../src/modules/catalog/migration/catalog-extract";
import { validateCatalogBundle } from "../src/modules/catalog/migration/catalog-migration";

const backend = resolve(__dirname, "..");
const migrations = join(backend, "prisma", "migrations");
const database = "catalog_extract_test";
const password = randomUUID();
const readerPassword = randomUUID();
const update = `UPDATE "Product" SET "name" = 'unexpected write' WHERE "id" = 'shoe'`;

// This suite owns its database; it never reads any application database URL.
function docker(args: string[], input?: string) {
  return execFileSync("docker", args, { encoding: "utf8", input, timeout: 30_000 }).trim();
}

describe("catalog extractor on PostgreSQL 16", () => {
  let containerId: string | undefined;
  let directory: string | undefined;
  let ownerUrl: string;
  let readerUrl: string;

  beforeAll(async () => {
    containerId = docker([
      "create", "--publish", "127.0.0.1::5432", "--env", `POSTGRES_DB=${database}`,
      "--env", `POSTGRES_PASSWORD=${password}`, "postgres:16",
    ]);
    docker(["start", containerId]);
    const address = docker(["port", containerId, "5432/tcp"]);
    if (!/^127\.0\.0\.1:\d+$/.test(address)) throw new Error(`Unexpected Docker port binding: ${address}`);
    ownerUrl = `postgresql://postgres:${password}@${address}/${database}?sslmode=disable`;
    readerUrl = `postgresql://catalog_reader:${readerPassword}@${address}/${database}?sslmode=disable`;

    // The init server only listens on a Unix socket; check TCP to wait for the final server.
    const deadline = Date.now() + 20_000;
    while (true) {
      const ready = spawnSync("docker", [
        "exec", containerId, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-d", database,
      ], { encoding: "utf8", timeout: 3_000 });
      if (ready.status === 0) break;
      if (ready.error) throw ready.error;
      if (Date.now() >= deadline) throw new Error(`PostgreSQL was not ready: ${ready.stdout || ready.stderr}`);
      await delay(200);
    }

    const psql = ["exec", "-i", containerId, "psql", "-X", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", database];
    for (const migration of readdirSync(migrations, { withFileTypes: true }).filter((entry) => entry.isDirectory())
      .map((entry) => entry.name).sort()) {
      docker(psql, readFileSync(join(migrations, migration, "migration.sql"), "utf8"));
    }
    docker(psql, `
      BEGIN;
      INSERT INTO "CatalogSettings" ("id", "persistOrder", "showOutOfStockAtEnd", "updatedAt")
        VALUES ('singleton', true, false, now());
      INSERT INTO "Category" ("id", "name", "slug", "description", "imageUrl", "updatedAt")
        VALUES ('run', 'Run', 'run', '<p onclick=x>Run</p><script>discard</script>', 'private-category-image', now());
      INSERT INTO "Product" ("id", "slug", "publicSlug", "name", "description", "price", "variantProperties", "legacySourceId", "updatedAt")
        VALUES ('shoe', 'shoe', 'shoe', 'Shoe', '<img src="private-product-image"><b>Good</b>', 19.90,
          '[{"id":"size","name":"Size","values":[{"id":"42","label":"42"}]}]', 'private-legacy-id', now());
      INSERT INTO "ProductImage" ("id", "productId", "storageKey", "position")
        VALUES ('image', 'shoe', 'private-storage-key', 0);
      INSERT INTO "ProductVariant" ("id", "productId", "sku", "name", "attributes", "quantity", "primaryImageId", "updatedAt")
        VALUES ('variant', 'shoe', 'S-42', '42', '{"size":"42"}', 3, 'image', now());
      INSERT INTO "ProductCategory" ("productId", "categoryId") VALUES ('shoe', 'run');
      COMMIT;

      CREATE ROLE catalog_reader LOGIN PASSWORD '${readerPassword}';
      REVOKE ALL ON DATABASE ${database} FROM PUBLIC;
      GRANT CONNECT ON DATABASE ${database} TO catalog_reader;
      REVOKE ALL ON SCHEMA public FROM PUBLIC;
      GRANT USAGE ON SCHEMA public TO catalog_reader;
      GRANT SELECT ("id", "persistOrder", "showOutOfStockAtEnd") ON "CatalogSettings" TO catalog_reader;
      GRANT SELECT ("id", "name", "slug", "description", "seoTitle", "seoDescription",
        "visibility", "sortOrder", "parentId") ON "Category" TO catalog_reader;
      GRANT SELECT ("id", "slug", "publicSlug", "name", "brand", "description", "shortDescription",
        "price", "compareAtPrice", "promotionalPrice", "tags", "highlightSections", "subcategorySlugs",
        "variantProperties", "seoTitle", "seoDescription", "shippingRequired", "missingLogistics",
        "weightGrams", "heightCm", "widthCm", "lengthCm", "manualOrder", "visibility", "isFeatured",
        "isBestSeller") ON "Product" TO catalog_reader;
      GRANT SELECT ("id", "productId", "sku", "name", "attributes", "stockMode", "quantity")
        ON "ProductVariant" TO catalog_reader;
      GRANT SELECT ("productId", "categoryId") ON "ProductCategory" TO catalog_reader;
    `);
    directory = mkdtempSync(join(tmpdir(), "catalog-extract-"));
  }, 90_000);

  afterAll(() => {
    try {
      if (containerId) docker(["rm", "--force", "--volumes", containerId]);
    } finally {
      if (directory) rmSync(directory, { recursive: true, force: true });
    }
  }, 35_000);

  it("opens an actual read-only repeatable-read transaction before its first catalog query", async () => {
    // The fixture owner can normally write, so 25006 proves the transaction blocks it,
    // independent of the restricted role used to run the extractor.
    const client = new Client({ connectionString: ownerUrl, connectionTimeoutMillis: 3_000 });
    try {
      await client.connect();
      const statements: string[] = [];
      await expect(extractCatalogSnapshot({
        async query(text) {
          statements.push(text);
          const result = await client.query(text);
          if (statements.length === 1) {
            expect(text).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
            const { rows } = await client.query(`SELECT current_setting('transaction_read_only') AS read_only,
              current_setting('transaction_isolation') AS isolation`);
            expect(rows).toEqual([{ read_only: "on", isolation: "repeatable read" }]);
          } else if (statements.length === 2) {
            await client.query(update);
          }
          return result;
        },
      })).rejects.toMatchObject({ code: "25006" });
      expect(statements.at(-1)).toBe("ROLLBACK");
      await expect(client.query(`SELECT "name" FROM "Product" WHERE "id" = 'shoe'`))
        .resolves.toMatchObject({ rows: [{ name: "Shoe" }] });
    } finally {
      await client.end();
    }
  });

  it("runs the CLI with column-level SELECT grants and writes a valid media-free bundle", async () => {
    const client = new Client({ connectionString: readerUrl, connectionTimeoutMillis: 3_000 });
    try {
      await client.connect();
      for (const sql of [update, `SELECT "legacySourceId" FROM "Product"`, `SELECT "storageKey" FROM "ProductImage"`]) {
        await expect(client.query(sql)).rejects.toMatchObject({ code: "42501" });
      }
    } finally {
      await client.end();
    }

    if (!directory) throw new Error("Missing temporary bundle directory");
    const out = join(directory, "bundle.json");
    const result = spawnSync(process.execPath, [
      "--import", "tsx", "src/modules/catalog/migration/catalog-extract.main.ts",
      "--connection-env", "CATALOG_EXTRACT_TEST_URL", "--out", out,
    ], { cwd: backend, env: { ...process.env, CATALOG_EXTRACT_TEST_URL: readerUrl }, encoding: "utf8", timeout: 15_000 });
    if (result.error) throw result.error;
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const text = readFileSync(out, "utf8");
    const bundle: unknown = JSON.parse(text);
    const counts = { categories: 1, products: 1, variants: 1, images: 0, stockUnits: 3 };

    expect(JSON.parse(result.stdout)).toMatchObject(counts);
    expect(validateCatalogBundle(bundle)).toEqual([]);
    expect(bundle).toMatchObject({
      media: { included: false, authorization: null },
      counts,
      categories: [{ id: "run", description: "<p>Run</p>" }],
      products: [{
        id: "shoe", price: "19.90", description: "<b>Good</b>", categoryIds: ["run"], images: [],
        variants: [{ id: "variant", attributes: { size: "42" }, stockMode: "TRACKED", quantity: 3 }],
      }],
    });
    expect(text).not.toMatch(/private-|legacySourceId|primaryImageId|storageKey/);
  }, 20_000);
});
