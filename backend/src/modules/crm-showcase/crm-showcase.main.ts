import "reflect-metadata";
import { runShowcaseCommand } from "./crm-showcase.command";
import { NEON_RELEASE_TRANSACTION_TIMEOUT_MS } from "./crm-showcase.service";

// Neon release mode is selected by the fingerprint confirmation; local purposes keep the original deadline.
const neonRelease = process.argv.includes("--confirm-db-fingerprint");
const deadline = setTimeout(() => {
  console.error("CRM showcase failed: execution deadline exceeded; inspect destination before retry.");
  process.exit(1);
}, neonRelease ? NEON_RELEASE_TRANSACTION_TIMEOUT_MS + 60_000 : 135_000);
void runShowcaseCommand(process.argv.slice(2)).catch((error: unknown) => {
  // Raw Prisma/pg/filesystem exceptions may contain credentials or contact data; only our own release rejections are shown.
  const detail = error instanceof Error && /^(Release target|Neon showcase release) rejected: [^\r\n]*$/.test(error.message) ? ` ${error.message}` : "";
  console.error(`CRM showcase failed: authorization, prerequisites or transaction rejected.${detail} No automatic repair was attempted.`);
  process.exitCode = 1;
}).finally(() => clearTimeout(deadline));
