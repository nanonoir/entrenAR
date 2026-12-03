import { runConfigureCommerceCommand } from "./configure-commerce.command";

const deadline = setTimeout(() => {
  console.error("Commerce configuration failed: execution deadline exceeded; inspect destination before retry.");
  process.exit(1);
}, 60_000);
void runConfigureCommerceCommand(process.argv.slice(2)).then((result) => {
  console.log(JSON.stringify(result));
}).catch((error: unknown) => {
  // Raw pg/Prisma exceptions may contain credentials; only our own rejection messages are printed.
  const message = error instanceof Error && /^(Release target|Commerce configuration) rejected: /.test(error.message) ? error.message : "authorization, prerequisites or transaction failed.";
  console.error(`Commerce configuration failed: ${message} No automatic repair was attempted.`);
  process.exitCode = 1;
}).finally(() => clearTimeout(deadline));
