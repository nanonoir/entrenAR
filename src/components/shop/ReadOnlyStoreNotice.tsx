import { isStorefrontReadOnly, PURCHASES_DISABLED_MESSAGE } from "@/lib/storefront-mode";

export function ReadOnlyStoreNotice() {
  if (!isStorefrontReadOnly()) return null;

  return (
    <p className="border-b border-border bg-accent-soft px-4 py-2 text-center text-sm font-semibold text-text" role="status">
      {PURCHASES_DISABLED_MESSAGE} PodA�s explorar el catA�logo; las cuentas y los pedidos no estA�n disponibles.
    </p>
  );
}
