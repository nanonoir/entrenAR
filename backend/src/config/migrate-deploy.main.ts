import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { buildMigrationEnv } from "./release-database";

function main(): number {
  let env: NodeJS.ProcessEnv;
  try {
    env = buildMigrationEnv(process.env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Invalid migration configuration.");
    return 1;
  }

  const cwd = resolve(__dirname, "../../..");
  const cli = resolve(cwd, "node_modules/prisma/build/index.js");
  if (!existsSync(cli)) {
    console.error("Local Prisma CLI is missing. Run npm ci --include=dev in the backend release workspace.");
    return 1;
  }

  try {
    const { status } = spawnSync(
      process.execPath,
      [cli, "migrate", "deploy", "--config", "./prisma.config.ts", "--schema", "./prisma/schema.prisma"],
      // Prisma diagnostics can contain configuration or database details. Do not relay them.
      { cwd, env, stdio: "ignore" },
    );
    if (status === 0) {
      console.log("Release migrations completed successfully.");
      return 0;
    }
  } catch {
    // Report the same safe failure as a nonzero exit.
  }

  console.error("Prisma release migrations failed. Check release configuration and migration status securely.");
  return 1;
}

process.exitCode = main();
