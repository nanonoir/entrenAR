import { readFileSync } from "node:fs";

import { loadCatalogBundleToStage, type StageLoadResult } from "./catalog-migration.persistence";
import { readProtectedIdentity, type ProtectedStageIdentity } from "./catalog-stage.guard";

// Loads a reviewed, media-free bundle into an empty protected staging database.
// load --bundle <bundle.json> --connection-env <ENV_VAR_NAME> --ca-file <ca.pem>
// Explicit sources only: the protected identity comes from the CATALOG_STAGE_PROTECTED_* variables
// (independent of the URL), the URL from the named variable, the CA from the named file.
// DATABASE_URL and any other variable are never used implicitly, and nothing falls back.
// Output is limited to post-commit counts; failures print a generic message.

export interface CatalogStageArgs {
  bundle?: string;
  connectionEnv?: string;
  caFile?: string;
}

export interface CatalogStageDeps {
  readFile: (path: string) => string;
  load: (identity: ProtectedStageIdentity, url: string, ca: string, bundle: unknown) => Promise<StageLoadResult>;
}

export class CatalogStageUsageError extends Error {}

function required(value: string | undefined, name: string): string {
  if (!value || value.startsWith("--")) throw new CatalogStageUsageError(`Missing ${name}.`);
  return value;
}

/** Returns post-commit counts only. Every source is read before any connection is attempted. */
export async function runCatalogStage(
  args: CatalogStageArgs,
  env: Record<string, string | undefined>,
  deps: CatalogStageDeps,
): Promise<StageLoadResult["counts"]> {
  const bundlePath = required(args.bundle, "--bundle");
  const connectionEnv = required(args.connectionEnv, "--connection-env");
  const caFile = required(args.caFile, "--ca-file");
  if (connectionEnv.startsWith("CATALOG_STAGE_PROTECTED_")) {
    throw new CatalogStageUsageError("--connection-env must not name a protected identity variable.");
  }

  const identity = readProtectedIdentity(env);
  const url = env[connectionEnv];
  if (!url) throw new Error("Connection variable is not set.");
  const ca = deps.readFile(caFile);
  const bundle: unknown = JSON.parse(deps.readFile(bundlePath));

  return (await deps.load(identity, url, ca, bundle)).counts;
}

function flag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

export async function runCatalogStageCommand(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
  deps: CatalogStageDeps = { readFile: (path) => readFileSync(path, "utf8"), load: loadCatalogBundleToStage },
): Promise<number> {
  try {
    if (argv[0] !== "load") throw new CatalogStageUsageError("Command: load.");
    const counts = await runCatalogStage(
      { bundle: flag(argv, "--bundle"), connectionEnv: flag(argv, "--connection-env"), caFile: flag(argv, "--ca-file") },
      env,
      deps,
    );
    process.stdout.write(`${JSON.stringify(counts)}\n`);
    return 0;
  } catch (error) {
    // Driver and parser errors can embed hosts, users or data; only usage errors are echoed.
    const message = error instanceof CatalogStageUsageError
      ? `${error.message} Usage: load --bundle <bundle.json> --connection-env <ENV_VAR_NAME> --ca-file <ca.pem>`
      : "Catalog staging load failed. Commit status may be unknown; reconcile the destination read-only before retrying.";
    process.stderr.write(`${message}\n`);
    return 1;
  }
}

if (require.main === module) {
  void runCatalogStageCommand(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
