import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { pathToFileURL } from "node:url";

const snapshotPath = resolve("src/lib/catalog-fallback/public-catalog.snapshot.json");
const snapshotText = readFileSync(snapshotPath);
const expectedSha256 = "1c3272b9e912ea5a6ebe175c995a50abcf4cff492ae5d2cee76c3bfd3ea3f4c0";

type TestResolveResult = { url: string; shortCircuit?: boolean };
type RegisterTestHooks = (hooks: {
  resolve: (specifier: string, context: unknown, next: (specifier: string, context: unknown) => TestResolveResult) => TestResolveResult;
}) => { deregister: () => void };

async function main() {
  // The harness runs in Node, outside Next's server compiler.
  const { registerHooks } = nodeModule as typeof nodeModule & { registerHooks?: RegisterTestHooks };
  assert.equal(typeof registerHooks, "function", "Fallback harness needs Node 22.15 or newer");
  assert.ok(registerHooks);
  const emptyMarker = pathToFileURL(nodeModule.createRequire(snapshotPath).resolve("next/dist/compiled/server-only/empty.js")).href;
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "server-only") return { url: emptyMarker, shortCircuit: true };
      return next(specifier, context);
    },
  });
  const [{ default: FallbackCatalogPage }, { default: FallbackProductPage }, catalog] = await Promise.all([
    import("../../src/app/(shop)/catalogo-respaldo/page"),
    import("../../src/app/(shop)/catalogo-respaldo/[slug]/page"),
    import("../../src/lib/catalog-fallback/public-catalog"),
  ]).finally(() => hook.deregister());
  const { PUBLIC_CATALOG_FALLBACK_PAGE_SIZE, getFallbackProduct, listFallbackProducts } = catalog;
  assert.equal(createHash("sha256").update(snapshotText).digest("hex"), expectedSha256);
  assert.doesNotMatch(snapshotText.toString("utf8"), /sku|quantity|descriptionHtml|weightGrams|stockMode|variants|inventory|@|password|secret|token|customer|email|https?:/i);

  const listing = listFallbackProducts();
  assert.equal(listing.available, true);
  assert.equal(listing.total, 686);
  assert.equal(listing.items.length, PUBLIC_CATALOG_FALLBACK_PAGE_SIZE);
  assert.equal(listing.pageCount, 29);

  const overflow = listFallbackProducts({ page: "9999" });
  assert.equal(overflow.page, listing.pageCount);
  assert.ok(overflow.items.length <= PUBLIC_CATALOG_FALLBACK_PAGE_SIZE);

  const sample = listing.items[0];
  assert.ok(sample);
  const searched = listFallbackProducts({ query: `  ${sample.name}  ` });
  assert.ok(searched.total >= 1);
  assert.ok(searched.items.length <= PUBLIC_CATALOG_FALLBACK_PAGE_SIZE);
  assert.ok(searched.items.some((product) => product.slug === sample.slug));

  const categorized = listFallbackProducts({ category: sample.categorySlugs[0] });
  assert.ok(categorized.total >= 1);
  assert.ok(categorized.items.every((product) => product.categorySlugs.includes(sample.categorySlugs[0]!)));
  assert.equal(listFallbackProducts({ category: "no-existe" }).categoryInvalid, true);

  const originalBase = process.env.ASSETS_BASE_URL;
  delete process.env.ASSETS_BASE_URL;
  assert.equal(getFallbackProduct(sample.slug)?.imageUrl, null);
  process.env.ASSETS_BASE_URL = "https://assets.example/catalog";
  assert.equal(getFallbackProduct(sample.slug)?.imageUrl, `https://assets.example/catalog/products/${sample.slug}/1.webp`);
  process.env.ASSETS_BASE_URL = "https://user:secret@assets.example";
  assert.equal(getFallbackProduct(sample.slug)?.imageUrl, null);
  process.env.ASSETS_BASE_URL = "http://assets.example";
  assert.equal(getFallbackProduct(sample.slug)?.imageUrl, null);
  if (originalBase === undefined) delete process.env.ASSETS_BASE_URL;
  else process.env.ASSETS_BASE_URL = originalBase;

  const listHtml = renderToStaticMarkup(await FallbackCatalogPage({ searchParams: Promise.resolve({}) }));
  assert.equal(listHtml.match(/<article/g)?.length, PUBLIC_CATALOG_FALLBACK_PAGE_SIZE);
  assert.match(listHtml, /Catálogo de respaldo, solo lectura/);
  assert.doesNotMatch(listHtml, /data-quick-buy|href="\/productos\/|href="\/checkout|href="\/carrito|>Comprar</);

  const detailHtml = renderToStaticMarkup(
    await FallbackProductPage({ params: Promise.resolve({ slug: sample.slug }) }),
  );
  assert.match(detailHtml, /solo lectura/);
  assert.match(detailHtml, /no agrega el producto al carrito/);
  assert.doesNotMatch(detailHtml, /data-quick-buy|href="\/productos\/|href="\/checkout|>Comprar</);

  console.log("catalog fallback harness: read-only projection, bounded page, no purchase controls");
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
