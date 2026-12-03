// Ordinary local and Docker builds use this value. The Vercel build replaces it
// before the NestJS builder traces the Function's source imports.
export const VERCEL_STAGING_BUILD = false;
