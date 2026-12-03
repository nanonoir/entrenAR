import { readFile, stat } from "node:fs/promises";
import { authorizeTarget, assertNeonRuntime, NEON_EXTRA_KEYS, NEON_RELEASE_PURPOSE, parseNeonEvidence, type NeonRunCounts } from "./target-policy";
import { RunStore } from "../catalog-scraper/run/run-store";
import { assembleScenario, type ScenarioInput } from "./scenario";
import { authorizeReleaseTarget, parseFlags, RELEASE_DATABASE_URL_ENV, RELEASE_INVENTORY_FILE_ENV } from "../showcase-release/release-target";

export interface ShowcaseCommandInput extends ScenarioInput {
  authorizationPath: string;
  /** Neon release purpose only. */
  confirmFingerprint?: string;
  caFile?: string;
  runRoot?: string;
}
export function parseShowcaseArguments(args: readonly string[]): ShowcaseCommandInput {
  const values = new Map<string, string>();
  const required = ["--seed", "--reference-date", "--authorization"];
  const allowed = [...required, "--confirm-db-fingerprint", "--ca-file", "--run-root"];
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]!, value = args[index + 1];
    if (!allowed.includes(key) || values.has(key) || !value || value.startsWith("--")) throw new Error("Expected --seed, --reference-date and --authorization exactly once.");
    values.set(key, value);
  }
  const reference = values.get("--reference-date");
  if (!required.every((key) => values.has(key)) || !reference || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(reference)) throw new Error("Showcase requires an explicit UTC ISO reference instant.");
  const result: ShowcaseCommandInput = { seed: values.get("--seed")!, referenceDate: new Date(reference), authorizationPath: values.get("--authorization")!, ...(values.has("--confirm-db-fingerprint") ? { confirmFingerprint: values.get("--confirm-db-fingerprint")! } : {}), ...(values.has("--ca-file") ? { caFile: values.get("--ca-file")! } : {}), ...(values.has("--run-root") ? { runRoot: values.get("--run-root")! } : {}) };
  assembleScenario(result);
  if (result.referenceDate.toISOString() !== reference.replace(/Z$/, reference.includes(".") ? "Z" : ".000Z")) throw new Error("Showcase reference instant is invalid.");
  return result;
}

/** The generator keeps taking only `CRM_SHOWCASE_DATABASE_URL`; the guard receives it under its own variable name. */
function releaseEnvironment(): Record<string, string | undefined> {
  return { [RELEASE_DATABASE_URL_ENV]: process.env["CRM_SHOWCASE_DATABASE_URL"], [RELEASE_INVENTORY_FILE_ENV]: process.env[RELEASE_INVENTORY_FILE_ENV] };
}

/** Read-only: image and category-link counts of the guard-verified IMPORTED run (the guard exposes products and variants only). */
export async function readRunCounts(runRoot: string, runId: string): Promise<NeonRunCounts> {
  const run = await new RunStore(runRoot).load(runId).catch(() => { throw new Error("Neon showcase release rejected: import run cannot be read."); });
  const receipt = run.results["import"] as { counts?: Record<string, unknown> } | undefined;
  const { images, categoryLinks } = receipt?.counts ?? {};
  if (typeof images !== "number" || typeof categoryLinks !== "number") throw new Error("Neon showcase release rejected: import receipt lacks image and category-link counts.");
  return { images, categoryLinks };
}

async function readManifest(path: string): Promise<unknown> {
  if ((await stat(path)).size > 16_384) throw new Error("Showcase authorization is too large.");
  try { return JSON.parse(await readFile(path, "utf8")); } catch { throw new Error("Showcase authorization cannot be read."); }
}

/** `--inspect --authorization <file> --confirm-db-fingerprint <fp> [--ca-file <file>]`: read-only digest and safe counts. */
async function runInspect(args: readonly string[]): Promise<void> {
  assertNeonRuntime(process.env["NODE_ENV"]);
  const flags = parseFlags(args, ["--authorization", "--confirm-db-fingerprint", "--run-root"], ["--ca-file"]);
  const caFile = flags.get("--ca-file");
  const target = await authorizeReleaseTarget({ purpose: NEON_RELEASE_PURPOSE, authorizationPath: flags.get("--authorization")!, runRoot: flags.get("--run-root")!, confirmedFingerprint: flags.get("--confirm-db-fingerprint")!, extraKeys: NEON_EXTRA_KEYS, ...(caFile === undefined ? {} : { caFile }), env: releaseEnvironment() });
  const { NeonShowcaseRelease } = await import("./crm-showcase.service");
  console.log(JSON.stringify(await new NeonShowcaseRelease(target).inspect()));
}

async function runNeon(input: ShowcaseCommandInput): Promise<void> {
  if (!input.confirmFingerprint || !input.runRoot) throw new Error("Neon showcase release rejected: --confirm-db-fingerprint and --run-root are required.");
  const target = await authorizeReleaseTarget({ purpose: NEON_RELEASE_PURPOSE, authorizationPath: input.authorizationPath, runRoot: input.runRoot, confirmedFingerprint: input.confirmFingerprint, extraKeys: NEON_EXTRA_KEYS, ...(input.caFile === undefined ? {} : { caFile: input.caFile }), env: releaseEnvironment() });
  const evidence = parseNeonEvidence(target, await readRunCounts(input.runRoot, target.importEvidence.runId));
  // The guard opens its own verified client; DATABASE_URL, PrismaService and AppModule are never involved.
  const { NeonShowcaseRelease } = await import("./crm-showcase.service");
  console.log(JSON.stringify(await new NeonShowcaseRelease(target).run(input, evidence)));
}

export async function runShowcaseCommand(args: readonly string[]): Promise<void> {
  const inspect = args.filter((arg) => arg === "--inspect").length;
  if (inspect > 1) throw new Error("Expected --inspect at most once.");
  if (inspect === 1) return runInspect(args.filter((arg) => arg !== "--inspect"));
  const input = parseShowcaseArguments(args);
  const manifest = await readManifest(input.authorizationPath);
  const neon = typeof manifest === "object" && manifest !== null && (manifest as Record<string, unknown>)["purpose"] === NEON_RELEASE_PURPOSE;
  if (neon) {
    assertNeonRuntime(process.env["NODE_ENV"]);
    return runNeon(input);
  }
  if (input.confirmFingerprint !== undefined || input.caFile !== undefined || input.runRoot !== undefined) throw new Error("Fingerprint confirmation is only available for the Neon release purpose.");
  const url = process.env["CRM_SHOWCASE_DATABASE_URL"];
  const target = authorizeTarget(url, manifest, process.env["NODE_ENV"]);
  // Bind only after authorization. No AppModule, seed, reset, storage or delivery clients are bootstrapped.
  const prior = process.env["DATABASE_URL"];
  process.env["DATABASE_URL"] = url;
  const { PrismaService } = await import("../../common/prisma/prisma.service");
  const { CrmShowcaseService } = await import("./crm-showcase.service");
  const prisma = new PrismaService();
  try {
    const result = await new CrmShowcaseService(prisma, target).run(input);
    console.log(JSON.stringify(result));
  } finally {
    await prisma.$disconnect();
    if (prior === undefined) delete process.env["DATABASE_URL"]; else process.env["DATABASE_URL"] = prior;
  }
}
