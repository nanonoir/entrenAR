import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import HomePage from "../../src/app/(shop)/page";

async function main() {
  const originalFetch = globalThis.fetch;
  const originalSource = process.env.NEXT_PUBLIC_DATA_SOURCE;
  const requests: URL[] = [];
  process.env.NEXT_PUBLIC_DATA_SOURCE = "api";
  globalThis.fetch = async (input) => {
    requests.push(new URL(typeof input === "string" ? input : input instanceof Request ? input.url : input));
    return Response.json({ code: "CATALOG_API_UNAVAILABLE" }, { status: 503 });
  };
  try {
    const html = renderToStaticMarkup(await HomePage());
    assert.equal(requests.length, 1);
    assert.match(requests[0]!.pathname, /\/products$/);
    assert.equal(requests[0]!.searchParams.get("limit"), "12");
    assert.equal(requests[0]!.searchParams.get("sort"), "best-selling");
    assert.match(html, /EXPLORA NUESTRAS CATEGOR/);
    assert.match(html, /No pudimos cargar los productos destacados/);
    assert.match(html, /href="\/catalogo-respaldo"/);
    assert.doesNotMatch(html, /data-quick-buy-product-id|Los mas vendidos/);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalSource === undefined) delete process.env.NEXT_PUBLIC_DATA_SOURCE;
    else process.env.NEXT_PUBLIC_DATA_SOURCE = originalSource;
  }
  console.log("home catalog outage harness: one bounded request and usable home without quick buy");
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
