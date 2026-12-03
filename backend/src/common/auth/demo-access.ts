import { SetMetadata } from "@nestjs/common";
import type { AppConfig } from "../../config/app.config";

export const ADMIN_ACCESS = {
  DEMO: "demo",
  OWNER: "owner",
} as const;

export type AdminAccess = (typeof ADMIN_ACCESS)[keyof typeof ADMIN_ACCESS];

const EMAIL = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;
const normalizeEmail = (value: string) => value.trim().toLowerCase();
interface DemoIdentityConfig {
  ownerEmail?: string;
  demoEmails?: string;
}
export type CrmAuthConfig = AppConfig & { crmAdminIdentity?: DemoIdentityConfig };

export function readCrmAdminIdentity(env: Record<string, unknown>): DemoIdentityConfig {
  return {
    ...(env.OWNER_ADMIN_EMAIL === undefined ? {} : { ownerEmail: envText(env.OWNER_ADMIN_EMAIL) }),
    ...(env.DEMO_ADMIN_EMAILS === undefined ? {} : { demoEmails: envText(env.DEMO_ADMIN_EMAILS) }),
  };
}

const envText = (value: unknown) => typeof value === "string" ? value : "";
const demoEmails = (identity: DemoIdentityConfig) => identity.demoEmails?.split(",").map(normalizeEmail) ?? [];

export function isDemoAdminEmail(email: string, identity: DemoIdentityConfig): boolean {
  return demoEmails(identity).includes(normalizeEmail(email));
}

/** Showcase requires two explicit, disjoint identities. Only an ordinary, unconfigured deployment keeps legacy admin access. */
export function resolveAdminAccess(
  email: string,
  showcaseMode: boolean | undefined,
  config: DemoIdentityConfig = {},
): AdminAccess | undefined {
  if (showcaseMode === false && config.ownerEmail === undefined && config.demoEmails === undefined) {
    return ADMIN_ACCESS.OWNER;
  }
  if (showcaseMode !== true && showcaseMode !== false) return undefined;

  const owner = normalizeEmail(config.ownerEmail ?? "");
  const demos = demoEmails(config);
  if (!EMAIL.test(owner) || demos.length === 0 || demos.some((demo) => !EMAIL.test(demo) || demo === owner)) return undefined;

  const identity = normalizeEmail(email);
  if (owner === identity) return ADMIN_ACCESS.OWNER;
  if (demos.includes(identity)) return ADMIN_ACCESS.DEMO;
  return undefined;
}

export const DEMO_READ_METADATA_KEY = "crm-demo-read";

/** Attach only to handlers with reviewed read-only, non-sensitive responses. */
export const DemoRead = () => SetMetadata(DEMO_READ_METADATA_KEY, true);
