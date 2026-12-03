import { Injectable, NotFoundException } from "@nestjs/common";

import { ERROR_CODE } from "../../common/errors/api-error.response";
import { CatalogVisibility } from "../../generated/prisma/enums";
import {
  toAdminCatalogProduct,
  toAdminCategoryTree,
  toPublicCatalogProduct,
  toPublicCategories,
  type AdminCatalogCategory,
  type AdminCatalogProduct,
  type PublicCatalogCategory,
  type PublicCatalogProduct,
} from "./catalog.mapper";
import { CATALOG_ADMIN_PRODUCT_SORT } from "./catalog.constants";
import { CatalogRepository } from "./catalog.repository";
import type { AdminProductListQuery, PublicProductListQuery } from "./catalog.schemas";
import type { PublicListingMetadata } from "./public-listing";

export interface CatalogPage<T> {
  items: T[];
  limit: number;
  page: number;
  total: number;
  totalPages: number;
  facets?: PublicListingMetadata["facets"];
  priceBounds?: PublicListingMetadata["priceBounds"];
}

@Injectable()
export class CatalogQueryService {
  constructor(private readonly catalogRepository: CatalogRepository) {}

  async adminCategories(): Promise<AdminCatalogCategory[]> {
    return toAdminCategoryTree(await this.catalogRepository.allCategoriesWithClient());
  }

  async adminProducts(query: AdminProductListQuery): Promise<CatalogPage<AdminCatalogProduct>> {
    const records = await this.catalogRepository.allProductsWithClient();
    const search = query.search?.toLocaleLowerCase();
    const filtered = records.filter((product) => {
      if (query.categoryId && !product.categories.some((entry) => entry.categoryId === query.categoryId)) return false;
      if (query.visibility && product.visibility !== visibility(query.visibility)) return false;
      if (!search) return true;
      return [product.brand, product.name, ...product.variants.map((variant) => variant.sku), product.slug, product.publicSlug]
        .some((value) => value?.toLocaleLowerCase().includes(search));
    });
    const mapped = filtered.map(toAdminCatalogProduct);
    mapped.sort((left, right) => this.compareAdminProducts(left, right, query.sort));
    return page(mapped, query.page, query.limit);
  }

  async publicCategories(): Promise<PublicCatalogCategory[]> {
    return toPublicCategories(await this.catalogRepository.allCategoriesWithClient());
  }

  async publicBrands() {
    return this.catalogRepository.readPublicBrandDirectory();
  }

  async publicProduct(publicSlug: string): Promise<PublicCatalogProduct> {
    const [product, categories] = await Promise.all([
      this.catalogRepository.productByPublicSlugWithClient(publicSlug),
      this.catalogRepository.allCategoriesWithClient(),
    ]);
    if (!product || !this.isPublicProduct(product, toPublicCategories(categories))) throw this.notFound();
    return toPublicCatalogProduct(product);
  }

  async publicRelatedProducts(publicSlug: string): Promise<PublicCatalogProduct[]> {
    const products = await this.catalogRepository.readPublicRelatedProducts(publicSlug);
    if (!products) throw this.notFound();
    return products.map(toPublicCatalogProduct);
  }

  async publicProducts(query: PublicProductListQuery): Promise<CatalogPage<PublicCatalogProduct>> {
    const read = await this.catalogRepository.readPublicProductPage(query);
    return {
      items: read.products.map(toPublicCatalogProduct),
      limit: query.limit,
      page: query.page,
      total: read.total,
      totalPages: Math.ceil(read.total / query.limit),
      facets: read.metadata.facets,
      priceBounds: read.metadata.priceBounds,
    };
  }

  private compareAdminProducts(
    left: AdminCatalogProduct,
    right: AdminCatalogProduct,
    sort: AdminProductListQuery["sort"],
  ): number {
    if (sort === CATALOG_ADMIN_PRODUCT_SORT.PRICE_ASC) return left.salePrice - right.salePrice || left.id.localeCompare(right.id);
    if (sort === CATALOG_ADMIN_PRODUCT_SORT.PRICE_DESC) return right.salePrice - left.salePrice || left.id.localeCompare(right.id);
    if (sort === CATALOG_ADMIN_PRODUCT_SORT.NEWEST) return right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id);
    return left.manualOrder - right.manualOrder || left.id.localeCompare(right.id);
  }

  private isPublicProduct(
    product: Awaited<ReturnType<CatalogRepository["productByPublicSlugWithClient"]>> & {},
    categories: readonly PublicCatalogCategory[],
  ): boolean {
    return product.visibility === CatalogVisibility.VISIBLE && product.categories.some((entry) => categories.some((category) => category.id === entry.categoryId));
  }

  private notFound(): NotFoundException {
    return new NotFoundException({ code: ERROR_CODE.NOT_FOUND, message: "The requested public product was not found.", ok: false });
  }
}

function page<T>(items: readonly T[], currentPage: number, limit: number): CatalogPage<T> {
  return {
    items: items.slice((currentPage - 1) * limit, currentPage * limit),
    limit,
    page: currentPage,
    total: items.length,
    totalPages: Math.ceil(items.length / limit),
  };
}

function visibility(value: "hidden" | "visible"): CatalogVisibility {
  return value === "hidden" ? CatalogVisibility.HIDDEN : CatalogVisibility.VISIBLE;
}
