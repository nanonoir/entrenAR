import { createHash } from "node:crypto";

import { z } from "zod";

import { slugify } from "../catalog.schemas";
import {
  BUNDLE_VERSION, bundleSchema, categoryLinkSchema, categorySchema, countsSchema, imageSchema,
  mediaAuthorizationSchema, productFieldsSchema, settingsSchema, variantSchema,
} from "./catalog-migration.schemas";

export { BUNDLE_VERSION } from "./catalog-migration.schemas";
export type MediaAuthorization = z.infer<typeof mediaAuthorizationSchema>;
export type CatalogBundle = z.infer<typeof bundleSchema>;
export type CatalogCounts = CatalogBundle["counts"];
type Category = CatalogBundle["categories"][number];

const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const SECRET = /(bearer\s+[a-z0-9._-]{10,}|password|refresh[_-]?token|postgres(ql)?:\/\/|sk_(live|test)_|APP_USR-)/i;

function scanText(value: unknown, path: string): string | undefined {
  if (typeof value === "string") {
    if (EMAIL.test(value)) return `${path}: value looks like personal data (email).`;
    if (SECRET.test(value)) return `${path}: value looks like a credential or private marker.`;
  } else if (Array.isArray(value)) {
    for (const [i, item] of value.entries()) {
      const problem = scanText(item, `${path}[${i}]`);
      if (problem) return problem;
    }
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      const problem = scanText(key, `${path} (field name)`) ?? scanText(item, `${path}.${key}`);
      if (problem) return problem;
    }
  }
}

function schemaProblems(error: z.ZodError, label: string): string[] {
  // Don't echo the input or unknown key names, which may themselves be private.
  return error.issues.map(({ code, path, message }) => {
    const attributes = path.indexOf("attributes");
    const field = [label, ...(attributes < 0 ? path : path.slice(0, attributes + 1))].join(".");
    return `${field}: ${code === "unrecognized_keys" ? "Contains fields that are not allowlisted." : message}`;
  });
}

function parse<T>(schema: z.ZodType<T>, input: unknown, label: string): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new Error(schemaProblems(result.error, label).join("\n"));
  return result.data;
}

// Zod deliberately ignores this key even on strict objects and records.
function hasPrototypeKey(input: unknown): boolean {
  const pending = [input];
  const seen = new WeakSet<object>();
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== "object" || seen.has(value)) continue;
    if (Object.hasOwn(value, "__proto__")) return true;
    seen.add(value);
    for (const item of Object.values(value)) pending.push(item);
  }
  return false;
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function computeCounts(bundle: Pick<CatalogBundle, "categories" | "products">): CatalogCounts {
  let variants = 0;
  let images = 0;
  let productCategories = 0;
  let stockUnits = 0;
  for (const p of bundle.products) {
    variants += p.variants.length;
    images += p.images.length;
    productCategories += p.categoryIds.length;
    for (const v of p.variants) stockUnits += v.quantity ?? 0;
  }
  return { categories: bundle.categories.length, products: bundle.products.length, variants, images, productCategories, stockUnits };
}

function checksumOf(bundle: Omit<CatalogBundle, "checksum">): string {
  return createHash("sha256").update(canonicalJson(bundle)).digest("hex");
}

function unique<T>(values: Iterable<T>, label: string, problems: string[]): Set<T> {
  const seen = new Set<T>();
  for (const value of values) {
    if (seen.has(value)) problems.push(`${label}: duplicate value.`);
    seen.add(value);
  }
  return seen;
}

function orderCategories(categories: Category[], problems: string[]): Category[] {
  const ids = unique(categories.map((c) => c.id), "category id", problems);
  const children = new Map<string, Category[]>();
  const ordered: Category[] = [];
  let missingParent = false;
  for (const c of categories) {
    if (c.parentId == null) ordered.push(c);
    else if (!ids.has(c.parentId)) {
      missingParent = true;
      problems.push("category: unknown parentId.");
    } else {
      const siblings = children.get(c.parentId) ?? [];
      siblings.push(c);
      children.set(c.parentId, siblings);
    }
  }
  if (missingParent || ids.size !== categories.length) return ordered;
  for (let i = 0; i < ordered.length; i++) {
    for (const child of children.get(ordered[i]!.id) ?? []) ordered.push(child);
  }
  if (ordered.length !== categories.length) problems.push("Category hierarchy contains a cycle.");
  return ordered;
}

function checkOwner(row: { productId?: string }, productId: string, label: string): void {
  if (row.productId !== undefined && row.productId !== productId) {
    throw new Error(`${label}: productId does not match the containing product.`);
  }
}

/**
 * File-only projection. The caller supplies a snapshot and, for media, an explicit
 * scope assertion; real approval/evidence must be verified and retained separately.
 */
export function exportCatalogBundle(snapshot: unknown, mediaAuthorization?: unknown): CatalogBundle {
  if (hasPrototypeKey(mediaAuthorization)) throw new Error("Media authorization contains a field that is not allowlisted.");
  const authorization = mediaAuthorization === undefined
    ? null
    : parse(mediaAuthorizationSchema, mediaAuthorization, "Media authorization");
  const media: CatalogBundle["media"] = authorization
    ? { included: true, authorization }
    : { included: false, authorization: null };
  const categoryProjection = z.object((media.included ? categorySchema : categorySchema.omit({ imageUrl: true })).shape);
  const variantProjection = z.object({
    ...(media.included ? variantSchema.shape : variantSchema.omit({ primaryImageId: true }).shape),
    productId: productFieldsSchema.shape.id.optional(),
  });
  const imageProjection = z.object({ ...imageSchema.shape, productId: productFieldsSchema.shape.id.optional() });
  const productProjection = z.object({
    ...productFieldsSchema.shape,
    categoryIds: z.array(categorySchema.shape.id).optional(),
    categories: z.array(categoryLinkSchema).optional(),
    variants: z.array(variantProjection),
    images: media.included ? z.array(imageProjection) : z.unknown().transform(() => undefined),
  });
  const snap = parse(z.object({
    settings: z.object(settingsSchema.shape).nullish(),
    categories: z.array(categoryProjection),
    products: z.array(productProjection),
  }), snapshot, "Snapshot");

  const products = snap.products.map(({ categories, categoryIds, variants, images, ...product }, i) => {
    const label = `products[${i}]`;
    if (categoryIds === undefined ? categories === undefined : categories !== undefined) {
      throw new Error(`${label}: expected exactly one of categoryIds or categories.`);
    }
    const links = categories?.map((link) => {
      checkOwner(link, product.id, `${label}.categories`);
      return link.categoryId;
    });
    return {
      ...product,
      categoryIds: [...(categoryIds ?? links ?? [])].sort(),
      variants: variants.map(({ productId, ...variant }) => {
        checkOwner({ productId }, product.id, `${label}.variants`);
        return variant;
      }),
      images: (images ?? []).map(({ productId, ...image }) => {
        checkOwner({ productId }, product.id, `${label}.images`);
        return image;
      }),
    };
  });
  const problems: string[] = [];
  const categories = orderCategories(snap.categories, problems);
  if (problems.length) throw new Error(problems.join("\n"));
  const base = {
    version: BUNDLE_VERSION,
    media,
    settings: snap.settings ?? null,
    categories,
    products,
    counts: computeCounts({ categories, products }),
  } satisfies Omit<CatalogBundle, "checksum">;
  const bundle = { ...base, checksum: checksumOf(base) };
  const invalid = validateCatalogBundle(bundle);
  if (invalid.length) throw new Error(`Sanitized bundle is invalid:\n- ${invalid.join("\n- ")}`);
  return bundle;
}

function checkBundle(bundle: CatalogBundle): string[] {
  const problems: string[] = [];
  const { categories, products, media, counts, checksum, ...rest } = bundle;
  orderCategories(categories, problems);
  unique(categories.map((c) => c.slug), "category slug", problems);
  const categoryIds = new Set<string>();
  for (const c of categories) {
    if (!media.included && c.imageUrl !== undefined) problems.push("category: imageUrl present without media authorization.");
    if (c.parentId != null && !categoryIds.has(c.parentId)) problems.push("category: parent must precede child.");
    categoryIds.add(c.id);
  }

  unique(products.map((p) => p.id), "product id", problems);
  unique(products.map((p) => p.slug), "product slug", problems);
  unique(products.map((p) => p.publicSlug), "product publicSlug", problems);
  const variants = products.flatMap((p) => p.variants);
  unique(variants.map((v) => v.id), "variant id", problems);
  unique(variants.map((v) => v.sku), "sku", problems);
  unique(products.flatMap((p) => p.images.map((im) => im.id)), "image id", problems);
  for (const [i, p] of products.entries()) {
    const label = `products[${i}]`;
    for (const id of unique(p.categoryIds, `${label}: category link`, problems)) {
      if (!categoryIds.has(id)) problems.push(`${label}: unknown category.`);
    }
    if (!media.included && p.images.length) problems.push(`${label}: images present without media authorization.`);
    unique(p.images.map((im) => im.position), `${label}: image position`, problems);
    unique(p.images.map((im) => im.storageKey), `${label}: image storageKey`, problems);
    const imageIds = new Set(p.images.map((im) => im.id));
    const properties = new Map<string, Set<string>>();
    for (const property of p.variantProperties ?? []) {
      const id = property.id ?? slugify(property.name);
      if (!id || properties.has(id)) problems.push(`${label}: missing or duplicate variant property id.`);
      properties.set(id, unique(property.values.map((v) => typeof v === "string" ? slugify(v) : v.id), `${label}: variant property value id`, problems));
    }
    for (const [j, v] of p.variants.entries()) {
      const variantLabel = `${label}.variants[${j}]`;
      if (!media.included && v.primaryImageId !== undefined) {
        problems.push(`${variantLabel}: primaryImageId present without media authorization.`);
      }
      if (v.primaryImageId != null && !imageIds.has(v.primaryImageId)) {
        problems.push(`${variantLabel}: primaryImageId must reference an image of the same product.`);
      }
      if (v.stockMode === "TRACKED" && v.quantity == null) problems.push(`${variantLabel}: tracked stock requires quantity.`);
      for (const [key, value] of Object.entries(v.attributes ?? {})) {
        if (!properties.get(key)?.has(value)) problems.push(`${variantLabel}: attributes must use declared property ids and values.`);
      }
    }
  }

  const privateText = scanText({ categories, products }, "bundle");
  if (privateText) problems.push(privateText);
  const expected = computeCounts(bundle);
  for (const key of Object.keys(expected) as Array<keyof CatalogCounts>) {
    if (counts[key] !== expected[key]) problems.push(`counts.${key} does not match content.`);
  }
  if (checksum !== checksumOf({ categories, products, media, counts, ...rest })) {
    problems.push("Checksum mismatch: bundle was modified after export.");
  }
  return problems;
}

function readBundle(input: unknown): { bundle?: CatalogBundle; problems: string[] } {
  const result = bundleSchema.safeParse(input);
  if (!result.success) return { problems: schemaProblems(result.error, "Bundle") };
  if (hasPrototypeKey(input)) return { problems: ["Bundle contains a field that is not allowlisted."] };
  return { bundle: result.data, problems: checkBundle(result.data) };
}

/** Returns validation issues without assuming the input already has bundle shape. */
export function validateCatalogBundle(input: unknown): string[] {
  return readBundle(input).problems;
}

export type ImportStep =
  | { entity: "category"; rows: number; ids: string[] }
  | { entity: "product" | "variant" | "image" | "productCategory" | "settings"; rows: number };

function validatedBundle(input: unknown): CatalogBundle {
  const { bundle, problems } = readBundle(input);
  if (!bundle || problems.length) throw new Error(`Bundle rejected:\n- ${problems.join("\n- ")}`);
  return bundle;
}

/** Dependency-ordered plan (parents before children). Does not write anything. */
export function planCatalogImport(input: unknown): ImportStep[] {
  const bundle = validatedBundle(input);
  const c = bundle.counts;
  return [
    ...(bundle.settings ? [{ entity: "settings" as const, rows: 1 }] : []),
    { entity: "category", rows: c.categories, ids: bundle.categories.map((category) => category.id) },
    { entity: "product", rows: c.products },
    { entity: "image", rows: c.images },
    { entity: "variant", rows: c.variants },
    { entity: "productCategory", rows: c.productCategories },
  ];
}

/** Compares bundle counts with a caller-supplied target report; does not query the target. */
export function reconcileCounts(input: unknown, report: unknown): string[] {
  const bundle = validatedBundle(input);
  const target = parse(countsSchema.partial(), report, "Target counts");
  const diffs: string[] = [];
  for (const key of Object.keys(bundle.counts) as Array<keyof CatalogCounts>) {
    if (target[key] === undefined) diffs.push(`${key}: missing in target report.`);
    else if (target[key] !== bundle.counts[key]) diffs.push(`${key}: expected ${bundle.counts[key]}, target has ${target[key]}.`);
  }
  return diffs;
}
