import { runProvisionAdminsCommand } from "./provision-admins.command";

const deadline = setTimeout(() => {
  console.error("Admin provisioning failed: execution deadline exceeded; inspect destination before retry.");
  process.exit(1);
}, 60_000);
void runProvisionAdminsCommand(process.argv.slice(2)).then((result) => {
  console.log(JSON.stringify(result));
}).catch((error: unknown) => {
  // Raw pg/Prisma/bcrypt exceptions may contain credentials; only our own rejection messages are printed.
  const message = error instanceof Error && /^(Release target|Admin provisioning) rejected: /.test(error.message) ? error.message : "authorization, prerequisites or transaction failed.";
  console.error(`Admin provisioning failed: ${message} No automatic repair was attempted.`);
  process.exitCode = 1;
}).finally(() => clearTimeout(deadline));
