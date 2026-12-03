import { readFileSync, writeFileSync } from "node:fs";

import { exportCatalogBundle, planCatalogImport, reconcileCounts, validateCatalogBundle } from "./catalog-migration";

// File-only CLI. It never reads database URLs or opens connections.
// export <snapshot.json> <bundle.json> [--media-authorization <auth.json>]
// auth.json: {"scope":"public-catalog-media"}; keep approval evidence outside the bundle.
// validate <bundle.json>
// plan <bundle.json>
// reconcile <bundle.json> <target-counts.json>
function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function req(value: string | undefined): string {
  if (!value) throw new Error("Missing argument.");
  return value;
}

function main(argv: string[]): number {
  const [command, ...args] = argv;
  try {
    if (command === "export") {
      const [snapshot, out] = args;
      const flag = args.indexOf("--media-authorization");
      const auth = flag >= 0 ? readJson(req(args[flag + 1])) : undefined;
      if (!snapshot || !out) throw new Error("Usage: export <snapshot.json> <bundle.json> [--media-authorization <file>]");
      const bundle = exportCatalogBundle(readJson(snapshot), auth);
      writeFileSync(out, `${JSON.stringify(bundle, null, 2)}\n`, { flag: "wx" });
      console.log(JSON.stringify(bundle.counts));
      return 0;
    }
    if (command === "validate") {
      const problems = validateCatalogBundle(readJson(req(args[0])));
      problems.forEach((p) => console.error(p));
      return problems.length ? 1 : 0;
    }
    if (command === "plan") {
      console.log(JSON.stringify(planCatalogImport(readJson(req(args[0]))), null, 2));
      return 0;
    }
    if (command === "reconcile") {
      const diffs = reconcileCounts(readJson(req(args[0])), readJson(req(args[1])));
      diffs.forEach((d) => console.error(d));
      return diffs.length ? 1 : 0;
    }
    console.error("Commands: export | validate | plan | reconcile");
    return 2;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Catalog migration failed.");
    return 1;
  }
}

process.exitCode = main(process.argv.slice(2));
