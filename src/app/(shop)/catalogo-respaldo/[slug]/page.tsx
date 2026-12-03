import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { BreadcrumbBar } from "@/components/shop/layout/BreadcrumbBar";
import { ReadOnlyCatalogNotice } from "@/components/shop/catalog-fallback/ReadOnlyCatalogNotice";
import { ProductVisual } from "@/components/shop/products/ProductVisual";
import { Container } from "@/components/ui/Container";
import { fallbackCatalogHref, getFallbackProduct } from "@/lib/catalog-fallback/public-catalog";
import { formatCurrency, getDiscountPercentage } from "@/lib/pricing";

type FallbackProductPageProps = {
  params: Promise<{ slug: string }>;
};

export async function generateMetadata({ params }: FallbackProductPageProps): Promise<Metadata> {
  const { slug } = await params;
  const product = getFallbackProduct(slug);
  return { title: product?.name ?? "Catálogo de respaldo" };
}

export default async function FallbackProductPage({ params }: FallbackProductPageProps) {
  const { slug } = await params;
  const product = getFallbackProduct(slug);
  if (!product) notFound();

  const discountPercentage = getDiscountPercentage(product.price, product.compareAtPrice);
  const compareAtPrice = product.compareAtPrice;
  const hasDiscount = discountPercentage !== null && compareAtPrice !== undefined;

  return (
    <>
      <BreadcrumbBar
        items={[
          { label: "Inicio", href: "/" },
          { label: "Catálogo de respaldo", href: "/catalogo-respaldo" },
          { label: product.name, current: true },
        ]}
      />
      <Container className="py-10" size="wide">
        <div className="mb-6">
          <ReadOnlyCatalogNotice />
        </div>
        <article className="grid gap-8 rounded-card border border-border bg-white p-4 md:grid-cols-2 md:p-6">
          {product.imageUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img alt={product.imageAlt} className="aspect-square w-full bg-white object-contain" src={product.imageUrl} />
          ) : (
            <ProductVisual brand={product.brand} className="aspect-square rounded-none" name={product.name} tone="green" />
          )}
          <div className="grid content-start gap-4">
            <p className="text-xs font-bold uppercase text-text-muted">{product.brand}</p>
            <h1 className="font-heading text-4xl leading-none sm:text-5xl">{product.name}</h1>
            <div>
              <p className="text-xs font-semibold uppercase text-text-muted">Precio de referencia</p>
              {hasDiscount ? (
                <p className="mt-1 flex flex-wrap items-baseline gap-x-2">
                  <span className="text-sm font-semibold tabular-nums text-text-muted line-through">{formatCurrency(compareAtPrice)}</span>
                  <span className="font-subtitle text-3xl font-bold tabular-nums text-text">{formatCurrency(product.price)}</span>
                </p>
              ) : (
                <p className="mt-1 font-subtitle text-3xl font-bold tabular-nums text-text">{formatCurrency(product.price)}</p>
              )}
            </div>
            {product.categories.length > 0 ? (
              <p className="text-sm leading-6 text-text-muted">
                {"Categorías: "}
                {product.categories.map((category, index) => (
                  <span key={category.slug}>
                    {index > 0 ? ", " : null}
                    <Link className="underline" href={fallbackCatalogHref({ category: category.slug })}>
                      {category.name}
                    </Link>
                  </span>
                ))}
              </p>
            ) : null}
            <p className="text-sm leading-6 text-text">
              Este respaldo no publica variantes ni stock, y no agrega el producto al carrito.
            </p>
            <Link className="text-sm font-semibold underline" href="/catalogo-respaldo">
              Volver al catálogo de respaldo
            </Link>
          </div>
        </article>
      </Container>
    </>
  );
}
