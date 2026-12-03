/** Selector limit for variants without tracked stock, which the catalog reports as Number.MAX_SAFE_INTEGER. */
const UNTRACKED_STOCK_MAX_QUANTITY = 99;

export function getMaxPurchaseQuantity(stock: number): number {
  return stock >= Number.MAX_SAFE_INTEGER ? UNTRACKED_STOCK_MAX_QUANTITY : stock;
}
