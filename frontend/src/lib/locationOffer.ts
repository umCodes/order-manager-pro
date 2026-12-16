import { useSyncExternalStore } from "react";
import { getRawContactAddress, refreshCachedCustomer, type CustomFieldsHolder } from "./api";
import { parseAddress } from "./address";
import { businessDayKey } from "./businessTime";
import { isVisitVerified } from "./visits";

/**
 * After a payment, a sent invoice or a return, the app checks where the phone
 * is against the customer's map location:
 * - no location yet: it offers to save where the phone is now as theirs;
 * - a saved location: it checks quietly, and only when the phone is somewhere
 *   else does it ask whether to replace the saved one. When it's the same
 *   place (or the phone can't tell), nothing shows — unless the district
 *   written on the customer isn't the map's official one at their pin; then
 *   it offers to put the map's district and street in place of the written ones.
 * Saving or replacing a location also sets the district and street to the
 * map's for the new spot.
 * Any page calls `offerCustomerLocation`; the one <LocationOffer /> in the
 * app root does the rest. A customer is checked at most once a business day
 * on this phone, so a payment and a sent invoice at the same stop ask once.
 * Customers with the "visited" badge (visited at their map location, address
 * set from the map) aren't checked at all: their location is changed only
 * from the Edit Customer form.
 */

export type LocationOfferCustomer = CustomFieldsHolder & { contact_id: string; contact_name?: string; company_name?: string };

type OfferState = {
  customerId: string;
  customerName: string;
  hasAddress: boolean;
  /** The district written on the customer now ("" if none). */
  district: string;
  /** "missing": no map location, so the window shows at once; "existing": checked quietly first. */
  kind: "missing" | "existing";
} | null;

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

/** Checks this customer's map location against the phone's, unless already checked today. */
export function offerCustomerLocation(customer: LocationOfferCustomer | null | undefined) {
  if (!customer?.contact_id || current) return;
  if (readHandled().has(customer.contact_id)) return;
  if (isVisitVerified(customer.contact_id)) return;
  const address = parseAddress(getRawContactAddress(customer));
  setCurrent({
    customerId: customer.contact_id,
    customerName: customer.contact_name || customer.company_name || "This customer",
    hasAddress: !!(address.city && address.district && address.street),
    district: address.district,
    kind: address.locationLink.trim() ? "existing" : "missing",
  });
}

/** Closes the offer (or ends the quiet check); it won't come back for this customer today. */
export function closeLocationOffer(saved: boolean) {
  if (!current) return;
  const { customerId } = current;
  markHandled(customerId);
  setCurrent(null);
  // Keep the cached customers list in step with the new location.
  if (saved) refreshCachedCustomer(customerId).catch(() => {});
}
