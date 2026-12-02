import { runCaptureBaseline } from "./capture-baseline.evidence";

const deadline = setTimeout(() => {
  console.error("Baseline capture failed: execution deadline exceeded; inspect destination before retry.");
  process.exit(1);
}, 120_000);
void runCaptureBaseline(process.argv.slice(2)).then((result) => {
  console.log(JSON.stringify({ fingerprint: result.fingerprint, ...result.report }));
  process.exitCode = result.exitCode;
}).catch((error: unknown) => {
  // Raw pg/Prisma/filesystem exceptions may contain credentials or paths; only our own rejection messages are printed.
  const message = error instanceof Error && /^(Release target|Baseline capture) rejected: [^\r\n]*$/.test(error.message) ? error.message : "authorization, prerequisites or transaction failed.";
  console.error(`Baseline capture failed: ${message} No automatic repair was attempted.`);
  process.exitCode = 1;
}).finally(() => clearTimeout(deadline));
