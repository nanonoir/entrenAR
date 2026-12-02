import { runCatalogStage, runCatalogStageCommand, CatalogStageUsageError, type CatalogStageDeps } from "./catalog-stage.main";

const counts = { categories: 2, products: 1, variants: 1, images: 0, productCategories: 1, stockUnits: 0 };
const identityEnv = {
  CATALOG_STAGE_PROTECTED_HOST: "db-stage.example.test",
  CATALOG_STAGE_PROTECTED_PORT: "5432",
  CATALOG_STAGE_PROTECTED_DATABASE: "entrenar_stage",
  CATALOG_STAGE_PROTECTED_ROLE: "stage_loader",
  CATALOG_STAGE_PROTECTED_MARKER: "stage-marker-1",
};
const env = { ...identityEnv, STAGE_URL: "postgres://u:p@h/d", DATABASE_URL: "postgres://other" };
const args = { bundle: "b.json", connectionEnv: "STAGE_URL", caFile: "ca.pem" };

function deps(): jest.Mocked<CatalogStageDeps> {
  return {
    readFile: jest.fn((path: string) => (path === "b.json" ? '{"a":1}' : "CA PEM")),
    load: jest.fn().mockResolvedValue({ counts }),
  };
}

describe("runCatalogStage", () => {
  it("passes explicit sources to the loader and returns only counts", async () => {
    const d = deps();
    await expect(runCatalogStage(args, env, d)).resolves.toEqual(counts);
    expect(d.load).toHaveBeenCalledWith(
      { host: "db-stage.example.test", port: 5432, database: "entrenar_stage", role: "stage_loader", marker: "stage-marker-1" },
      "postgres://u:p@h/d", "CA PEM", { a: 1 },
    );
  });

  it.each([
    [{ ...args, bundle: undefined }],
    [{ ...args, connectionEnv: undefined }],
    [{ ...args, caFile: undefined }],
    [{ ...args, caFile: "--bundle" }],
  ])("requires every flag without fallback", async (bad) => {
    const d = deps();
    await expect(runCatalogStage(bad, env, d)).rejects.toBeInstanceOf(CatalogStageUsageError);
    expect(d.load).not.toHaveBeenCalled();
  });

  it("does not take the URL from an identity variable or implicit DATABASE_URL", async () => {
    const d = deps();
    await expect(runCatalogStage({ ...args, connectionEnv: "CATALOG_STAGE_PROTECTED_HOST" }, env, d)).rejects.toBeInstanceOf(CatalogStageUsageError);
    await expect(runCatalogStage(args, { ...env, STAGE_URL: undefined }, d)).rejects.toThrow("not set");
    expect(d.load).not.toHaveBeenCalled();
  });

  it("requires the full independent identity", async () => {
    const d = deps();
    await expect(runCatalogStage(args, { ...env, CATALOG_STAGE_PROTECTED_MARKER: undefined }, d)).rejects.toThrow("incomplete");
    expect(d.load).not.toHaveBeenCalled();
  });

  it("propagates loader failure without counts", async () => {
    const d = deps();
    d.load.mockRejectedValue(new Error("boom"));
    await expect(runCatalogStage(args, env, d)).rejects.toThrow("boom");
  });
});

describe("catalog stage CLI", () => {
  const argv = ["load", "--bundle", args.bundle, "--connection-env", args.connectionEnv, "--ca-file", args.caFile];
  const reconciliationError = "Catalog staging load failed. Commit status may be unknown; reconcile the destination read-only before retrying.\n";

  function captureStreams() {
    return {
      stdout: jest.spyOn(process.stdout, "write").mockReturnValue(true),
      stderr: jest.spyOn(process.stderr, "write").mockReturnValue(true),
    };
  }

  afterEach(() => jest.restoreAllMocks());

  it("prints one counts-only JSON line and returns 0 only after the loader resolves", async () => {
    const { stdout, stderr } = captureStreams();
    const d = deps();
    let finish!: (result: Awaited<ReturnType<CatalogStageDeps["load"]>>) => void;
    d.load.mockReturnValue(new Promise((resolve) => { finish = resolve; }));

    const result = runCatalogStageCommand(argv, env, d);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
    finish({ counts });

    await expect(result).resolves.toBe(0);
    expect(stdout.mock.calls).toEqual([[`${JSON.stringify(counts)}\n`]]);
    expect(stderr).not.toHaveBeenCalled();
  });

  it("prints only the usage hint to stderr and returns 1 for missing flags", async () => {
    const { stdout, stderr } = captureStreams();
    const d = deps();
    await expect(runCatalogStageCommand(argv.slice(0, -2), env, d)).resolves.toBe(1);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr.mock.calls).toEqual([[
      "Missing --ca-file. Usage: load --bundle <bundle.json> --connection-env <ENV_VAR_NAME> --ca-file <ca.pem>\n",
    ]]);
    expect(d.load).not.toHaveBeenCalled();
  });

  it("redacts a failed COMMIT acknowledgment, prints no counts, and never retries", async () => {
    const { stdout, stderr } = captureStreams();
    const d = deps();
    d.load.mockRejectedValue(new Error(`Lost COMMIT acknowledgment: ${env.STAGE_URL} ${identityEnv.CATALOG_STAGE_PROTECTED_HOST} CA PEM {"a":1}`));

    await expect(runCatalogStageCommand(argv, env, d)).resolves.toBe(1);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr.mock.calls).toEqual([[reconciliationError]]);
    expect(d.load).toHaveBeenCalledTimes(1);
  });

  it("redacts bundle parse errors without invoking the loader", async () => {
    const { stdout, stderr } = captureStreams();
    const d = deps();
    d.readFile.mockImplementation((path) => path === args.bundle ? "private-bundle-content" : "CA PEM");

    await expect(runCatalogStageCommand(argv, env, d)).resolves.toBe(1);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr.mock.calls).toEqual([[reconciliationError]]);
    expect(d.load).not.toHaveBeenCalled();
  });
});
