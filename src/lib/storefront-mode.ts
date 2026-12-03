/**
 * Read-only storefront mode: the catalog comes from the committed snapshot and
 * purchases are disabled. Inlined at build time, so changing it needs a rebuild.
 */
export function isStorefrontReadOnly(): boolean {
  return process.env.NEXT_PUBLIC_CATALOG_SOURCE === "snapshot";
}

export const PURCHASES_DISABLED_MESSAGE = "Compras temporalmente deshabilitadas.";
export const ACCOUNT_UNAVAILABLE_MESSAGE = "Mi cuenta no está disponible temporalmente.";
