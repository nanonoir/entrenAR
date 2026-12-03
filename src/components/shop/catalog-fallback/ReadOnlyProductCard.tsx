import Link from "next/link";
import { ProductVisual } from "@/components/shop/products/ProductVisual";
import { fallbackProductPath, type FallbackProduct } from "@/lib/catalog-fallback/public-catalog";
import { formatCurrency, getDiscountPercentage } from "@/lib/pricing";

export function ReadOnlyProductCard({ product }: { product: FallbackProduct }) {
  const discountPercentage = getDiscountPercentage(product.price, product.compareAtPrice);
  const compareAtPrice = product.compareAtPrice;
  const hasDiscount = discountPercentage !== null && compareAtPrice !== undefined;

  return (
    <article className="grid h-full grid-rows-[auto_1fr] overflow-hidden rounded-card border border-border bg-white shadow-card">
      <Link className="block bg-white" href={fallbackProductPath(product.slug)}>
        {product.imageUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            alt={product.imageAlt}
            className="aspect-[4/3] w-full bg-white object-contain p-4"
            loading="lazy"
            src={product.imageUrl}
          />
        ) : (
          <ProductVisual
            brand={product.brand}
            className="aspect-[4/3] rounded-none bg-white"
            name={product.name}
            tone="green"
          />
        )}
      </Link>
      <div className="flex h-full flex-col gap-3 px-4 pb-4 pt-3">
        <p className="text-xs font-bold uppercase text-text-muted">{product.brand}</p>
        <h2 className="line-clamp-2 font-subtitle text-xl font-semibold leading-6 text-text">
          <Link href={fallbackProductPath(product.slug)}>{product.name}</Link>
        </h2>
        <div className="mt-auto border-t border-border pt-2">
          <p className="text-xs font-semibold uppercase text-text-muted">Precio de referencia</p>
          {hasDiscount ? (
            <p className="mt-1 flex flex-wrap items-baseline gap-x-2">
              <span className="text-xs font-semibold tabular-nums text-text-muted line-through">{formatCurrency(compareAtPrice)}</span>
              <span className="font-subtitle text-xl font-bold tabular-nums text-text">{formatCurrency(product.price)}</span>
            </p>
          ) : (
            <p className="mt-1 font-subtitle text-xl font-bold tabular-nums text-text">{formatCurrency(product.price)}</p>
          )}
        </div>
      </div>
    </article>
  );
}
