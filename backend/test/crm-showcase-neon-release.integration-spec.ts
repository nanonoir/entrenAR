import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { PrismaPg } from "@prisma/adapter-pg";

import { MutationGate } from "../src/common/prisma/mutation-gate";
import type { PrismaService } from "../src/common/prisma/prisma.service";
import { PrismaClient, type Prisma } from "../src/generated/prisma/client";
import { PrismaCatalogImportRepository } from "../src/modules/catalog-import/catalog-import.repository";
import { CatalogImportService } from "../src/modules/catalog-import/catalog-import.service";
import { FAULT_POINT, NeonShowcaseRelease, readBaseline } from "../src/modules/crm-showcase/crm-showcase.service";
import { assembleScenario, COMPLETION_ID, digest, SHOWCASE_COUNTS } from "../src/modules/crm-showcase/scenario";
import { NEON_RELEASE_PURPOSE, type NeonReleaseEvidence } from "../src/modules/crm-showcase/target-policy";
import { configureCommerce } from "../src/modules/showcase-release/configure-commerce.command";
import type { AuthorizedReleaseTarget } from "../src/modules/showcase-release/release-target";

const backend = resolve(__dirname, "..");
const database = "crm_showcase_release_test";
const role = "showcase_test";
const input = { seed: "release-integration", referenceDate: new Date("2026-12-03T12:00:00Z") };

function docker(args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", timeout: 30_000 }).trim();
}

class TestGate extends MutationGate {
  readOnly = false;

  override runExclusive<T>(client: PrismaClient, callback: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return super.runExclusive(client, async (tx) => {
      if (this.readOnly) await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      return callback(tx);
    }, { timeout: 120_000, maxWait: 15_000 });
  }
}

describe("CRM showcase Neon release on PostgreSQL 16", () => {
  let containerId: string | undefined;
  let prisma: PrismaClient | undefined;
  let release: NeonShowcaseRelease;
  let evidence: NeonReleaseEvidence;
  const gate = new TestGate();

  async function stateDigest(): Promise<string> {
    return digest(await prisma!.$transaction(async (tx) => ({
      baseline: await readBaseline(tx),
      attempts: await tx.paymentAttempt.findMany(),
      notifications: await tx.paymentNotification.findMany(),
      work: await tx.scheduledWork.findMany(),
    })));
  }

  beforeAll(async () => {
    // Always own the target: never read a database URL from the environment.
    const password = randomUUID();
    containerId = docker([
      "create", "--publish", "127.0.0.1::5432", "--env", `POSTGRES_DB=${database}`,
      "--env", `POSTGRES_USER=${role}`, "--env", `POSTGRES_PASSWORD=${password}`,
      "--entrypoint", "bash", "postgres:16", "-ec", [
        "mkdir /test-tls",
        "openssl req -x509 -newkey rsa:2048 -noenc -days 1 -subj /CN=localhost -addext subjectAltName=DNS:localhost,IP:127.0.0.1 -keyout /test-tls/server.key -out /test-tls/server.crt",
        "chown -R postgres:postgres /test-tls",
        "exec docker-entrypoint.sh postgres -c ssl=on -c ssl_key_file=/test-tls/server.key -c ssl_cert_file=/test-tls/server.crt",
      ].join("\n"),
    ]);
    docker(["start", containerId]);
    const binding = /^127\.0\.0\.1:(\d+)$/.exec(docker(["port", containerId, "5432/tcp"]));
    if (!binding) throw new Error("Expected a loopback Docker port binding.");
    const port = Number(binding[1]);
    const deadline = Date.now() + 20_000;
    for (;;) {
      // TCP only: the image's initialization server uses a Unix socket.
      const ready = spawnSync("docker", ["exec", containerId, "pg_isready", "-h", "127.0.0.1", "-U", role, "-d", database], { timeout: 3_000 });
      if (ready.error) throw ready.error;
      if (ready.status === 0) break;
      if (Date.now() >= deadline) throw new Error("The PostgreSQL container did not become ready.");
      await delay(200);
    }

    const url = `postgresql://${role}:${password}@127.0.0.1:${port}/${database}?sslmode=require`;
    execFileSync(process.execPath, [resolve(backend, "node_modules/prisma/build/index.js"), "migrate", "deploy"], {
      cwd: backend, env: { ...process.env, DATABASE_URL: url }, encoding: "utf8", timeout: 60_000,
    });
    const connection = { host: "127.0.0.1", port, database, user: role, password, ssl: { ca: docker(["exec", containerId, "cat", "/test-tls/server.crt"]), rejectUnauthorized: true, servername: "localhost" } };
    const createClient = () => new PrismaClient({ adapter: new PrismaPg(connection, { schema: "public" }) });
    prisma = createClient();
    await prisma.category.create({ data: { id: "import-test", slug: "import-test", name: "Test category", visibility: "VISIBLE" } });
    const catalogImport = new CatalogImportService(new PrismaCatalogImportRepository(prisma as unknown as PrismaService, new MutationGate()), { exists: async () => true });
    const manifest = { products: Array.from({ length: 12 }, (_, index) => ({
      slug: `import-test-${index}`, name: `Test product ${index}`, price: 8000, weightGrams: 1000,
      heightCm: 10, widthCm: 20, lengthCm: 5, categorySlugs: ["import-test"],
      images: [{ position: 1, storageKey: `products/import-test-${index}/1.webp` }],
      variants: [{ sku: `TEST-${index}`, stockMode: "TRACKED", quantity: 0 }],
    })) };
    const imported = await catalogImport.importCatalog(manifest, "fixture-import");
    expect(imported).toMatchObject({ ok: true, counts: { products: 12, variants: 12, images: 12, categoryLinks: 12 } });
    await expect(prisma.$transaction(configureCommerce)).resolves.toMatchObject({ status: "created" });

    const fingerprint = digest([connection.host, port, database, role]);
    const importEvidence = { runId: imported.runId!, targetFingerprint: fingerprint, manifestSha256: digest(manifest), counts: imported.counts! };
    const target: AuthorizedReleaseTarget = {
      purpose: NEON_RELEASE_PURPOSE, fingerprint, importEvidence, connection, manifest: {},
      inventory: { id: "local-docker", project: "test", branchId: "test", endpointId: "test", database, role },
    };
    release = new NeonShowcaseRelease(target, { createClient, gate });
    const inspected = await release.inspect();
    expect(inspected).toMatchObject({ status: "inspected", completionMarker: "absent", prerequisites: "satisfied", persistence: "satisfied" });
    const { baselineDigest } = inspected;
    const backupSha256 = digest("fixture-backup");
    evidence = {
      releaseRef: "local-docker-test", baselineDigest, backupSha256, importEvidence,
      restoreEvidence: { verified: true, dumpSha256: backupSha256, sourceBaselineDigest: baselineDigest, restoredBaselineDigest: baselineDigest, restoreFingerprint: digest("fixture-restore-target"), description: "Synthetic integration evidence only" },
    };
  }, 120_000);

  afterAll(async () => {
    try {
      await prisma?.$disconnect();
    } finally {
      if (containerId) docker(["rm", "--force", "--volumes", containerId]);
    }
  }, 35_000);

  it("rolls back the imported baseline, including stock, ledger and marker, on a failure after the ledger", async () => {
    const before = await stateDigest();
    await expect(release.run(input, evidence, (point) => {
      if (point === FAULT_POINT.AFTER_LEDGER) throw new Error("injected after-ledger fault");
    })).rejects.toThrow("injected after-ledger fault");
    expect(await stateDigest()).toBe(before);
    expect(await prisma!.orderHistory.findUnique({ where: { id: COMPLETION_ID } })).toBeNull();
  }, 120_000);

  it("generates without provider side effects, reruns read-only, and rejects missing generated dependencies", async () => {
    await expect(release.run(input, evidence)).resolves.toMatchObject({ status: "generated", counts: SHOWCASE_COUNTS });
    expect(await prisma!.order.count()).toBe(SHOWCASE_COUNTS.orders);
    expect(await prisma!.orderPayment.count({ where: { paymentMethodId: "mercado-pago", paymentOptionId: "mp-instant", provider: null, activeAttemptId: null } })).toBe(SHOWCASE_COUNTS.orders);
    expect(await prisma!.paymentAttempt.count()).toBe(0);
    expect(await prisma!.paymentNotification.count()).toBe(0);
    expect(await prisma!.scheduledWork.count()).toBe(0);

    await prisma!.user.createMany({ data: ["owner", "demo"].map((name) => ({ email: `${name}@example.invalid`, role: "ADMIN", passwordHash: "unused-test-value" })) });
    await prisma!.cart.create({ data: { id: "visitor-cart" } });
    const scenario = assembleScenario(input);
    await prisma!.coupon.update({ where: { id: scenario.id("coupon", 0) }, data: { usageCount: { increment: 1 } } });
    gate.readOnly = true;
    const beforeRerun = await stateDigest();
    await expect(release.run(input, evidence)).resolves.toMatchObject({ status: "already-generated" });
    expect(await stateDigest()).toBe(beforeRerun);

    const item = await prisma!.orderItem.delete({ where: { id: scenario.id("order-item", "0:0") } });
    const missingItem = await stateDigest();
    await expect(release.run(input, evidence)).rejects.toThrow("Showcase namespace is incomplete");
    expect(await stateDigest()).toBe(missingItem);
    // Restore the fixture precisely so the absent payment is the only difference.
    await prisma!.$executeRaw`INSERT INTO "OrderItem" SELECT * FROM json_populate_record(NULL::"OrderItem", ${JSON.stringify(item)}::json)`;
    await expect(release.run(input, evidence)).resolves.toMatchObject({ status: "already-generated" });
    await prisma!.orderPayment.delete({ where: { id: scenario.id("payment", 0) } });
    const missingPayment = await stateDigest();
    await expect(release.run(input, evidence)).rejects.toThrow("Showcase namespace is incomplete");
    expect(await stateDigest()).toBe(missingPayment);
  }, 120_000);
});
