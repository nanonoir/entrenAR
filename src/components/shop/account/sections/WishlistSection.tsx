"use client";

import { useEffect, useState } from "react";
import { EmptyState } from "@/components/ui/EmptyState";
import { AccountState } from "@/components/shop/account/AccountState";
import { WishlistProductCard } from "@/components/shop/account/cards/WishlistProductCard";
import { SectionHeader } from "@/components/shop/account/dashboard/SectionHeader";
import { getAccountRepository } from "@/lib/api/account/account.repository";
import { getCatalogRepository } from "@/lib/api/catalog/catalog.repository";
import { useWishlistStore } from "@/stores/wishlist-store";
import { ACCOUNT_ASYNC_STATUS } from "@/types/account";
import type { WishlistProduct } from "@/types/account";

const WISHLIST_PRODUCTS_UNAVAILABLE = "No pudimos cargar los productos de tu lista. Volvé a intentar en unos minutos.";
const WISHLIST_IMAGES_UNAVAILABLE = "No pudimos cargar las fotos de algunos favoritos.";
const WISHLIST_PRODUCTS_MISSING = "Algunos favoritos no se pudieron mostrar.";

type WishlistSectionProps = {
  userEmail: string;
};

export function WishlistSection({ userEmail }: WishlistSectionProps) {
  const loadWishlist = useWishlistStore((state) => state.load);
  const removeProduct = useWishlistStore((state) => state.removeProduct);
  const pendingProductIds = useWishlistStore((state) => state.pendingProductIds);
  const productIds = useWishlistStore((state) => state.productIds);
  const status = useWishlistStore((state) => state.status);
  const error = useWishlistStore((state) => state.error);
  const [products, setProducts] = useState<WishlistProduct[]>([]);
  const [productsMessage, setProductsMessage] = useState<string | null>(null);
  const [productsPending, setProductsPending] = useState(false);
  const [productsAttempt, setProductsAttempt] = useState(0);
  const hasWishlistData = products.length > 0 || productIds.length > 0;
  const visibleProducts = products.filter((product) => productIds.includes(product.id));

  useEffect(() => {
    if (status !== ACCOUNT_ASYNC_STATUS.SUCCESS) return undefined;

    let cancelled = false;

    async function loadWishlistProducts() {
      if (productIds.length === 0) {
        setProducts([]);
        setProductsMessage(null);
        setProductsPending(false);
        return;
      }

      setProductsPending(true);
      setProductsMessage(null);

      try {
        const summaries = await getAccountRepository().listWishlist();
        if (cancelled) return;

        const summariesById = new Map(summaries.map((product) => [product.id, product]));
        const selected = productIds.flatMap((productId) => {
          const summary = summariesById.get(productId);
          return summary ? [summary] : [];
        });
        const missingIds = productIds.some((productId) => !summariesById.has(productId));
        let imagesUnavailable = false;
        const nextProducts = await Promise.all(selected.map(async (summary) => {
          const detail = await getCatalogRepository().getPublicProductBySlug(summary.slug);
          if (cancelled) return summary;
          if (detail.status === "success" && detail.data?.id === summary.id) return detail.data;
          if (detail.status === "error") imagesUnavailable = true;
          return summary;
        }));
        if (cancelled) return;

        let productsMessage: string | null = null;
        if (missingIds) productsMessage = WISHLIST_PRODUCTS_MISSING;
        else if (imagesUnavailable) productsMessage = WISHLIST_IMAGES_UNAVAILABLE;
        setProducts(nextProducts);
        setProductsMessage(productsMessage);
      } catch {
        if (!cancelled) {
          setProducts([]);
          setProductsMessage(WISHLIST_PRODUCTS_UNAVAILABLE);
        }
      } finally {
        if (!cancelled) setProductsPending(false);
      }
    }

    void loadWishlistProducts();

    return () => {
      cancelled = true;
    };
  }, [productIds, productsAttempt, status]);

  function retryWishlist() {
    setProductsAttempt((attempt) => attempt + 1);
    void loadWishlist(userEmail);
  }

  return (
    <div>
      <SectionHeader title="Lista de Deseados" />
      <AccountState
        empty={
          <EmptyState
            description="Marcá productos con el corazón para verlos en esta lista."
            title="No tenés productos favoritos"
          />
        }
        error={error}
        hasData={hasWishlistData}
        isEmpty={!hasWishlistData}
        loadingTitle="Cargando tus favoritos"
        onRetry={retryWishlist}
        status={productsPending ? ACCOUNT_ASYNC_STATUS.LOADING : status}
      >
        {productsMessage ? (
          <p className="mb-4 text-sm text-text-muted" role="status">{productsMessage}</p>
        ) : null}
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {visibleProducts.map((product) => (
            <WishlistProductCard
              key={product.id}
              onRemove={(productId) => removeProduct(productId, userEmail)}
              pending={pendingProductIds.includes(product.id) || status === ACCOUNT_ASYNC_STATUS.LOADING}
              product={product}
            />
          ))}
        </div>
      </AccountState>
    </div>
  );
}
