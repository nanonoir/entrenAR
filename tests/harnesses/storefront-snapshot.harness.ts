import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";

import AccountPage from "../../src/app/(shop)/mi-cuenta/page";
import { GET as getCartOffers } from "../../src/app/api/catalog/offers/route";
import { getCatalogRepository } from "../../src/lib/api/catalog/catalog.repository";
import { FetchCheckoutApiClient } from "../../src/lib/api/checkout/client";
import { resolveShopRoute } from "../../src/lib/data/shop-routes";
import { resolveProductListing } from "../../src/lib/product-listing";
import { ACCOUNT_UNAVAILABLE_MESSAGE } from "../../src/lib/storefront-mode";
import { useCartStore } from "../../src/stores/cart-store";

async function run(): Promise<void> {
  process.env.NEXT_PUBLIC_CATALOG_SOURCE = "snapshot";
  let networkCalls = 0;
  const failingFetch = async (): Promise<Response> => {
    networkCalls += 1;
    throw new Error("backend unreachable");
  };
  globalThis.fetch = failingFetch;

  const catalog = getCatalogRepository();
  const home = await catalog.getPublicListing({ limit: 12, sort: "best-selling" });
  assert.ok(home.status === "success");
  assert.equal(home.data.items.length, 12);
  assert.equal(home.data.total, 686);
  assert.ok(home.data.items.every((product) => product.stock > 0 && product.isBestSeller && product.images[0]?.url?.startsWith("https://")));

  const [first] = home.data.items;
  const detail = await resolveShopRoute(["productos", first.slug]);
  assert.ok(detail.type === "product");
  assert.equal(detail.relatedUnavailable, false);
  assert.ok(detail.related.length > 0 && detail.related.length <= 4);
  assert.ok(detail.related.every((product) => product.id !== first.id));
  assert.equal((await resolveShopRoute(["productos", "no-such-product"])).type, "not-found");

  const category = await resolveProductListing(["suplementos"], { orden: "menor-precio" });
  assert.ok(category && category.status === "success" && category.products.length === 20);
  const search = await resolveProductListing(["buscar"], { q: first.name });
  assert.ok(search && search.products.some((product) => product.slug === first.slug));
  const brands = await catalog.getPublicBrands();
  assert.ok(brands.status === "success");
  const brand = await resolveProductListing(["marcas", brands.data[0].slug]);
  assert.equal(brand?.totalCount, brands.data[0].count);

  assert.equal((await catalog.getAdminProducts()).status, "error");
  assert.ok(renderToStaticMarkup(await AccountPage()).includes(ACCOUNT_UNAVAILABLE_MESSAGE));
  assert.deepEqual(await (await getCartOffers()).json(), { products: [], unavailable: false });
  const variant = first.variants[0];
  useCartStore.getState().addItem({
    productId: first.id, variantId: variant.id, variantLabel: variant.label, slug: first.slug,
    name: first.name, brand: first.brand, price: variant.price, stock: variant.stock,
    imageTone: first.imageTone, quantity: 1,
  });
  assert.deepEqual(useCartStore.getState().items, []);
  await assert.rejects(new FetchCheckoutApiClient(failingFetch).post("/checkout/quotes", {}));
  assert.equal(networkCalls, 0);

  console.log("storefront snapshot harness: passed; browse without network and checkout blocked");
}

void run().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
