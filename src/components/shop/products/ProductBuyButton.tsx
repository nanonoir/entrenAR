import { ShoppingCart } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { isStorefrontReadOnly } from "@/lib/storefront-mode";
import { cn } from "@/lib/utils";

type ProductBuyButtonProps = {
  productId: string;
  productSlug: string;
  className?: string;
  disabled?: boolean;
};

export function ProductBuyButton({ productId, productSlug, className, disabled: outOfStock = false }: ProductBuyButtonProps) {
  const readOnly = isStorefrontReadOnly();
  const disabled = readOnly || outOfStock;

  return (
    <Button
      className={cn("h-11 w-full gap-2 text-base", disabled && "disabled:bg-gray-200 disabled:text-gray-700 disabled:hover:bg-gray-200 disabled:opacity-100", className)}
      disabled={disabled}
      data-quick-buy-product-id={disabled ? undefined : productId}
      data-quick-buy-product-slug={disabled ? undefined : productSlug}
      title={readOnly ? "Compras temporalmente deshabilitadas." : undefined}
      type="button"
    >
      <span>{outOfStock ? "Sin stock" : readOnly ? "No disponible" : "Comprar"}</span>
      {disabled ? null : <ShoppingCart aria-hidden size={20} />}
    </Button>
  );
}
