import { PrismaPg } from "@prisma/adapter-pg";
import { Prisma, PrismaClient } from "../../generated/prisma/client";
import { CatalogVisibility, StockMode } from "../../generated/prisma/enums";
import { identifyDatabaseTarget } from "../catalog-scraper/operations/database-target";
import { catalogProductInclude, toPublicCatalogProduct, toPublicCategories } from "./catalog.mapper";
import { CatalogQueryService } from "./catalog-query.service";
import { CatalogRepository } from "./catalog.repository";
import { publicProductListQuerySchema } from "./catalog.schemas";
import { buildPublicProductPage, publicBrandDirectory, publicListingScope } from "./public-listing";

const configuredUrl = process.env["PUBLIC_CATALOG_READ_TEST_DATABASE_URL"];
const databaseUrl = configuredUrl ? disposableDatabaseUrl(configuredUrl) : undefined;
const describeParity = databaseUrl ? describe : describe.skip;

describeParity("public catalog bounded reads match the in-memory oracle on disposable PostgreSQL", () => {
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }), log: [{ emit: "event", level: "query" }] });
  const statements: Prisma.QueryEvent[] = [];
  prisma.$on("query", (event) => statements.push(event));
  const repository = new CatalogRepository(prisma as never);
  const service = new CatalogQueryService(repository);

  beforeAll(async () => {
    await prisma.$executeRawUnsafe(`
      TRUNCATE TABLE
        "ProductCategory",
        "ProductVariant",
        "ProductImage",
        "Product",
        "Category"
      RESTART IDENTITY CASCADE
    `);
    await seed(prisma);
  });

  afterAll(async () => {
    await prisma.$executeRawUnsafe(`
      TRUNCATE TABLE
        "ProductCategory",
        "ProductVariant",
        "ProductImage",
        "Product",
        "Category"
      RESTART IDENTITY CASCADE
    `);
    await prisma.$disconnect();
  });

  it("keeps route metadata, filters, stable ordering, and page hydration", async () => {
    const products = await prisma.product.findMany({ include: catalogProductInclude, orderBy: { id: "asc" } });
    const categories = toPublicCategories(await prisma.category.findMany());
    const queries = [
      {},
      { page: 2, limit: 2 },
      { sort: "price-asc", limit: 2, page: 1 },
      { sort: "price-asc", limit: 2, page: 3 },
      { sort: "price-desc", limit: 3, page: 2 },
      { sort: "newest", limit: 4 },
      { sort: "best-selling", limit: 5 },
      { sort: "featured", limit: 2, page: 2 },
      { search: "100%" },
      { search: "A_B" },
      { search: "ñandú" },
      { search: "texto secreto" },
      { search: "solo-corta" },
      { search: "proteina" },
      { search: "12" },
      { search: "monohidrato" },
      { brandSlug: "ena" },
      { brandSlug: "entrenar" },
      { brandSlug: "catalog-item" },
      { brandSlug: "missing" },
      { brandSlugs: "star-nutrition,nandu-labs" },
      { categorySlug: "suplementos" },
      { categorySlug: "creatina" },
      { categorySlug: "creatina", subcategorySlugs: "creatina" },
      { categorySlug: "suplementos", subcategorySlugs: "creatina,polvo" },
      { subcategorySlugs: "polvo" },
      { subcategorySlugs: "creatina" },
      { categorySlugs: "suplementos" },
      { categorySlugs: "otros", minPrice: 10, maxPrice: 40 },
      { offersOnly: "true", sort: "price-asc" },
      { categorySlug: "missing" },
      { maxPrice: 12 },
      { search: "100%", brandSlug: "percent" },
    ].map((query) => publicProductListQuerySchema.parse(query));

    for (const query of queries) {
      const oracle = buildPublicProductPage(products, categories, query);
      const page = await service.publicProducts(query);
      const expectedItems = oracle.ids.map((id) => toPublicCatalogProduct(products.find((product) => product.id === id)!));
      expect({ query, ids: page.items.map(({ id }) => id), total: page.total, totalPages: page.totalPages, facets: page.facets, priceBounds: page.priceBounds, items: page.items })
        .toEqual({
          query,
          ids: oracle.ids,
          total: oracle.total,
          totalPages: Math.ceil(oracle.total / query.limit),
          facets: oracle.metadata.facets,
          priceBounds: oracle.metadata.priceBounds,
          items: expectedItems,
        });
    }

    await expect(service.publicBrands()).resolves.toEqual(publicBrandDirectory(publicListingScope(products, categories)));
  }, 30_000);

  it("returns bounded, available related products without hidden or current records", async () => {
    statements.length = 0;

    const related = await service.publicRelatedProducts("a-available-public");

    expect(related.map(({ id }) => id).sort()).toEqual(["d-offer", "h-ena-lower", "n-padded"]);
    const slugs = related.map(({ slug }) => slug);
    expect(slugs).not.toContain("a-available-public");
    for (const excluded of ["b-unavailable", "f-hidden-product", "g-hidden-category", "p-null-qty"]) {
      expect(slugs).not.toContain(`${excluded}-public`);
    }
    for (const item of related) expect(item.categorySlugs).toContain("creatina");
    expect(statements.filter(({ query }) => /COUNT\(|MIN\(/.test(query))).toHaveLength(0);
    await expect(service.publicRelatedProducts("f-hidden-product-public")).rejects.toMatchObject({ status: 404 });
    await expect(service.publicRelatedProducts("missing")).rejects.toMatchObject({ status: 404 });
  });

  it("hydrates only the requested page and does not select catalog media columns", async () => {
    statements.length = 0;

    const page = await service.publicProducts(publicProductListQuerySchema.parse({ limit: 2, page: 2 }));

    const aggregateQueries = statements.filter(({ query }) => query.includes('FROM "Product" p'));
    expect(aggregateQueries.length).toBeGreaterThan(0);
    for (const { query } of aggregateQueries) {
      expect(query).not.toContain("ProductImage");
      expect(query).not.toContain("highlightSections");
    }
    const hydration = statements.filter(({ query }) => query.includes('FROM "public"."Product"'));
    expect(hydration).toHaveLength(1);
    expect(hydration[0]?.query).toContain('WHERE "public"."Product"."id" IN (');
    expect(JSON.parse(hydration[0]!.params)).toEqual(expect.arrayContaining(page.items.map(({ id }) => id)));
    expect(page.items).toHaveLength(2);
    expect(page.total).toBeGreaterThan(2);
  });

  it.each([
    ["İ", ["t-dotted", "w-unicode-tags"]],
    ["i\u0307", ["t-dotted", "w-unicode-tags"]],
    ["ος\u0301", ["u-final-sigma", "w-unicode-tags"]],
    ["ΟΣ\u0301", ["u-final-sigma", "w-unicode-tags"]],
    ["οσ\u0301", ["v-middle-sigma"]],
    ["ΟΣ\u0301Α", ["v-middle-sigma"]],
    ["ΟΣ", ["u-final-sigma", "w-unicode-tags"]],
    ["tag-i", ["w-unicode-tags"]],
    ["tag-i-end", []],
    ["tag-i\u0307-end", ["w-unicode-tags"]],
    ["tag-İ-end", ["w-unicode-tags"]],
    ["tag-ΟΣ\u0301", ["w-unicode-tags"]],
    ["tag-οσ\u0301", []],
  ])("matches literal Unicode search %s like the in-memory oracle", async (search, ids) => {
    const products = await prisma.product.findMany({ include: catalogProductInclude });
    const categories = toPublicCategories(await prisma.category.findMany());
    const query = publicProductListQuerySchema.parse({ search });
    const oracle = buildPublicProductPage(products, categories, query);
    expect(oracle.ids).toEqual(ids);
    const page = await service.publicProducts(query);
    expect(page.items.map(({ id }) => id)).toEqual(ids);
    expect(page.total).toBe(ids.length);
  });

  it("matches itself even when Node and PostgreSQL use different Unicode versions", async () => {
    // Unicode 17 lowercases U+A7CE to U+A7CF; older PostgreSQL ICU can leave it unchanged.
    const page = await service.publicProducts(publicProductListQuerySchema.parse({ search: "\uA7CE" }));
    expect(page.items.map(({ id }) => id)).toEqual(["x-new-unicode"]);
    expect(page.total).toBe(1);
  });

  it("keeps categories, brand identities, facets, count, IDs and hydration on one read-only snapshot", async () => {
    const query = publicProductListQuerySchema.parse({ categorySlug: "creatina", brandSlug: "ena" });
    const before = await service.publicProducts(query);
    expect(before.total).toBe(4);

    const readCategories = repository.allCategories.bind(repository);
    let snapshotSettings: { isolation: string; readOnly: string } | undefined;
    const checkpoint = jest.spyOn(repository, "allCategories").mockImplementationOnce(async (transaction) => {
      const categories = await readCategories(transaction);
      [snapshotSettings] = await transaction.$queryRaw<Array<{ isolation: string; readOnly: string }>>`
        SELECT current_setting('transaction_isolation') AS isolation,
          current_setting('transaction_read_only') AS "readOnly"
      `;
      // Commit on a separate connection after the reader has established its snapshot,
      // but before it has selected raw brands, aggregates, IDs or hydration records.
      await prisma.$transaction([
        prisma.category.update({ where: { id: "cat-crea" }, data: { visibility: CatalogVisibility.HIDDEN, name: "Changed category" } }),
        prisma.product.update({ where: { id: "a-available" }, data: { brand: "Changed brand", name: "Changed product", price: "999" } }),
      ]);
      return categories;
    });

    try {
      await expect(service.publicProducts(query)).resolves.toEqual(before);
      expect(checkpoint).toHaveBeenCalledTimes(1);
      expect(snapshotSettings).toEqual({ isolation: "repeatable read", readOnly: "on" });
      await expect(service.publicProducts(query)).resolves.toMatchObject({ items: [], total: 0 });
    } finally {
      checkpoint.mockRestore();
      await prisma.$transaction([
        prisma.category.update({ where: { id: "cat-crea" }, data: { visibility: CatalogVisibility.VISIBLE, name: "Creatina" } }),
        prisma.product.update({ where: { id: "a-available" }, data: { brand: "ENA", name: "Creatina ENA", price: "30" } }),
      ]);
    }
  });
});

function disposableDatabaseUrl(value: string): string {
  const identity = identifyDatabaseTarget(value);
  const host = identity.hostAddress ?? identity.host;
  if (host.includes("neon") || host !== "127.0.0.1") {
    throw new Error("Public catalog parity refuses non-local database hosts.");
  }
  if (identity.database === "entrenar" || identity.database === "postgres" || !/(disposable|scratch)/i.test(identity.database) || identity.schema !== "public") {
    throw new Error("Public catalog parity requires a disposable scratch database.");
  }
  return value;
}

async function seed(prisma: PrismaClient): Promise<void> {
  await prisma.category.create({ data: { id: "cat-root", name: "Suplementos", slug: "suplementos", sortOrder: 1, visibility: CatalogVisibility.VISIBLE } });
  await prisma.category.create({ data: { id: "cat-hidden", name: "Oculto", slug: "oculto", sortOrder: 4, visibility: CatalogVisibility.HIDDEN } });
  await prisma.category.createMany({
    data: [
      { id: "cat-crea", name: "Creatina", parentId: "cat-root", slug: "creatina", sortOrder: 2, visibility: CatalogVisibility.VISIBLE },
      { id: "cat-other", name: "Otros", parentId: "cat-root", slug: "otros", sortOrder: 3, visibility: CatalogVisibility.VISIBLE },
      { id: "cat-secret", name: "Secreto", parentId: "cat-hidden", slug: "secreto", sortOrder: 5, visibility: CatalogVisibility.VISIBLE },
    ],
  });

  const sameTime = new Date("2024-01-02T00:00:00.000Z");
  const products: Array<Parameters<PrismaClient["product"]["create"]>[0]["data"]> = [
    product("a-available", {
      brand: "ENA",
      categories: ["cat-crea"],
      createdAt: new Date("2024-01-01T00:00:00.000Z"),
      description: "Descripcion A",
      image: true,
      isFeatured: true,
      manualOrder: 2,
      name: "Creatina ENA",
      price: "30.00",
      quantity: 5,
      salesCount: 1,
      shortDescription: "Corta A",
      subcategorySlugs: ["legacy-ignored"],
      tags: ["monohidrato", 12],
    }),
    product("b-unavailable", {
      brand: "ENA",
      categories: ["cat-crea"],
      createdAt: sameTime,
      isFeatured: true,
      manualOrder: 1,
      name: "Creatina sin stock",
      price: "30.00",
      quantity: 0,
    }),
    product("c-best", {
      brand: "Star Nutrition",
      categories: ["cat-other"],
      createdAt: new Date("2024-02-01T00:00:00.000Z"),
      isBestSeller: true,
      name: "Pre entreno",
      price: "40.00",
      salesCount: 9,
      stockMode: StockMode.INFINITE,
    }),
    product("d-offer", {
      brand: "Ñandú Labs",
      categories: ["cat-crea"],
      compareAtPrice: "40.00",
      createdAt: new Date("2024-03-01T00:00:00.000Z"),
      description: "texto secreto",
      name: "Oferta",
      price: "25.50",
      quantity: 1,
      shortDescription: "oferta corta",
    }),
    product("e-legacy", {
      brand: null,
      categories: ["cat-root"],
      createdAt: new Date("2024-01-03T00:00:00.000Z"),
      name: "Base",
      price: "10.00",
      stockMode: StockMode.OUT_OF_STOCK,
      subcategorySlugs: ["polvo", "creatina"],
    }),
    product("f-hidden-product", {
      brand: "ENA",
      categories: ["cat-crea"],
      name: "Oculto ENA",
      price: "30.00",
      quantity: 5,
      visibility: CatalogVisibility.HIDDEN,
    }),
    product("g-hidden-category", {
      categories: ["cat-secret"],
      name: "Secreto visible",
      price: "30.00",
      quantity: 5,
    }),
    product("h-ena-lower", {
      brand: "ena",
      categories: ["cat-crea", "cat-hidden"],
      createdAt: new Date("2024-04-01T00:00:00.000Z"),
      name: "Creatina ena",
      price: "30.00",
      quantity: 1,
    }),
    product("i-percent", {
      brand: "Percent",
      categories: ["cat-other"],
      name: "100% Whey",
      price: "15.00",
      quantity: 1,
    }),
    product("j-thousand", {
      brand: "Percent",
      categories: ["cat-other"],
      name: "1000 Whey",
      price: "16.00",
      quantity: 1,
    }),
    product("k-underscore", {
      brand: "Under",
      categories: ["cat-other"],
      name: "A_B",
      price: "18.00",
      quantity: 1,
      shortDescription: "solo-corta",
    }),
    product("l-axb", {
      brand: "Wild",
      categories: ["cat-other"],
      name: "AXB",
      price: "19.00",
      quantity: 1,
    }),
    product("m-blank", {
      brand: "   ",
      categories: ["cat-other"],
      name: "Blanco",
      price: "12.00",
      quantity: 1,
    }),
    product("n-padded", {
      brand: "  ENA  ",
      categories: ["cat-crea"],
      name: "ENA con espacios",
      price: "22.00",
      quantity: 2,
    }),
    product("o-tag", {
      brand: "TagBrand",
      categories: ["cat-other"],
      name: "Etiqueta",
      price: "21.00",
      quantity: 1,
      tags: ["proteina"],
    }),
    product("p-null-qty", {
      brand: "Zero",
      categories: ["cat-crea"],
      name: "Sin cantidad",
      price: "11.00",
      quantity: 0,
    }),
    product("q-same-time", {
      brand: "Clock",
      categories: ["cat-other"],
      createdAt: sameTime,
      name: "Mismo instante",
      price: "33.00",
      quantity: 1,
    }),
    product("r-depleted", {
      brand: "Mix",
      categories: ["cat-other"],
      name: "Agotado mixto",
      price: "17.00",
      variants: [
        { id: "var-r-out", name: "out", quantity: null, sku: "SKU-r-out", stockMode: StockMode.OUT_OF_STOCK },
        { id: "var-r-zero", name: "zero", quantity: 0, sku: "SKU-r-zero", stockMode: StockMode.TRACKED },
      ],
    }),
    product("s-partial", {
      brand: "Mix",
      categories: ["cat-other"],
      name: "Parcial mixto",
      price: "17.50",
      variants: [
        { id: "var-s-out", name: "out", quantity: null, sku: "SKU-s-out", stockMode: StockMode.OUT_OF_STOCK },
        { id: "var-s-live", name: "live", quantity: 2, sku: "SKU-s-live", stockMode: StockMode.TRACKED },
      ],
    }),
    product("t-dotted", { categories: ["cat-other"], name: "İ", price: "25.00" }),
    product("u-final-sigma", { categories: ["cat-other"], name: "ΟΣ\u0301", price: "25.00" }),
    product("v-middle-sigma", { categories: ["cat-other"], name: "ΟΣ\u0301Α", price: "25.00" }),
    product("w-unicode-tags", { categories: ["cat-other"], name: "Unicode tags", price: "25.00", tags: ["tag-İ-end", "tag-ΟΣ\u0301"] }),
    product("x-new-unicode", { categories: ["cat-other"], name: "\uA7CE", price: "25.00" }),
  ];

  for (const data of products) await prisma.product.create({ data });
}

function product(id: string, input: {
  brand?: string | null;
  categories: string[];
  compareAtPrice?: string;
  createdAt?: Date;
  description?: string;
  image?: boolean;
  isBestSeller?: boolean;
  isFeatured?: boolean;
  manualOrder?: number;
  name: string;
  price: string;
  quantity?: number | null;
  salesCount?: number;
  shortDescription?: string;
  stockMode?: StockMode;
  subcategorySlugs?: string[];
  tags?: Prisma.InputJsonValue;
  variants?: Array<{ id: string; name: string; quantity: number | null; sku: string; stockMode: StockMode }>;
  visibility?: CatalogVisibility;
}): Parameters<PrismaClient["product"]["create"]>[0]["data"] {
  const stockMode = input.stockMode ?? StockMode.TRACKED;
  const quantity = stockMode === StockMode.TRACKED ? (input.quantity === undefined ? 1 : input.quantity) : null;
  return {
    brand: input.brand === undefined ? "Fixture" : input.brand,
    categories: { create: input.categories.map((categoryId) => ({ categoryId })) },
    compareAtPrice: input.compareAtPrice,
    createdAt: input.createdAt,
    description: input.description,
    id,
    images: input.image ? { create: [{ altText: "Frasco", position: 0, storageKey: `products/${id}.webp` }] } : undefined,
    isBestSeller: input.isBestSeller ?? false,
    isFeatured: input.isFeatured ?? false,
    manualOrder: input.manualOrder ?? 0,
    name: input.name,
    price: input.price,
    publicSlug: `${id}-public`,
    salesCount: input.salesCount ?? 0,
    shortDescription: input.shortDescription,
    slug: `${id}-admin`,
    subcategorySlugs: input.subcategorySlugs ?? [],
    tags: input.tags ?? [],
    variants: {
      create: input.variants ?? [{
        id: `var-${id}`,
        name: "Unidad",
        quantity,
        sku: `SKU-${id}`,
        stockMode,
      }],
    },
    visibility: input.visibility ?? CatalogVisibility.VISIBLE,
  };
}
