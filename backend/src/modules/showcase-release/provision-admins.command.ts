import * as bcrypt from "bcrypt";

import { ADMIN_ACCESS, readCrmAdminIdentity, resolveAdminAccess } from "../../common/auth/demo-access";
import type { Prisma } from "../../generated/prisma/client";
import { Role } from "../../generated/prisma/enums";
import { authorizeReleaseTarget, parseFlags, reportReleaseTarget, runGuardedRelease, type GuardedReleaseDeps } from "./release-target";

export const PROVISION_ADMINS_PURPOSE = "showcase-provision-admins";
/** Same cost as `prisma/seed.ts`. */
export const ADMIN_PASSWORD_SALT_ROUNDS = 12;
const MIN_PASSWORD_LENGTH = 12; // backend login constraint
const MAX_PASSWORD_BYTES = 72; // bcrypt limit

export interface ProvisionAdminsInput {
  ownerEmail: string;
  demoEmail: string;
  ownerPassword: string;
  demoPassword: string;
}

export interface ProvisionAdminsResult {
  status: "created" | "unchanged";
  admins: 2;
}

const reject = (reason: string): never => { throw new Error(`Admin provisioning rejected: ${reason}.`); };
const canonical = (email: string) => email.trim().toLowerCase();

/** Validates identities with the runtime's own showcase-mode resolver and reads passwords from the process env. */
export function readProvisionInput(env: Record<string, string | undefined>): ProvisionAdminsInput {
  const identity = readCrmAdminIdentity(env);
  const demoList = (identity.demoEmails ?? "").split(",");
  if (demoList.length !== 1) return reject("exactly one initial DEMO_ADMIN_EMAILS entry is required");
  const ownerEmail = canonical(identity.ownerEmail ?? "");
  const demoEmail = canonical(demoList[0]!);
  if (resolveAdminAccess(ownerEmail, true, identity) !== ADMIN_ACCESS.OWNER || resolveAdminAccess(demoEmail, true, identity) !== ADMIN_ACCESS.DEMO) {
    return reject("owner and demo emails must be valid, normalized and disjoint");
  }
  const ownerPassword = env["OWNER_ADMIN_PASSWORD"];
  const demoPassword = env["DEMO_ADMIN_PASSWORD"];
  for (const password of [ownerPassword, demoPassword]) {
    if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH || Buffer.byteLength(password, "utf8") > MAX_PASSWORD_BYTES) {
      return reject(`passwords must be ${MIN_PASSWORD_LENGTH}+ characters and at most ${MAX_PASSWORD_BYTES} bytes`);
    }
  }
  if (ownerPassword === demoPassword) return reject("owner and demo passwords must be distinct");
  return { ownerEmail, demoEmail, ownerPassword: ownerPassword!, demoPassword: demoPassword! };
}

/** Checks and writes inside the caller's gated transaction. Writes only `User`. */
export async function provisionAdmins(tx: Prisma.TransactionClient, input: ProvisionAdminsInput): Promise<ProvisionAdminsResult> {
  const wanted = [input.ownerEmail, input.demoEmail];
  const users = await tx.user.findMany({ select: { email: true, role: true, passwordHash: true } });
  const matches = new Map<string, (typeof users)[number]>();
  for (const user of users) {
    const email = canonical(user.email);
    if (wanted.includes(email)) {
      if (user.email !== email) return reject("an email collides after normalization");
      matches.set(email, user);
    } else if (user.role === Role.ADMIN) {
      return reject("an unexpected administrator exists");
    }
  }
  for (const user of matches.values()) if (user.role !== Role.ADMIN) return reject("an identity is held by a non-admin account");
  if (matches.size === 1) return reject("the admin pair is partially provisioned");

  if (matches.size === 2) {
    const checks = await Promise.all([
      bcrypt.compare(input.ownerPassword, matches.get(input.ownerEmail)!.passwordHash),
      bcrypt.compare(input.demoPassword, matches.get(input.demoEmail)!.passwordHash),
    ]);
    if (!checks.every(Boolean)) return reject("an existing password hash does not match the supplied password");
    return { status: "unchanged", admins: 2 };
  }

  const [ownerHash, demoHash] = await Promise.all([
    bcrypt.hash(input.ownerPassword, ADMIN_PASSWORD_SALT_ROUNDS),
    bcrypt.hash(input.demoPassword, ADMIN_PASSWORD_SALT_ROUNDS),
  ]);
  // One statement: both rows or neither (and the surrounding transaction rolls back on any later failure).
  await tx.user.createMany({
    data: [
      { email: input.ownerEmail, passwordHash: ownerHash, role: Role.ADMIN },
      { email: input.demoEmail, passwordHash: demoHash, role: Role.ADMIN },
    ],
  });
  return { status: "created", admins: 2 };
}

export async function runProvisionAdminsCommand(
  args: readonly string[],
  env: Record<string, string | undefined> = process.env,
  deps?: GuardedReleaseDeps,
): Promise<ProvisionAdminsResult & { fingerprint: string }> {
  const flags = parseFlags(args, ["--authorization", "--confirm-db-fingerprint", "--run-root"], ["--ca-file"]);
  const input = readProvisionInput(env);
  const caFile = flags.get("--ca-file");
  const target = await authorizeReleaseTarget({
    purpose: PROVISION_ADMINS_PURPOSE,
    authorizationPath: flags.get("--authorization")!,
    runRoot: flags.get("--run-root")!,
    confirmedFingerprint: flags.get("--confirm-db-fingerprint")!,
    ...(caFile === undefined ? {} : { caFile }),
    env,
  });
  const result = await runGuardedRelease(target, (tx) => provisionAdmins(tx, input), deps);
  return { ...result, fingerprint: reportReleaseTarget(target).fingerprint };
}
