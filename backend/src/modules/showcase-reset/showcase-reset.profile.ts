import { isVercelRuntime } from "../../config/app.config";
import {
  SHOWCASE_BASELINE_ERROR,
  SHOWCASE_BASELINE_FINGERPRINT_ENV,
  SHOWCASE_BASELINE_SHA256_ENV,
  ShowcaseBaselineError,
} from "./showcase-stock-baseline";

export const SHOWCASE_RESET_PROFILE = {
  /** Sealed stock baseline only. Never touches development fixtures. */
  HOSTED: "hosted-baseline",
  /** Development/test fixture restorers. Never selected for hosted or production runtimes. */
  LEGACY: "legacy-fixtures",
} as const;

export type ShowcaseResetProfile = (typeof SHOWCASE_RESET_PROFILE)[keyof typeof SHOWCASE_RESET_PROFILE];
export type ShowcaseResetEnvironment = Readonly<Record<string, string | undefined>>;

export interface HostedBaselineBinding {
  /** Direct database fingerprint, bound separately from the pooled `DATABASE_URL`. */
  fingerprint: string;
  sha256: string;
}

/**
 * Legacy fixtures are selected only when the runtime is provably a non-hosted development/test one:
 * SHOWCASE_MODE absent or exactly "false", a non-production NODE_ENV, and no Vercel runtime. Everything else,
 * including malformed values, resolves to the hosted profile (fail closed): a configuration error can never
 * make the reset fall back to writing fixtures.
 */
export function resolveShowcaseResetProfile(environment: ShowcaseResetEnvironment): ShowcaseResetProfile {
  const mode = environment["SHOWCASE_MODE"]?.trim();
  const nodeEnv = environment["NODE_ENV"]?.trim();
  const modeAllowsLegacy = mode === undefined || mode === "" || mode === "false";
  const nodeEnvAllowsLegacy = nodeEnv === undefined || nodeEnv === "" || nodeEnv === "development" || nodeEnv === "test";
  return modeAllowsLegacy && nodeEnvAllowsLegacy && !isVercelRuntime(environment as Record<string, string | undefined>)
    ? SHOWCASE_RESET_PROFILE.LEGACY
    : SHOWCASE_RESET_PROFILE.HOSTED;
}

/** Reads the hosted seal binding. Missing or malformed values fail closed. */
export function readHostedBaselineBinding(environment: ShowcaseResetEnvironment): HostedBaselineBinding {
  const fingerprint = environment[SHOWCASE_BASELINE_FINGERPRINT_ENV]?.trim();
  const sha256 = environment[SHOWCASE_BASELINE_SHA256_ENV]?.trim();
  if (!fingerprint || !/^[a-f0-9]{64}$/.test(fingerprint)) {
    throw new ShowcaseBaselineError(SHOWCASE_BASELINE_ERROR.UNAVAILABLE, `${SHOWCASE_BASELINE_FINGERPRINT_ENV} is missing or invalid`);
  }
  if (!sha256 || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new ShowcaseBaselineError(SHOWCASE_BASELINE_ERROR.UNAVAILABLE, `${SHOWCASE_BASELINE_SHA256_ENV} is missing or invalid`);
  }
  return { fingerprint, sha256 };
}
