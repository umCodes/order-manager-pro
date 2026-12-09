import { useSyncExternalStore } from "react";
import { getRawContactAddress, refreshCachedCustomer, type CustomFieldsHolder } from "./api";
import { parseAddress } from "./address";
import { businessDayKey } from "./businessTime";

/**
 * After a payment, a sent invoice or a return for a customer with no map
 * location, the app offers to save where the phone is now as theirs. Any page
 * calls `offerCustomerLocation`; the one <LocationOffer /> in the app root
 * shows the window. A customer is offered at most once a business day on this
 * phone (saved, or "Not now"), so a payment and a sent invoice at the same
 * stop ask only once.
 */

export type LocationOfferCustomer = CustomFieldsHolder & { contact_id: string; contact_name?: string; company_name?: string };

type OfferState = { customerId: string; customerName: string; hasAddress: boolean } | null;

const HANDLED_KEY = "locationOffer.handled";

let current: OfferState = null;
const listeners = new Set<() => void>();

function setCurrent(next: OfferState) {
  current = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useLocationOffer(): OfferState {
  return useSyncExternalStore(subscribe, () => current);
}

/** Customers already offered today: `{ day, ids }`, reset each business day. */
function readHandled(): Set<string> {
  try {
    const stored = JSON.parse(localStorage.getItem(HANDLED_KEY) ?? "null") as { day?: string; ids?: string[] } | null;
    return stored?.day === businessDayKey() && Array.isArray(stored.ids) ? new Set(stored.ids) : new Set();
  } catch {
    return new Set();
  }
}

function markHandled(customerId: string) {
  const ids = readHandled();
  ids.add(customerId);
  try {
    localStorage.setItem(HANDLED_KEY, JSON.stringify({ day: businessDayKey(), ids: [...ids] }));
  } catch {
    // Storage full or blocked: the customer may be offered again, nothing worse.
  }
}

/** Offers to save a map location for this customer, if they have none and weren't offered today. */
export function offerCustomerLocation(customer: LocationOfferCustomer | null | undefined) {
  if (!customer?.contact_id || current) return;
  const address = parseAddress(getRawContactAddress(customer));
  if (address.locationLink.trim()) return;
  if (readHandled().has(customer.contact_id)) return;
  setCurrent({
    customerId: customer.contact_id,
    customerName: customer.contact_name || customer.company_name || "This customer",
    hasAddress: !!(address.city && address.district && address.street),
  });
}

/** Closes the offer; it won't come back for this customer today. */
export function closeLocationOffer(saved: boolean) {
  if (!current) return;
  const { customerId } = current;
  markHandled(customerId);
  setCurrent(null);
  // Keep the cached customers list in step with the new location.
  if (saved) refreshCachedCustomer(customerId).catch(() => {});
}
