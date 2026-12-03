const { writeFileSync } = require("node:fs");
const { join } = require("node:path");

// Statically imported by app.config.ts, so the marker travels with the Function.
writeFileSync(
  join(__dirname, "../src/config/vercel-build-profile.ts"),
  "export const VERCEL_STAGING_BUILD = true;\n",
);
