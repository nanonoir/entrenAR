CREATE TABLE "ShowcaseStockBaseline" (
    "id" TEXT NOT NULL DEFAULT 'singleton',
    "version" INTEGER NOT NULL,
    "digest" TEXT NOT NULL,
    "targetFingerprint" TEXT NOT NULL,
    "releaseRef" TEXT NOT NULL,
    "importEvidenceRef" TEXT NOT NULL,
    "crmEvidenceRef" TEXT NOT NULL,
    "capturedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ShowcaseStockBaseline_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ShowcaseStockBaseline_singleton_check" CHECK ("id" = 'singleton'),
    CONSTRAINT "ShowcaseStockBaseline_version_check" CHECK ("version" >= 1),
    CONSTRAINT "ShowcaseStockBaseline_digest_check" CHECK ("digest" ~ '^[a-f0-9]{64}$')
);

CREATE TABLE "ShowcaseStockBaselineRow" (
    "baselineId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "variantId" TEXT NOT NULL,
    "stockMode" "StockMode" NOT NULL,
    "quantity" INTEGER NOT NULL,

    CONSTRAINT "ShowcaseStockBaselineRow_pkey" PRIMARY KEY ("baselineId", "variantId"),
    CONSTRAINT "ShowcaseStockBaselineRow_tracked_check" CHECK ("stockMode" = 'TRACKED' AND "quantity" >= 0)
);

ALTER TABLE "ShowcaseStockBaselineRow"
  ADD CONSTRAINT "ShowcaseStockBaselineRow_baselineId_fkey"
  FOREIGN KEY ("baselineId") REFERENCES "ShowcaseStockBaseline"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE FUNCTION "prevent_showcase_stock_baseline_mutation"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'ShowcaseStockBaseline is insert-only';
END;
$$;

CREATE TRIGGER "ShowcaseStockBaseline_insert_only"
  BEFORE UPDATE OR DELETE ON "ShowcaseStockBaseline"
  FOR EACH ROW
  EXECUTE FUNCTION "prevent_showcase_stock_baseline_mutation"();

CREATE TRIGGER "ShowcaseStockBaselineRow_insert_only"
  BEFORE UPDATE OR DELETE ON "ShowcaseStockBaselineRow"
  FOR EACH ROW
  EXECUTE FUNCTION "prevent_showcase_stock_baseline_mutation"();

CREATE TRIGGER "ShowcaseStockBaseline_no_truncate"
  BEFORE TRUNCATE ON "ShowcaseStockBaseline"
  FOR EACH STATEMENT
  EXECUTE FUNCTION "prevent_showcase_stock_baseline_mutation"();

CREATE TRIGGER "ShowcaseStockBaselineRow_no_truncate"
  BEFORE TRUNCATE ON "ShowcaseStockBaselineRow"
  FOR EACH STATEMENT
  EXECUTE FUNCTION "prevent_showcase_stock_baseline_mutation"();
