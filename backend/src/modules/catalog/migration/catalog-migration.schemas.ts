import { z } from "zod";

// Persisted catalog shapes, not the storefront/admin request DTOs.
const text = z.string();
const nonblank = text.refine((value) => value.trim().length > 0, "Expected nonblank text.");
const id = text.regex(/^[\p{L}\p{N}][\p{L}\p{N}_.-]*$/u);
const int = z.int32();
const nonnegative = int.nonnegative();
const visibility = z.enum(["VISIBLE", "HIDDEN"]);
const decimal = z.string().regex(/^\d{1,10}(?:\.\d{1,2})?$/);
const money = z.union([decimal, z.number().refine((value) => decimal.safeParse(String(value)).success)]);
const publicImageUrl = z.url({ protocol: /^https?$/ }).refine((value) => {
  if (!/^https?:\/\/[^\s]+$/i.test(value) || /[?#\\]/.test(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  return !url.username && !url.password;
}, "Expected a public HTTP(S) asset URL without credentials, query or fragment.");
const storageKey = nonblank.refine((value) =>
  !/[:?#\\\s]/.test(value) && value.split("/").every((part) => part && part !== "." && part !== ".."),
"Expected a storage object key, not a URL or relative path.");

export const mediaAuthorizationSchema = z.strictObject({ scope: z.literal("public-catalog-media") });

export const categorySchema = z.strictObject({
  id, name: nonblank, slug: id,
  description: text.nullish(), seoTitle: text.nullish(), seoDescription: text.nullish(),
  visibility: visibility.optional(), sortOrder: int.optional(), parentId: id.nullish(),
  imageUrl: publicImageUrl.nullish(),
});

const variantPropertyValue = z.strictObject({ id, label: nonblank });
const variantProperty = z.strictObject({
  id: id.optional(), name: nonblank, values: z.array(z.union([nonblank, variantPropertyValue])).min(1),
});

export const variantSchema = z.strictObject({
  id, sku: nonblank, name: nonblank,
  attributes: z.record(id, nonblank).optional(),
  stockMode: z.enum(["TRACKED", "INFINITE", "OUT_OF_STOCK"]),
  quantity: nonnegative.nullish(),
  primaryImageId: id.nullish(),
});

export const imageSchema = z.strictObject({ id, storageKey, position: nonnegative, altText: text.nullish() });
export const categoryLinkSchema = z.object({ productId: id.optional(), categoryId: id });

export const productFieldsSchema = z.strictObject({
  id, slug: id, publicSlug: id, name: nonblank, price: money,
  brand: text.nullish(), description: text.nullish(), shortDescription: text.nullish(),
  compareAtPrice: money.nullish(), promotionalPrice: money.nullish(),
  tags: z.array(nonblank).optional(), highlightSections: z.array(nonblank).optional(),
  subcategorySlugs: z.array(id).optional(), variantProperties: z.array(variantProperty).optional(),
  seoTitle: text.nullish(), seoDescription: text.nullish(),
  shippingRequired: z.boolean().optional(), missingLogistics: z.boolean().optional(),
  weightGrams: nonnegative.nullish(), heightCm: nonnegative.nullish(), widthCm: nonnegative.nullish(),
  lengthCm: nonnegative.nullish(), manualOrder: int.optional(), visibility: visibility.optional(),
  isFeatured: z.boolean().optional(), isBestSeller: z.boolean().optional(),
});

export const productSchema = productFieldsSchema.extend({
  categoryIds: z.array(id), variants: z.array(variantSchema), images: z.array(imageSchema),
});

export const settingsSchema = z.strictObject({ persistOrder: z.boolean(), showOutOfStockAtEnd: z.boolean() });
const count = z.int().nonnegative();
export const countsSchema = z.strictObject({
  categories: count, products: count, variants: count, images: count, productCategories: count, stockUnits: count,
});

export const BUNDLE_VERSION = 1;
export const bundleSchema = z.strictObject({
  version: z.literal(BUNDLE_VERSION),
  media: z.discriminatedUnion("included", [
    z.strictObject({ included: z.literal(false), authorization: z.null() }),
    z.strictObject({ included: z.literal(true), authorization: mediaAuthorizationSchema }),
  ]),
  settings: settingsSchema.nullable(),
  categories: z.array(categorySchema),
  products: z.array(productSchema),
  counts: countsSchema,
  checksum: z.string().regex(/^[a-f0-9]{64}$/),
});
