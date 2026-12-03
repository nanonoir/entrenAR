import { Client } from "pg";

import { identifyDatabaseTarget } from "../catalog-scraper/operations/database-target";
import { resanitizeDescriptions } from "./resanitize-descriptions";

// showcase:resanitize-descriptions -- (--dry-run | --apply --backup-dir <dir>) --confirm-db-fingerprint <fp>
// The target comes only from RESANITIZE_DATABASE_URL; DATABASE_URL is never used.
function flag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

async function main(argv: string[]): Promise<void> {
  const apply = argv.includes("--apply");
  if (apply === argv.includes("--dry-run")) throw new Error("Resanitize rejected: pass exactly one of --dry-run or --apply.");
  const connectionString = process.env["RESANITIZE_DATABASE_URL"];
  if (!connectionString) throw new Error("Resanitize rejected: RESANITIZE_DATABASE_URL is required.");
  const { fingerprint } = identifyDatabaseTarget(connectionString);
  if (flag(argv, "--confirm-db-fingerprint") !== fingerprint) {
    throw new Error(`Resanitize rejected: --confirm-db-fingerprint must equal ${fingerprint} for this target.`);
  }
  const client = new Client({ connectionString, connectionTimeoutMillis: 15_000, statement_timeout: 60_000 });
  await client.connect();
  try {
    const backupDir = flag(argv, "--backup-dir");
    const report = await resanitizeDescriptions(client, { apply, ...(backupDir ? { backupDir } : {}) });
    console.log(JSON.stringify({ fingerprint, ...report }, null, 2));
  } finally {
    await client.end();
  }
}

void main(process.argv.slice(2)).catch((error: unknown) => {
  // Raw pg/filesystem exceptions may contain credentials or paths; only our own messages are printed.
  const message = error instanceof Error && error.message.startsWith("Resanitize rejected: ") ? error.message : "Resanitize failed; the transaction was not committed or its outcome is unknown. Rerun with --dry-run.";
  console.error(message);
  process.exitCode = 1;
});
