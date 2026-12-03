import Link from "next/link";
import { BreadcrumbBar } from "@/components/shop/layout/BreadcrumbBar";
import { ReadOnlyCatalogNotice } from "@/components/shop/catalog-fallback/ReadOnlyCatalogNotice";
import { ReadOnlyProductCard } from "@/components/shop/catalog-fallback/ReadOnlyProductCard";
import { Container } from "@/components/ui/Container";
import { fallbackCatalogHref, listFallbackProducts } from "@/lib/catalog-fallback/public-catalog";

export const metadata = {
  title: "Catálogo de respaldo",
};

type FallbackCatalogPageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export default async function FallbackCatalogPage({ searchParams }: FallbackCatalogPageProps) {
  const resolvedSearchParams = await searchParams;
  const listing = listFallbackProducts({
    query: resolvedSearchParams.q,
    category: resolvedSearchParams.categoria,
    page: resolvedSearchParams.page,
  });

  return (
    <>
      <BreadcrumbBar items={[{ label: "Inicio", href: "/" }, { label: "Catálogo de respaldo", current: true }]} />
      <Container className="py-10" size="wide">
        <div className="mb-6 grid gap-4">
          <h1 className="font-heading text-5xl leading-none">Catálogo de respaldo</h1>
          <ReadOnlyCatalogNotice />
        </div>

        {listing.available ? (
          <>
            <form action="/catalogo-respaldo" className="mb-6 grid gap-4 rounded-card border border-border bg-white p-4 sm:grid-cols-[1fr_16rem_auto] sm:items-end" method="get">
              <div className="grid gap-1.5">
                <label className="text-sm font-semibold text-text" htmlFor="catalogo-respaldo-q">
                  Buscar por nombre o marca
                </label>
                <input
                  autoComplete="off"
                  className="h-11 rounded-button border border-border px-3 text-base text-text"
                  defaultValue={listing.query}
                  id="catalogo-respaldo-q"
                  maxLength={80}
                  name="q"
                  type="search"
                />
              </div>
              <div className="grid gap-1.5">
                <label className="text-sm font-semibold text-text" htmlFor="catalogo-respaldo-categoria">
                  Categoría
                </label>
                <select
                  className="h-11 rounded-button border border-border bg-white px-3 text-base text-text"
                  defaultValue={listing.category}
                  id="catalogo-respaldo-categoria"
                  name="categoria"
                >
                  <option value="">Todas</option>
                  {listing.categories.map((category) => (
                    <option key={category.slug} value={category.slug}>
                      {category.name}
                    </option>
                  ))}
                </select>
              </div>
              <button className="h-11 rounded-button bg-black px-4 text-base font-semibold text-white" type="submit">
                Buscar
              </button>
            </form>

            <p aria-live="polite" className="mb-5 text-sm text-text-muted">
              {listing.categoryInvalid
                ? "Esa categoría no está en el respaldo."
                : `${listing.total} productos. Página ${listing.pageCount === 0 ? 0 : listing.page} de ${listing.pageCount}.`}
            </p>

            {listing.items.length > 0 ? (
              <div className="grid grid-cols-2 gap-5 lg:grid-cols-4">
                {listing.items.map((product) => (
                  <ReadOnlyProductCard key={product.slug} product={product} />
                ))}
              </div>
            ) : (
              <p className="rounded-card border border-border bg-white p-6 text-sm text-text-muted">
                No hay productos de respaldo para esta búsqueda.
              </p>
            )}

            {listing.pageCount > 1 ? (
              <nav aria-label="Paginación del catálogo de respaldo" className="mt-8 flex items-center justify-between gap-3 text-sm font-semibold">
                {listing.page > 1 ? (
                  <Link className="underline" href={fallbackCatalogHref({ page: listing.page - 1, query: listing.query, category: listing.category })}>
                    Anterior
                  </Link>
                ) : <span />}
                {listing.page < listing.pageCount ? (
                  <Link className="underline" href={fallbackCatalogHref({ page: listing.page + 1, query: listing.query, category: listing.category })}>
                    Siguiente
                  </Link>
                ) : <span />}
              </nav>
            ) : null}
          </>
        ) : (
          <p className="rounded-card border border-border bg-white p-6 text-sm text-text-muted" role="alert">
            El catálogo de respaldo no está disponible.
          </p>
        )}
      </Container>
    </>
  );
}
