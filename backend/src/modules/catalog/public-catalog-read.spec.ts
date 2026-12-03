import { Prisma } from "../../generated/prisma/client";
import type { PublicCatalogCategory } from "./catalog.mapper";
import { readPublicProductPage, type PublicCatalogSql } from "./public-catalog-read";
import { publicProductListQuerySchema } from "./catalog.schemas";

const categories: PublicCatalogCategory[] = [{ id: "cat-crea", name: "Creatina", slug: "creatina" }];

function client(rows: (query: Prisma.Sql) => unknown = () => []):
  { calls: Prisma.Sql[]; db: PublicCatalogSql } {
  const calls: Prisma.Sql[] = [];
  return {
    calls,
    db: {
      $queryRaw: async <T>(query: Prisma.Sql) => {
        calls.push(query);
        const text = query.strings.join(" ");
        if (text.includes("AS total")) return [{ total: 0 }] as T;
        if (text.includes("minPrice")) return [{ minPrice: null, maxPrice: null }] as T;
        return rows(query) as T;
      },
    },
  };
}

describe("public catalog bounded reads", () => {
  it("returns an empty page for an unknown route without querying products", async () => {
    const harness = client();

    await expect(readPublicProductPage(harness.db, categories, publicProductListQuerySchema.parse({ categorySlug: "missing" })))
      .resolves.toEqual({
        ids: [],
        metadata: { facets: { brands: [], categories: [], subcategories: [] }, priceBounds: { min: 0, max: 0 } },
        total: 0,
      });
    expect(harness.calls).toHaveLength(0);
  });

  it("binds search wildcards instead of interpolating them", async () => {
    const harness = client();

    await readPublicProductPage(harness.db, categories, publicProductListQuerySchema.parse({ search: "100%_" }));

    const statement = harness.calls.map((query) => query.strings.join("?")).join("\n");
    expect(statement).not.toContain("100%_");
    expect(statement).toContain("strpos(");
    expect(harness.calls.flatMap((query) => query.values)).toContain("100%_");
    expect(statement).not.toContain("ProductImage");
  });
});
