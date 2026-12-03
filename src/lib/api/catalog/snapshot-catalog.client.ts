/**
 * Answers the public catalog endpoints from the committed snapshot, so
 * `CatalogApiRepository` maps it exactly like a live API response. Filtering,
 * sorting and facets mirror `backend/src/modules/catalog/public-listing.ts`.
 * The JSON is loaded on demand to keep it out of the initial client bundle.
 */
import { CatalogApiError, type CatalogApiClient } from "@/lib/api/catalog/client";

type Category = { id: string; name: string; parentId?: string; slug: string };
type Product = {
  id: string;
  brand: string;
  isBestSeller: boolean;
  categories: Array<{ id: string; name: string; slug: string }>;
  compareAtPrice?: number;
  description: string;
  name: string;
  price: number;
  shortDescription: string;
  slug: string;
  stock: number;
  tags: string[];
  variants: Array<{ stock: number }>;
};
type Snapshot = { categories: Category[]; products: Product[] };
type Facet = { count: number; label: string; slug: string };

export class SnapshotCatalogApiClient implements CatalogApiClient {
  async get<T>(path: string, options: { admin?: boolean } = {}): Promise<T> {
    if (options.admin) {
      throw new CatalogApiError({ code: "CATALOG_READ_ONLY", message: "El panel no estA� disponible temporalmente.", status: 503 });
    }
    const snapshot = (await import("./storefront-snapshot.json")).default as unknown as Snapshot;
    const url = new URL(path, "http://snapshot.invalid");
    if (url.pathname === "/categories") return structuredClone(snapshot.categories) as T;
    if (url.pathname === "/brands") return brandFacets(snapshot.products) as T;
    if (url.pathname === "/products") return structuredClone(listing(snapshot, url.searchParams)) as T;
    const route = /^\/products\/([^/]+)(\/related)?$/.exec(url.pathname);
    const slug = route ? decodeURIComponent(route[1]) : null;
    const product = slug === null ? undefined : snapshot.products.find((entry) => entry.slug === slug);
    if (!product) throw new CatalogApiError({ code: "NOT_FOUND", message: "The requested public product was not found.", status: 404 });
    return structuredClone(route?.[2] ? relatedProducts(snapshot.products, product) : product) as T;
  }
}

function relatedProducts(products: readonly Product[], current: Product): Product[] {
  const categoryIds = new Set(current.categories.map(({ id }) => id));
  const brandKey = (product: Product) => product.brand.trim().normalize("NFKC").toLowerCase();
  const brand = brandKey(current);
  return products.flatMap((product) => {
    if (product.id === current.id || !product.variants.some((variant) => variant.stock > 0)) return [];
    if (product.categories.some(({ id }) => categoryIds.has(id))) return [{ product, rank: 0 }];
    return brand && brandKey(product) === brand ? [{ product, rank: 1 }] : [];
  }).sort((left, right) => left.rank - right.rank || (left.product.id < right.product.id ? -1 : left.product.id > right.product.id ? 1 : 0))
    .slice(0, 4).map(({ product }) => product);
}

function listing({ categories, products }: Snapshot, params: URLSearchParams) {
  const page = Number(params.get("page") ?? 1);
  const limit = Number(params.get("limit") ?? 20);
  const categorySlug = params.get("categorySlug");
  const brandSlug = params.get("brandSlug");
  const list = (key: string) => params.get(key)?.split(",").filter(Boolean) ?? [];
  const brandSlugs = [...(brandSlug ? [brandSlug] : []), ...list("brandSlugs")];
  const categorySlugs = list("categorySlugs");
  const subcategorySlugs = list("subcategorySlugs");
  const minPrice = params.get("minPrice");
  const maxPrice = params.get("maxPrice");
  const search = params.get("search")?.toLocaleLowerCase();

  const inTree = (product: Product, rootSlug: string) => product.categories.some(({ slug }) => {
    let current = categories.find((category) => category.slug === slug);
    while (current) {
      if (current.slug === rootSlug) return true;
      const parentId: string | undefined = current.parentId;
      current = categories.find((category) => category.id === parentId);
    }
    return false;
  });

  const scope = products.filter((product) => (!categorySlug || inTree(product, categorySlug))
    && (!brandSlug || slugify(product.brand) === brandSlug));
  const filtered = scope.filter((product) => {
    if (brandSlugs.length && !brandSlugs.includes(slugify(product.brand))) return false;
    if (categorySlugs.length && !product.categories.some(({ slug }) => categorySlugs.includes(slug))) return false;
    if (subcategorySlugs.length && !subcategorySlugs.some((slug) => inTree(product, slug))) return false;
    if (minPrice !== null && product.price < Number(minPrice)) return false;
    if (maxPrice !== null && product.price > Number(maxPrice)) return false;
    if (params.get("offersOnly") === "true" && !((product.compareAtPrice ?? 0) > product.price)) return false;
    return !search || [product.name, product.brand, product.description, product.shortDescription, ...product.tags]
      .some((value) => value.toLocaleLowerCase().includes(search));
  });

  // Available products first; snapshot order (slug) is the stable tie-break.
  const sort = params.get("sort");
  filtered.sort((left, right) => Number(right.stock > 0) - Number(left.stock > 0)
    || (sort === "best-selling" ? Number(right.isBestSeller) - Number(left.isBestSeller) : 0)
    || (sort === "price-asc" ? left.price - right.price : sort === "price-desc" ? right.price - left.price : 0));

  const categoryFacets = new Map<string, Facet>();
  const subcategoryFacets = new Map<string, Facet>();
  const parent = categories.find((category) => category.slug === categorySlug);
  for (const product of scope) {
    const subcategories = new Set<Category>();
    for (const { name, slug } of product.categories) {
      increment(categoryFacets, slug, name);
      let current = categories.find((category) => category.slug === slug);
      while (current?.parentId) {
        subcategories.add(current);
        const parentId: string = current.parentId;
        current = categories.find((category) => category.id === parentId);
      }
    }
    for (const child of subcategories) {
      if (!parent || child.parentId === parent.id) increment(subcategoryFacets, child.slug, child.name);
    }
  }
  const prices = scope.map((product) => product.price);
  return {
    facets: { brands: brandFacets(scope), categories: sorted(categoryFacets), subcategories: sorted(subcategoryFacets) },
    items: filtered.slice((page - 1) * limit, page * limit),
    limit,
    page,
    priceBounds: prices.length ? { min: Math.min(...prices), max: Math.max(...prices) } : { min: 0, max: 0 },
    total: filtered.length,
    totalPages: Math.ceil(filtered.length / limit),
  };
}

function brandFacets(products: readonly Product[]): Facet[] {
  const brands = new Map<string, Facet>();
  for (const product of products) increment(brands, slugify(product.brand), product.brand.trim() || "EntrenAR");
  return sorted(brands);
}

function increment(facets: Map<string, Facet>, slug: string, label: string): void {
  const facet = facets.get(slug);
  if (facet) facet.count += 1;
  else facets.set(slug, { count: 1, label, slug });
}

function sorted(facets: Map<string, Facet>): Facet[] {
  return [...facets.values()].sort((left, right) => left.label.localeCompare(right.label) || left.slug.localeCompare(right.slug));
}

function slugify(value: string): string {
  return value.normalize("NFD").replace(/[̀-ͯ]/g, "").toLocaleLowerCase().trim()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
