/**
 * PostgreSQL -> NestJS transfer per storefront flow, on a disposable PostgreSQL 16.
 *
 *   npx tsx tests/egress/measure-db-egress.ts [--no-build] [--json <file>]
 *
 * See tests/egress/README.md. Never reads an application database URL.
 */
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type AddressInfo, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = resolve(__dirname, "../..");
const backend = join(root, "backend");
const database = "egress";
const password = randomBytes(16).toString("hex");

// Production-size catalog (docs/exec-plans/completed/showcase-neon-egress.md).
const SIZE = { products: 686, variants: 1169, images: 4254, links: 2230 } as const;
// Calibrates one full catalog read to the ~3.5 MB measured on the restored backup.
const DESCRIPTION_CHARS = 2350;

const counters = { fromDb: 0, toDb: 0, selects: 0, statements: 0, apiRequests: 0 };

function docker(args: string[], input?: string): string {
  return execFileSync("docker", args, { encoding: "utf8", input, timeout: 120_000, maxBuffer: 1 << 24 }).trim();
}

function seedSql(): string {
  const { products, variants, images, links } = SIZE;
  const roots = ["suplementos", "proteinas", "creatina-y-pre", "vitaminas", "performance", "control-de-peso", "market", "shakers", "accesorios", "indumentaria"];
  const slugs = [...roots, ...Array.from({ length: 20 }, (_, i) => `sub-${i + 1}`)];
  const categories = slugs.map((slug, i) =>
    `('cat${i}','Categoria ${slug}','${slug}','Productos de ${slug}.',${i},now())`).join(",");
  // md5 chains keep the text deterministic and incompressible.
  const text = (seed: string, length: number) =>
    `left((SELECT string_agg(md5(${seed} || '-' || g), ' ') FROM generate_series(1, ${Math.ceil(length / 33)}) g), ${length})`;
  // The first `total % products` products get one extra row.
  const perProduct = (total: number) => `(${Math.floor(total / products)} + (p <= ${total % products})::int)`;
  return `
    BEGIN;
    INSERT INTO "CatalogSettings" ("id","persistOrder","showOutOfStockAtEnd","updatedAt")
      VALUES ('singleton',true,true,now()) ON CONFLICT ("id") DO NOTHING;
    INSERT INTO "Category" ("id","name","slug","description","sortOrder","updatedAt") VALUES ${categories};
    INSERT INTO "Product" ("id","slug","publicSlug","name","brand","description","shortDescription","price","compareAtPrice",
        "tags","variantProperties","seoTitle","seoDescription","manualOrder","isFeatured","isBestSeller","salesCount",
        "weightGrams","updatedAt")
      SELECT 'cmprod' || lpad(p::text, 19, '0'), 'producto-' || p, 'producto-' || p,
        'Producto deportivo de prueba numero ' || p, 'Marca ' || (p % 60), ${text("'d' || p", DESCRIPTION_CHARS)},
        ${text("'s' || p", 160)}, 10000 + p, CASE WHEN p % 4 = 0 THEN 13000 + p END,
        '["entrenamiento","suplemento"]'::jsonb,
        '[{"id":"sabor","name":"Sabor","values":[{"id":"v1","label":"Vainilla"},{"id":"v2","label":"Chocolate"}]}]'::jsonb,
        ${text("'t' || p", 60)}, ${text("'m' || p", 150)}, p, p % 20 = 0, p % 15 = 0, p % 97, 500, now()
      FROM generate_series(1, ${products}) p;
    INSERT INTO "ProductImage" ("id","productId","storageKey","position","altText")
      SELECT 'cmimg' || lpad(p::text, 12, '0') || '-' || n, 'cmprod' || lpad(p::text, 19, '0'),
        'catalog/products/producto-' || p || '/' || md5(p || '-' || n) || '.webp', n, 'Producto deportivo ' || p
      FROM generate_series(1, ${products}) p, generate_series(1, ${perProduct(images)}) n;
    INSERT INTO "ProductVariant" ("id","productId","sku","name","attributes","quantity","primaryImageId","updatedAt")
      SELECT 'cmvar' || lpad(p::text, 12, '0') || '-' || n, 'cmprod' || lpad(p::text, 19, '0'), 'SKU-' || p || '-' || n,
        CASE n WHEN 1 THEN 'Vainilla' ELSE 'Chocolate' END, jsonb_build_object('sabor', CASE n WHEN 1 THEN 'v1' ELSE 'v2' END),
        CASE WHEN p % 11 = 0 THEN 0 ELSE 5 END, 'cmimg' || lpad(p::text, 12, '0') || '-1', now()
      FROM generate_series(1, ${products}) p, generate_series(1, ${perProduct(variants)}) n;
    INSERT INTO "ProductCategory" ("productId","categoryId")
      SELECT 'cmprod' || lpad(p::text, 19, '0'), 'cat' || ((p + n * 7) % ${slugs.length})
      FROM generate_series(1, ${products}) p, generate_series(0, ${perProduct(links)} - 1) n;
    DO $$ BEGIN
      IF (SELECT count(*) FROM "Product") <> ${products} OR (SELECT count(*) FROM "ProductVariant") <> ${variants}
        OR (SELECT count(*) FROM "ProductImage") <> ${images} OR (SELECT count(*) FROM "ProductCategory") <> ${links}
      THEN RAISE EXCEPTION 'unexpected fixture size'; END IF;
    END $$;
    COMMIT;`;
}

/** Counts bytes in both directions and SQL statements sent by the client (plaintext protocol). */
async function startProxy(targetPort: number) {
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    const upstream = createConnection({ host: "127.0.0.1", port: targetPort });
    let buffer = Buffer.alloc(0);
    let startup = true;
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => socket.destroy());
      socket.on("close", () => { client.destroy(); upstream.destroy(); sockets.delete(socket); });
    }
    client.on("data", (chunk: Buffer) => {
      counters.toDb += chunk.length;
      upstream.write(chunk);
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const header = startup ? 0 : 1;
        if (buffer.length < header + 4) break;
        const end = header + buffer.readInt32BE(header);
        if (buffer.length < end) break;
        if (!startup) {
          const type = String.fromCharCode(buffer[0]!);
          // Simple query: SQL. Parse: statement name, then SQL.
          if (type === "Q" || type === "P") {
            const from = type === "Q" ? 5 : buffer.indexOf(0, 5) + 1;
            const sql = buffer.toString("utf8", from, buffer.indexOf(0, from)).trimStart();
            counters.statements += 1;
            if (/^(SELECT|WITH)\b/i.test(sql)) counters.selects += 1;
          }
        }
        startup = false;
        buffer = buffer.subarray(end);
      }
    });
    upstream.on("data", (chunk: Buffer) => { counters.fromDb += chunk.length; client.write(chunk); });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    port: (server.address() as AddressInfo).port,
    close: () => { sockets.forEach((socket) => socket.destroy()); server.close(); },
  };
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

function buildBackend(): void {
  const options = { cwd: backend, shell: true, stdio: "inherit" as const, timeout: 600_000 };
  const env = { ...process.env, DATABASE_URL: "postgresql://build:build@127.0.0.1:1/build" };
  for (const command of ["npx prisma generate", "npm run build"]) {
    const result = spawnSync(command, { ...options, env });
    if (result.status !== 0) throw new Error(`Backend build step failed: ${command}`);
  }
}

type Result = { flow: string; apiRequests: number; selects: number; fromDb: number; toDb: number };
type Flow = { name: string; run: () => Promise<void> };

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** Drives the real frontend adapters/route resolvers of the checked-out tree. */
async function storefrontFlows(apiBaseUrl: string): Promise<Flow[]> {
  process.env.NEXT_PUBLIC_CATALOG_API_BASE_URL = apiBaseUrl;
  delete process.env.NEXT_PUBLIC_DATA_SOURCE;
  delete process.env.NEXT_RUNTIME;

  const { getCatalogRepository, CATALOG_LISTING_SORT } = await import("../../src/lib/api/catalog/catalog.repository");
  const { resolveShopRoute } = await import("../../src/lib/data/shop-routes");
  const { resolveProductListing } = await import("../../src/lib/product-listing");
  const quickBuy = await import("../../src/lib/quick-buy-products");
  const catalog = getCatalogRepository("api");
  const ok = (result: { status: string }, flow: string) => assert(result.status === "success", `${flow}: ${result.status}`);

  // A customer with four favorites for Mi cuenta (setup is not measured).
  const registration = await fetch(`${apiBaseUrl}/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "egress@example.test", password: `Aa1!${password}` }),
  });
  const session = await registration.json() as { accessToken?: string };
  assert(session.accessToken, `register failed: ${registration.status}`);
  const authorization = { authorization: `Bearer ${session.accessToken}` };
  const favorites = [3, 101, 205, 402].map((p) => ({ id: `cmprod${String(p).padStart(19, "0")}`, slug: `producto-${p}` }));
  for (const { id } of favorites) {
    const added = await fetch(`${apiBaseUrl}/wishlist/${id}`, { method: "POST", headers: authorization });
    assert(added.ok, `wishlist setup failed: ${added.status}`);
  }

  // Mi cuenta page code decides: server-side full catalog (before) or per-favorite reads (after).
  const accountPage = readFileSync(join(root, "src/app/(shop)/mi-cuenta/page.tsx"), "utf8");

  return [
    {
      name: "Home (current page)",
      run: async () => ok(await catalog.getPublicListing({ limit: 12, sort: CATALOG_LISTING_SORT.BEST_SELLING }), "home"),
    },
    {
      name: "Home (deployed a0524b6: getPublicProducts)",
      run: async () => ok(await catalog.getPublicProducts(), "home fan-out"),
    },
    {
      name: "Category listing /suplementos/proteinas",
      run: async () => {
        const listing = await resolveProductListing(["suplementos", "proteinas"], {}, catalog);
        assert(listing?.status === "success", `listing: ${listing?.status}`);
      },
    },
    { name: "Brand directory /marcas", run: async () => ok(await catalog.getPublicBrands(), "brands") },
    {
      name: "Product detail + related",
      run: async () => {
        const route = await resolveShopRoute(["productos", "producto-101"]);
        assert(route.type === "product" && route.related.length > 0, `detail: ${route.type}`);
      },
    },
    {
      name: "Cart offers",
      run: async () => {
        // Array before the fix, { products, unavailable } after it.
        const result: unknown = await quickBuy.getQuickBuyOfferProducts([favorites[0]!.id]);
        const offers = Array.isArray(result) ? result : (result as { products?: unknown[] }).products;
        assert(offers && offers.length > 0, "no cart offers");
      },
    },
    {
      name: "Quick-buy product",
      run: async () => assert(await quickBuy.getQuickBuyProductBySlug("producto-101"), "no quick-buy product"),
    },
    {
      name: "Mi cuenta (4 favorites)",
      run: async () => {
        const fullCatalog = accountPage.includes("getPublicProducts");
        if (fullCatalog) ok(await catalog.getPublicProducts(), "account catalog");
        const wishlist = await fetch(`${apiBaseUrl}/wishlist`, { headers: authorization });
        assert(wishlist.ok && ((await wishlist.json()) as unknown[]).length === 4, `wishlist: ${wishlist.status}`);
        if (!fullCatalog) {
          for (const { slug } of favorites) ok(await catalog.getPublicProductBySlug(slug), "favorite detail");
        }
      },
    },
  ];
}

async function measure(flow: Flow): Promise<Result> {
  await delay(100);
  Object.assign(counters, { fromDb: 0, toDb: 0, selects: 0, statements: 0, apiRequests: 0 });
  await flow.run();
  await delay(100);
  const { apiRequests, selects, fromDb, toDb } = counters;
  return { flow: flow.name, apiRequests, selects, fromDb, toDb };
}

function table(title: string, results: Result[]): string {
  const format = (value: number) => value.toLocaleString("en-US");
  const sum = (key: "apiRequests" | "selects" | "fromDb" | "toDb") => results.reduce((total, row) => total + row[key], 0);
  return [
    `**${title}**`,
    "",
    "| Flow | API requests | SELECTs | DB→API bytes | API→DB bytes |",
    "| --- | ---: | ---: | ---: | ---: |",
    ...results.map((r) => `| ${r.flow} | ${r.apiRequests} | ${r.selects} | ${format(r.fromDb)} | ${format(r.toDb)} |`),
    `| Total | ${sum("apiRequests")} | ${sum("selects")} | ${format(sum("fromDb"))} | ${format(sum("toDb"))} |`,
  ].join("\n");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const jsonFile = args.includes("--json") ? args[args.indexOf("--json") + 1] : undefined;
  if (!args.includes("--no-build")) buildBackend();

  let containerId: string | undefined;
  let proxy: Awaited<ReturnType<typeof startProxy>> | undefined;
  let api: ChildProcess | undefined;
  let apiLog = "";
  try {
    containerId = docker(["run", "--detach", "--publish", "127.0.0.1::5432", "--env", `POSTGRES_DB=${database}`,
      "--env", `POSTGRES_PASSWORD=${password}`, "postgres:16"]);
    const dbPort = Number(docker(["port", containerId, "5432/tcp"]).split(":").pop());
    // The init server listens on a Unix socket only; TCP readiness means the final server.
    const dbDeadline = Date.now() + 60_000;
    while (spawnSync("docker", ["exec", containerId, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"], { timeout: 5_000 }).status !== 0) {
      assert(Date.now() < dbDeadline, "PostgreSQL was not ready");
      await delay(300);
    }
    const psql = ["exec", "-i", containerId, "psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", database];
    const migrations = join(backend, "prisma", "migrations");
    for (const entry of readdirSync(migrations, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort()) {
      docker(psql, readFileSync(join(migrations, entry, "migration.sql"), "utf8"));
    }
    docker(psql, seedSql());
    docker(psql, "ANALYZE;");

    proxy = await startProxy(dbPort);
    const apiPort = await freePort();
    const apiBaseUrl = `http://127.0.0.1:${apiPort}/api/v1`;
    const secret = () => randomBytes(32).toString("hex");
    const entry = ["dist/main.js", "dist/src/main.js"].find((file) => spawnSync("node", ["-e", `require('fs').accessSync('${file}')`], { cwd: backend }).status === 0);
    assert(entry, "backend build output not found; run without --no-build");
    api = spawn("node", [entry], {
      cwd: backend,
      env: {
        ...process.env,
        NODE_ENV: "test",
        PORT: String(apiPort),
        DATABASE_URL: `postgresql://postgres:${password}@127.0.0.1:${proxy.port}/${database}?sslmode=disable`,
        JWT_ACCESS_SECRET: secret(),
        JWT_REFRESH_SECRET: secret(),
        ADMIN_GATE_SIGNING_SECRET: secret(),
        ASSETS_BASE_URL: "https://assets.example.test",
        THROTTLE_LIMIT: "1000",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const stream of [api.stdout, api.stderr]) stream?.on("data", (chunk) => { apiLog = (apiLog + chunk).slice(-4_000); });

    const apiDeadline = Date.now() + 60_000;
    // Warm the connection with a database-backed read before measuring.
    while (!(await fetch(`${apiBaseUrl}/categories`).then((r) => r.ok, () => false))) {
      assert(api.exitCode === null && Date.now() < apiDeadline, "API did not start");
      await delay(300);
    }

    const flows = await storefrontFlows(apiBaseUrl);
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      counters.apiRequests += 1;
      const response = await realFetch(input, init);
      assert(response.ok, `API ${response.status} for ${String(input)}`);
      return response;
    };

    const cold: Result[] = [];
    for (const flow of flows) cold.push(await measure(flow));

    // Warm pass: enable the Next server runtime so any public read cache applies, prime, then measure.
    process.env.NEXT_RUNTIME = "nodejs";
    const warm: Result[] = [];
    for (const flow of flows) {
      await flow.run();
      warm.push(await measure(flow));
    }

    console.log(`\n${table("Cold (no frontend cache)", cold)}\n\n${table("Repeat visit (NEXT_RUNTIME=nodejs, primed)", warm)}\n`);
    if (jsonFile) writeFileSync(resolve(jsonFile), JSON.stringify({ size: SIZE, cold, warm }, null, 2));
  } catch (error) {
    if (apiLog) console.error(apiLog);
    throw error;
  } finally {
    api?.kill();
    proxy?.close();
    if (containerId) docker(["rm", "--force", "--volumes", containerId]);
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
