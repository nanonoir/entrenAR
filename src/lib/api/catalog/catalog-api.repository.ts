import { unstable_rethrow } from "next/navigation";
import { CatalogApiError, FetchCatalogApiClient, type CatalogApiClient } from "@/lib/api/catalog/client";
import type {
  CatalogInventoryHistoryEntry,
  CatalogReadResult,
  CatalogRepository,
  CatalogListingFacet,
  CatalogListingPage,
  CatalogListingQuery,
} from "@/lib/api/catalog/catalog.repository";
import { getCategories } from "@/lib/data/categories";
import { getAllProductDetails } from "@/lib/data/products";
import type { AdminProduct, AdminProductCategory } from "@/lib/data/admin/sales-flow/mock-products";
import type { CategoryNavItem } from "@/types/navigation";
import type { ProductDetail, ProductImageTone, ProductVariantOption } from "@/types/product";

const PUBLIC_INFINITE_STOCK = Number.MAX_SAFE_INTEGER;

const FALLBACK_IMAGE_TONE: ProductImageTone = "green";

type CatalogPage<T> = {
  facets?: CatalogListingPage["facets"];
  items: T[];
  limit: number;
  page: number;
  priceBounds?: CatalogListingPage["priceBounds"];
  total: number;
  totalPages: number;
};

type PublicCatalogCategoryDto = {
  id: string;
  name: string;
  parentId?: string;
  slug: string;
};

type PublicCatalogVariantDto = {
  compareAtPrice?: number | string;
  id: string;
  label: string;
  optionValues: Record<string, string>;
  primaryImageId?: string;
  price: number | string;
  stock: number | string;
  stockMode?: "infinite" | "limited";
};

type PublicCatalogProductDto = {
  brand?: string;
  categoryName?: string;
  categorySlug?: string;
  categorySlugs?: string[];
  categories?: Array<{ id: string; name: string; slug: string }>;
  compareAtPrice?: number | string;
  description?: string;
  id: string;
  images?: Array<{ alt?: string; id: string; position: number; storageKey: string; url: string }>;
  imageTone?: string;
  isBestSeller?: boolean;
  isFeatured?: boolean;
  name: string;
  price: number | string;
  shortDescription?: string;
  slug: string;
  stock: number | string;
  stockMode?: "infinite" | "limited";
  subcategorySlugs?: string[];
  tags?: string[];
  variants: PublicCatalogVariantDto[];
  variantProperties?: unknown[];
};

type AdminCatalogVariantDto = {
  attributes: Record<string, string>;
  compareAtPrice?: number | string;
  id: string;
  name: string;
  price: number | string;
  sku: string;
  stock: number | "infinite";
};

type AdminCatalogProductDto = {
  brand?: string;
  categoryId: string;
  categoryIds: string[];
  categoryName: string;
  categories?: Array<{ id: string; name: string; slug: string }>;
  createdAt: string;
  description?: string;
  heightCm?: number;
  highlightSections: string[];
  id: string;
  images?: Array<{ alt?: string; id: string; position: number; storageKey: string; url: string }>;
  price?: number | string;
  imageUrl?: string;
  lengthCm?: number;
  manualOrder: number;
  missingLogistics: boolean;
  name: string;
  promotionalPrice?: number | string;
  publicSlug: string;
  salePrice: number | string;
  salesCount: number;
  seoDescription?: string;
  seoTitle?: string;
  shippingRequired: boolean;
  sku: string;
  slug: string;
  stock: { quantity: number | string } | { type: "infinite" };
  tags: string[];
  updatedAt: string;
  variantCombinations: AdminCatalogVariantDto[];
  variantProperties: unknown[];
  visibility: "hidden" | "visible";
  weightGrams?: number;
  widthCm?: number;
};

type AdminCatalogCategoryDto = Omit<AdminProductCategory, "parentId"> & {
  children: AdminCatalogCategoryDto[];
  parentId?: string;
};

type InventoryHistoryPageDto = {
  items: CatalogInventoryHistoryEntry[];
};

export class CatalogApiRepository implements CatalogRepository {
  constructor(private readonly client: CatalogApiClient = new FetchCatalogApiClient()) {}

  async getAdminCategories(): Promise<CatalogReadResult<AdminProductCategory[]>> {
    return this.read(async () => {
      const categories = await this.client.get<AdminCatalogCategoryDto[]>("/admin/categories", { admin: true });
      return flattenAdminCategories(categories);
    });
  }

  async getAdminProductById(id: string): Promise<CatalogReadResult<AdminProduct | null>> {
    try {
      return { data: mapAdminProduct(await this.client.get<AdminCatalogProductDto>(`/admin/products/${encodeURIComponent(id)}`, { admin: true })), status: "success" };
    } catch (error) {
      return this.failureOrEmpty(error, null);
    }
  }

  async getAdminProducts(): Promise<CatalogReadResult<AdminProduct[]>> {
    return this.read(async () => {
      const products = await this.allPages<AdminCatalogProductDto>(
        (page) => `/admin/products?page=${page}&limit=100&sort=manual-order`,
        true,
      );
      return products.map(mapAdminProduct);
    });
  }

  async getInventoryHistory(productId: string): Promise<CatalogReadResult<CatalogInventoryHistoryEntry[]>> {
    return this.read(async () => {
      const page = await this.client.get<InventoryHistoryPageDto>(
        `/admin/inventory/history?productId=${encodeURIComponent(productId)}&page=1&limit=100`,
        { admin: true },
      );
      return page.items;
    });
  }

  async getPublicCategories(): Promise<CatalogReadResult<CategoryNavItem[]>> {
    return this.read(async () => {
      const categories = await this.client.get<PublicCatalogCategoryDto[]>("/categories");
      return categories.map(mapPublicCategory);
    });
  }

  async getPublicProductBySlug(slug: string): Promise<CatalogReadResult<ProductDetail | null>> {
    try {
      return { data: mapPublicProduct(await this.client.get<PublicCatalogProductDto>(`/products/${encodeURIComponent(slug)}`)), status: "success" };
    } catch (error) {
      return this.failureOrEmpty(error, null);
    }
  }

  async getPublicRelatedProducts(slug: string): Promise<CatalogReadResult<ProductDetail[]>> {
    try {
      const products = await this.client.get<PublicCatalogProductDto[]>(`/products/${encodeURIComponent(slug)}/related`);
      const data = products.map(mapPublicProduct);
      return { data, status: data.length > 0 ? "success" : "empty" };
    } catch (error) {
      // A failure (including 404) is reported, never shown as "no related products".
      unstable_rethrow(error);
      return {
        error: {
          code: error instanceof CatalogApiError ? error.code : "CATALOG_ADAPTER_ERROR",
          message: error instanceof Error ? error.message : "The related products could not be mapped.",
        },
        status: "error",
      };
    }
  }

  async getPublicProducts(): Promise<CatalogReadResult<ProductDetail[]>> {
    return this.read(async () => {
      const products = await this.allPages<PublicCatalogProductDto>((page) => `/products?page=${page}&limit=100&sort=featured`);
      return products.map(mapPublicProduct);
    });
  }

  async getPublicListing(query: CatalogListingQuery): Promise<CatalogReadResult<CatalogListingPage>> {
    try {
      const params = listingSearchParams(query);
      const page = await this.client.get<CatalogPage<PublicCatalogProductDto>>(`/products?${params.toString()}`);
      validatePage(page, query.page ?? 1);
      if (!page.facets || !page.priceBounds) throw new Error("Catalog response is missing complete-scope listing metadata.");
      return {
        data: {
          facets: page.facets,
          items: page.items.map(mapPublicProduct),
          limit: page.limit,
          page: page.page,
          priceBounds: page.priceBounds,
          total: page.total,
          totalPages: page.totalPages,
        },
        status: page.total === 0 ? "empty" : "success",
      };
    } catch (error) {
      unstable_rethrow(error);
      return {
        error: {
          code: error instanceof CatalogApiError ? error.code : "CATALOG_ADAPTER_ERROR",
          message: error instanceof Error ? error.message : "The catalog response could not be mapped.",
        },
        status: "error",
      };
    }
  }

  async getPublicBrands(): Promise<CatalogReadResult<CatalogListingFacet[]>> {
    try {
      const data = await this.client.get<CatalogListingFacet[]>("/brands");
      return { data, status: data.length > 0 ? "success" : "empty" };
    } catch (error) {
      unstable_rethrow(error);
      return {
        error: {
          code: error instanceof CatalogApiError ? error.code : "CATALOG_ADAPTER_ERROR",
          message: error instanceof Error ? error.message : "The brand directory could not be mapped.",
        },
        status: "error",
      };
    }
  }

  private async read<T>(read: () => Promise<T[]>): Promise<CatalogReadResult<T[]>> {
    try {
      const data = await read();
      return data.length > 0 ? { data, status: "success" } : { data, status: "empty" };
    } catch (error) {
      return this.failureOrEmpty(error, []);
    }
  }

  private async allPages<T>(path: (page: number) => string, admin = false): Promise<T[]> {
    const first = await this.fetchRequiredPage<T>(path(1), admin);
    validatePage(first, 1);
    if (first.totalPages > 1_000) throw new Error("Catalog response exceeds the supported page boundary.");
    const pages = await Promise.all(Array.from({ length: first.totalPages - 1 }, (_, index) =>
      this.fetchRequiredPage<T>(path(index + 2), admin)));
    pages.forEach((page, index) => validatePage(page, index + 2, first));
    const items = [...first.items, ...pages.flatMap(({ items: pageItems }) => pageItems)];
    if (items.length !== first.total) throw new Error("Catalog pagination ended before the declared total was reached.");
    const identifiers = items.map((item) => typeof item === "object" && item !== null && "id" in item ? item.id : undefined);
    if (identifiers.some((id) => id === undefined) || new Set(identifiers).size !== identifiers.length) {
      throw new Error("Catalog pagination contained missing or duplicate product IDs.");
    }
    return items;
  }

  private async fetchRequiredPage<T>(path: string, admin: boolean): Promise<CatalogPage<T>> {
    try {
      return await this.client.get<CatalogPage<T>>(path, { admin });
    } catch (error) {
      if (error instanceof CatalogApiError && error.status === 404) {
        throw new Error("A required catalog page was not found; completeness cannot be guaranteed.");
      }
      throw error;
    }
  }

  private failureOrEmpty<T>(error: unknown, empty: T): CatalogReadResult<T> {
    unstable_rethrow(error);
    if (error instanceof CatalogApiError && error.status === 404) {
      return { data: empty, status: "empty" };
    }

    return {
      error: {
        code: error instanceof CatalogApiError ? error.code : "CATALOG_ADAPTER_ERROR",
        message: error instanceof Error ? error.message : "The catalog response could not be mapped.",
      },
      status: "error",
    };
  }
}

function mapPublicProduct(product: PublicCatalogProductDto): ProductDetail {
  const fallback = getAllProductDetails().find((item) => item.id === product.id || item.slug === product.slug);
  const imageTone = toImageTone(product.imageTone) ?? fallback?.imageTone ?? FALLBACK_IMAGE_TONE;
  const price = finiteNumber(product.price, "price");
  const stock = toPublicStock(product.stock, product.stockMode);
  const categorySlug = product.categorySlug ?? fallback?.categorySlug ?? "uncategorized";
  const categoryName = product.categoryName ?? fallback?.categoryName ?? "Uncategorized";
  const persistedImages = product.images?.map((image) => ({
    alt: image.alt ?? product.name,
    id: image.id,
    label: `Imagen ${image.position}`,
    position: image.position,
    storageKey: image.storageKey,
    tone: imageTone,
    url: image.url,
  }));

  return {
    brand: product.brand ?? "",
    categoryName,
    categorySlug,
    ...(product.categorySlugs ? { categorySlugs: product.categorySlugs } : {}),
    ...(product.categories ? { categories: product.categories } : {}),
    ...(product.compareAtPrice === undefined && fallback?.compareAtPrice === undefined
      ? {}
      : { compareAtPrice: finiteNumber(product.compareAtPrice ?? fallback?.compareAtPrice ?? price, "compareAtPrice") }),
    description: firstNonEmpty(product.description, fallback?.description, product.shortDescription, fallback?.shortDescription, product.name),
    id: product.id,
    imageTone,
    images: persistedImages ?? fallback?.images ?? createCompatibilityImages(product.id, product.name, imageTone),
    isBestSeller: product.isBestSeller ?? fallback?.isBestSeller,
    isFeatured: product.isFeatured ?? fallback?.isFeatured,
    name: product.name,
    price,
    rating: fallback?.rating ?? 0,
    reviews: fallback?.reviews ?? 0,
    shortDescription: firstNonEmpty(product.shortDescription, fallback?.shortDescription, product.description, fallback?.description, product.name),
    slug: product.slug,
    stock,
    subcategorySlugs: product.subcategorySlugs && product.subcategorySlugs.length > 0 ? product.subcategorySlugs : fallback?.subcategorySlugs,
    tags: product.tags ?? fallback?.tags ?? [],
    variantOptions: mapVariantOptions(product.variantProperties, fallback?.variantOptions),
    variants: product.variants.map((variant) => ({
      ...(variant.compareAtPrice === undefined ? {} : { compareAtPrice: finiteNumber(variant.compareAtPrice, "variant.compareAtPrice") }),
      id: variant.id,
      label: variant.label,
      optionValues: variant.optionValues,
      ...(variant.primaryImageId ? { primaryImageId: variant.primaryImageId } : {}),
      price: finiteNumber(variant.price, "variant.price"),
      stock: toPublicStock(variant.stock, variant.stockMode),
    })),
  };
}

function mapPublicCategory(category: PublicCatalogCategoryDto): CategoryNavItem {
  const fallback = getCategories().find((item) => item.slug === category.slug);

  return {
    id: category.id,
    ...(category.parentId ? { parentId: category.parentId } : {}),
    description: fallback?.description ?? `Productos de ${category.name}.`,
    ...(fallback?.featured ? { featured: true } : {}),
    ...(fallback?.groups ? { groups: fallback.groups } : {}),
    label: category.name,
    slug: category.slug,
  };
}

function flattenAdminCategories(categories: readonly AdminCatalogCategoryDto[]): AdminProductCategory[] {
  return categories.flatMap((category) => {
    const { children, ...current } = category;
    return [current, ...flattenAdminCategories(children)];
  });
}

function mapAdminProduct(product: AdminCatalogProductDto): AdminProduct {
  return {
    ...(product.brand ? { brand: product.brand } : {}),
    categoryId: product.categoryId,
    categoryIds: product.categoryIds,
    categoryName: product.categoryName,
    createdAt: product.createdAt,
    ...(product.description ? { description: product.description } : {}),
    ...(product.heightCm === undefined ? {} : { heightCm: product.heightCm }),
    highlightSections: product.highlightSections,
    id: product.id,
    ...(product.imageUrl ? { imageUrl: product.imageUrl } : {}),
    ...(product.lengthCm === undefined ? {} : { lengthCm: product.lengthCm }),
    manualOrder: product.manualOrder,
    missingLogistics: product.missingLogistics,
    name: product.name,
    ...(product.promotionalPrice === undefined ? {} : { promotionalPrice: finiteNumber(product.promotionalPrice, "promotionalPrice") }),
    publicSlug: product.publicSlug,
    salePrice: finiteNumber(product.salePrice, "salePrice"),
    salesCount: product.salesCount,
    ...(product.seoDescription ? { seoDescription: product.seoDescription } : {}),
    ...(product.seoTitle ? { seoTitle: product.seoTitle } : {}),
    shippingRequired: product.shippingRequired,
    sku: product.sku,
    slug: product.slug,
    stock: "type" in product.stock ? { type: "infinite" } : { quantity: finiteNumber(product.stock.quantity, "stock.quantity"), type: "limited" },
    tags: product.tags,
    updatedAt: product.updatedAt,
    variantCombinations: product.variantCombinations.map((variant) => ({
      id: variant.id,
      name: variant.name,
      ...(variant.price === undefined ? {} : { price: finiteNumber(variant.price, "variant.price") }),
      sku: variant.sku,
      stock: variant.stock === "infinite" ? "infinite" : finiteNumber(variant.stock, "variant.stock"),
    })),
    variantProperties: mapAdminVariantProperties(product.variantProperties),
    visibility: product.visibility,
    ...(product.weightGrams === undefined ? {} : { weightGrams: product.weightGrams }),
    ...(product.widthCm === undefined ? {} : { widthCm: product.widthCm }),
  };
}

function mapAdminVariantProperties(value: unknown[]): Array<{ name: string; values: string[] }> {
  return value.flatMap((item) => {
    if (!item || typeof item !== "object" || !("name" in item) || typeof item.name !== "string" || !("values" in item) || !Array.isArray(item.values)) {
      return [];
    }

    return [{
      name: item.name,
      values: item.values.flatMap((value) => {
        if (typeof value === "string") return [value];
        if (value && typeof value === "object" && "label" in value && typeof value.label === "string") return [value.label];
        return [];
      }),
    }];
  });
}

function mapVariantOptions(value: unknown[] | undefined, fallback: ProductVariantOption[] | undefined): ProductVariantOption[] | undefined {
  if (!value) return fallback;

  const options = value.flatMap((item) => {
    if (!item || typeof item !== "object" || !("name" in item) || typeof item.name !== "string" || !("values" in item) || !Array.isArray(item.values)) {
      return [];
    }

    return [{
      id: "id" in item && typeof item.id === "string" ? item.id : slugify(item.name),
      label: item.name,
      values: item.values.flatMap((entry) => {
        if (typeof entry === "string") return [{ id: slugify(entry), label: entry }];
        if (!entry || typeof entry !== "object") return [];
        const label = "label" in entry && typeof entry.label === "string" ? entry.label : "id" in entry && typeof entry.id === "string" ? entry.id : undefined;
        if (!label) return [];
        return [{ id: "id" in entry && typeof entry.id === "string" ? entry.id : slugify(label), label }];
      }),
    }];
  });

  return options.length > 0 ? options : fallback;
}

function createCompatibilityImages(id: string, name: string, tone: ProductImageTone): ProductDetail["images"] {
  return [{ alt: name, id: `${id}-compatibility-image`, label: "Principal", tone }];
}

function finiteNumber(value: number | string, field: string): number {
  const normalized = Number(value);
  if (!Number.isFinite(normalized)) throw new Error(`Catalog ${field} must be a finite number.`);
  return normalized;
}

function firstNonEmpty(...values: Array<string | undefined>): string {
  return values.find((value) => value?.trim()) ?? "";
}

function toImageTone(value: string | undefined): ProductImageTone | undefined {
  return value === "green" || value === "black" || value === "red" || value === "amber" || value === "blue" ? value : undefined;
}

function toPublicStock(value: number | string, mode: "infinite" | "limited" | undefined): number {
  if (mode === "infinite" || value === "infinite") return PUBLIC_INFINITE_STOCK;
  return Math.max(0, finiteNumber(value, "stock"));
}

function slugify(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function listingSearchParams(query: CatalogListingQuery): URLSearchParams {
  const params = new URLSearchParams({ limit: String(query.limit ?? 20), page: String(query.page ?? 1) });
  for (const key of ["categorySlug", "brandSlug", "search", "sort"] as const) {
    const value = query[key];
    if (value) params.set(key, value);
  }
  for (const key of ["brandSlugs", "categorySlugs", "subcategorySlugs"] as const) {
    const values = query[key];
    if (values && values.length > 0) params.set(key, values.join(","));
  }
  if (query.minPrice !== undefined) params.set("minPrice", String(query.minPrice));
  if (query.maxPrice !== undefined) params.set("maxPrice", String(query.maxPrice));
  if (query.offersOnly) params.set("offersOnly", "true");
  return params;
}

function validatePage<T>(page: CatalogPage<T>, expectedPage: number, firstPage?: CatalogPage<T>): void {
  if (!Array.isArray(page.items) || page.page !== expectedPage || !Number.isInteger(page.total)
    || page.total < 0 || !Number.isInteger(page.limit) || page.limit < 1 || page.limit > 100
    || !Number.isInteger(page.totalPages) || page.totalPages < 0
    || page.totalPages !== Math.ceil(page.total / page.limit)
    || page.items.length > page.limit || (page.totalPages > 0 && expectedPage > page.totalPages)) {
    throw new Error("Catalog pagination metadata is invalid.");
  }
  if (firstPage && (page.total !== firstPage.total || page.totalPages !== firstPage.totalPages || page.limit !== firstPage.limit)) {
    throw new Error("Catalog pagination metadata changed between pages.");
  }
  const identifiers = page.items.map((item) => typeof item === "object" && item !== null && "id" in item ? item.id : undefined);
  if (identifiers.some((id) => id === undefined) || new Set(identifiers).size !== identifiers.length) {
    throw new Error("Catalog page contained missing or duplicate product IDs.");
  }
}
