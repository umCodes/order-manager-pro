import type { CustomerPrice } from "./api";
import type { CatalogItem } from "../types";

export type CustomerPrices = Record<string, CustomerPrice>;

/**
 * The catalog as this customer sees it: each item they've bought before at
 * their own price (`catalog_rate` keeps the catalog's), the rest unchanged.
 */
export function withCustomerPrices(items: CatalogItem[], prices: CustomerPrices | null | undefined): CatalogItem[] {
  if (!prices || Object.keys(prices).length === 0) return items;
  return items.map((item) => {
    const own = prices[item.item_id];
    return own && own.rate !== item.rate ? { ...item, rate: own.rate, catalog_rate: item.rate } : item;
  });
}
