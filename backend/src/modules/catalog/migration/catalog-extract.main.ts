import { Client } from "pg";

import { runCatalogExtract, writeBundleFile } from "./catalog-extract";

// Read-only extraction into a sanitized, media-free bundle.
// extract --connection-env <ENV_VAR_NAME> --out <bundle.json>
// The variable is named explicitly; DATABASE_URL is never used implicitly. Existing files are not overwritten.
function flag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

async function main(argv: string[]): Promise<number> {
  try {
    const counts = await runCatalogExtract(
      { connectionEnv: flag(argv, "--connection-env"), out: flag(argv, "--out") },
      process.env,
      {
        connect: async (connectionString) => {
          const client = new Client({ connectionString });
          await client.connect();
          return client;
        },
        write: writeBundleFile,
      },
    );
    console.log(JSON.stringify(counts));
    return 0;
  } catch {
    // Driver errors can embed host/user details; keep the output generic.
    console.error("Catalog extraction failed.");
    return 1;
  }
}

void main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
});
