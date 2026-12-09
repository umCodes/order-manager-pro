import type { BackupList, Expense, ExpenseCategory, BackupMissingItem, CatalogItem, Contact, CustomerPayment, DraftInvoice, DraftLineItemSummary, InvoiceDetail, OrderPreparation } from "../types";
import { cachedFetch, invalidateCache, updateCachedValue } from "./requestCache";

/**
 * Thin fetch wrappers over the backend REST API. Every function throws an
 * Error (using the response body's `error` field when present) on a
 * non-2xx response, so callers can rely on try/catch or .catch() alone.
 */
export const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? "/api";

/**
 * fetch wrapper that adds the ngrok-skip-browser-warning header so requests
 * through an ngrok tunnel reach the API directly instead of ngrok's HTML
 * browser-warning interstitial (which has no CORS headers and reads as a
 * CORS failure in devtools).
 */
function apiFetch(url: string, init?: RequestInit): Promise<Response> {
  return fetch(url, {
    ...init,
    headers: {
      "ngrok-skip-browser-warning": "true",
      ...init?.headers,
    },
  });
}

/**
 * Pings the backend's root-level health check — no /api prefix, no auth, no
 * Zoho/Redis dependency. Used once on app load to detect a sleeping Render
 * instance waking up, ahead of any real data fetch.
 */
export async function fetchServerHealth(): Promise<void> {
  const response = await apiFetch(`${API_BASE_URL}/health`);
  if (!response.ok) throw new Error(`Server health check failed (${response.status})`);
}

async function fetchItemsUncached(refresh = false): Promise<CatalogItem[]> {
  const response = await apiFetch(`${API_BASE_URL}/api/items${refresh ? "?refresh=1" : ""}`);

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to fetch items (${response.status})`);
  }
  const data = await response.json();

  return data.items;
}

/**
 * Clears the PWA service worker's copy of the items list (the "items-cache"
 * cache, see vite.config.ts) so a forced refetch gets the live catalog.
 * Also drops "api-cache", where older app versions kept a copy forever.
 */
async function clearItemsServiceWorkerCache(): Promise<void> {
  if (typeof caches === "undefined") return;
  try {
    await caches.delete("api-cache");
    const cache = await caches.open("items-cache");
    const keys = await cache.keys();
    await Promise.all(
      keys.filter((request) => new URL(request.url).pathname.startsWith("/api/items")).map((request) => cache.delete(request)),
    );
  } catch {
    // Cache API unavailable (e.g. private mode) — nothing to clear.
  }
}

export function fetchItems(options?: { force?: boolean }): Promise<CatalogItem[]> {
  if (options?.force) {
    invalidateCache("items");
    return cachedFetch("items", () => clearItemsServiceWorkerCache().then(() => fetchItemsUncached(true)));
  }
  return cachedFetch("items", () => fetchItemsUncached());
}

async function fetchCustomersUncached(): Promise<Contact[]> {
  const response = await apiFetch(`${API_BASE_URL}/api/customers`);

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to fetch customers (${response.status})`);
  }

  const data = await response.json();
  return data.customers;
}

export function fetchCustomers(options?: { force?: boolean }): Promise<Contact[]> {
  if (options?.force) invalidateCache("customers");
  return cachedFetch("customers", fetchCustomersUncached);
}

/**
 * Fetches one customer fresh from the server and writes it back into the
 * cached customers list, so anything reading balances from that list (e.g.
 * the invoice details page) sees the update without reloading the whole list.
 */
export async function refreshCachedCustomer(customerId: string): Promise<Contact> {
  const customer = await fetchCustomerById(customerId);
  updateCachedValue<Contact[]>("customers", (customers) =>
    customers.map((c) => (c.contact_id === customerId ? { ...c, ...customer } : c)),
  );
  return customer;
}

export type CustomerType = "business" | "individual";
export type PreferredLanguage = "am" | "ar" | "en";
export type BusinessType = "Grocery" | "Restaurant" | "Roastry";

export type CreateCustomerPayload = {
  contact_name: string;
  company_name: string;
  customer_sub_type: CustomerType;
  preferred_language: PreferredLanguage;
  business_type: BusinessType;
  address: { city: string; district: string; street: string; location_link: string };
  /** Zoho stores phone on the contact person, not the contact itself. */
  contact_persons: { first_name: string; phone: string }[];
};

export async function createCustomer(payload: CreateCustomerPayload): Promise<Contact> {
  const response = await apiFetch(`${API_BASE_URL}/api/customers`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to create customer (${response.status})`);
  }

  const data = await response.json();
  return data.customer;
}

export async function updateCustomer(customerId: string, payload: CreateCustomerPayload): Promise<Contact> {
  const response = await apiFetch(`${API_BASE_URL}/api/customers/${customerId}`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to update customer (${response.status})`);
  }

  const data = await response.json();
  return data.customer;
}

/** Marks a customer active or inactive. */
export async function setCustomerActive(customerId: string, active: boolean): Promise<Contact> {
  const response = await apiFetch(`${API_BASE_URL}/api/customers/${customerId}/status`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ active }),
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to update customer status (${response.status})`);
  }

  const data = await response.json();
  // The customer list (fetchCustomers) is cached and has no other way to learn
  // its active/inactive filter just went stale, so drop it here rather than
  // leaving it to whichever page happens to show the list next.
  invalidateCache("customers");
  return data.customer;
}

/**
 * Anything carrying a contact's custom fields — a full Contact, or just the
 * `custom_fields` attached to a draft invoice (see DraftInvoice.customer_custom_fields).
 */
export type CustomFieldsHolder = Pick<Contact, "custom_fields">;

/** customfield_id for the "preferred_language" custom field on contacts, in this Zoho org. */
export const PREFERRED_LANGUAGE_CUSTOMFIELD_ID = "4645478000004349196";

/** Reads a contact's raw preferred_language custom field, or undefined if unset/invalid — no fallback. */
export function getRawContactPreferredLanguage(contact: CustomFieldsHolder): PreferredLanguage | undefined {
  const field = contact.custom_fields?.find(
    (cf) => (cf.customfield_id ?? cf.field_id) === PREFERRED_LANGUAGE_CUSTOMFIELD_ID,
  );
  const value = field?.value;
  return value === "am" || value === "ar" || value === "en" ? value : undefined;
}

/** Reads a contact's preferred_language custom field, falling back to Amharic if unset/invalid. */
export function getContactPreferredLanguage(contact: CustomFieldsHolder): PreferredLanguage {
  return getRawContactPreferredLanguage(contact) ?? "am";
}

/** customfield_id for the "business_type" custom field on contacts, in this Zoho org. */
export const BUSINESS_TYPE_CUSTOMFIELD_ID = "4645478000004558014";

/** Reads a contact's raw business_type custom field, or undefined if unset. */
export function getRawContactBusinessType(contact: CustomFieldsHolder): BusinessType | undefined {
  if (!BUSINESS_TYPE_CUSTOMFIELD_ID) return undefined;
  const field = contact.custom_fields?.find(
    (cf) => (cf.customfield_id ?? cf.field_id) === BUSINESS_TYPE_CUSTOMFIELD_ID,
  );
  const value = field?.value;
  return value === "Grocery" || value === "Restaurant" || value === "Roastry" ? value : undefined;
}

/** customfield_id for the "address" custom field on contacts (stores "city, district, street"), in this Zoho org. */
export const ADDRESS_CUSTOMFIELD_ID = "4645478000004558007";

/** Reads a contact's raw "address" custom field value ("city, district, street"), or undefined if unset. */
export function getRawContactAddress(contact: CustomFieldsHolder): string | undefined {
  if (!ADDRESS_CUSTOMFIELD_ID) return undefined;
  const field = contact.custom_fields?.find(
    (cf) => (cf.customfield_id ?? cf.field_id) === ADDRESS_CUSTOMFIELD_ID,
  );
  return typeof field?.value === "string" && field.value ? field.value : undefined;
}

export async function fetchCustomerById(customerId: string): Promise<Contact> {
  const response = await apiFetch(`${API_BASE_URL}/api/customers/${customerId}`);

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to fetch customer (${response.status})`);
  }

  const data = await response.json();
  return data.customer;
}

export async function fetchCustomerDraftInvoices(customerId: string): Promise<DraftInvoice[]> {
  const response = await apiFetch(`${API_BASE_URL}/api/customers/${customerId}/invoices/drafts`);

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to fetch customer invoices (${response.status})`);
  }

  const data = await response.json();
  return data.drafts;
}

/** A customer's own price for an item: the one they were charged most often (`times` of `of` sales). */
export type CustomerPrice = { rate: number; times: number; of: number };

/**
 * The customer's own price for each item they've bought, by item id,
 * learned from their sent invoices. Items they never bought aren't listed.
 */
export async function fetchCustomerPrices(customerId: string): Promise<Record<string, CustomerPrice>> {
  const response = await apiFetch(`${API_BASE_URL}/api/customers/${customerId}/prices`);

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to fetch customer prices (${response.status})`);
  }

  const data = await response.json();
  return data.prices ?? {};
}

/** Where a customer-level discount landed: one entry per invoice it went on. */
export type CustomerPaymentDiscount = { invoice_id: string; invoice_number: string; amount: number };

/**
 * Records a payment against the customer's open invoices. An optional
 * discount is placed on those invoices first; with an amount of 0 only the
 * discount is recorded (and `payment` comes back null).
 */
export async function recordCustomerPayment(
  customerId: string,
  amount: number,
  discount?: number,
  notify?: boolean,
  notifyContactIds?: string[],
): Promise<{ payment: Record<string, unknown> | null; discounts: CustomerPaymentDiscount[]; notified: boolean }> {
  const response = await apiFetch(`${API_BASE_URL}/api/customers/${customerId}/payments`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      amount,
      ...(discount ? { discount } : {}),
      notify: !!notify,
      ...(notifyContactIds?.length ? { notify_contact_ids: notifyContactIds } : {}),
    }),
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to record payment (${response.status})`);
  }

  return response.json();
}

/** The customer's payments, newest first. */
export async function fetchCustomerPayments(customerId: string): Promise<CustomerPayment[]> {
  const response = await apiFetch(`${API_BASE_URL}/api/customers/${customerId}/payments`);

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to fetch payments (${response.status})`);
  }

  const data = await response.json();
  return data.payments;
}

/** Sends the WhatsApp payment confirmation for one of the customer's existing payments. */
async function postJson<T>(url: string, method: "POST" | "PUT" | "PATCH" | "DELETE", body: unknown, fallbackError: string): Promise<T> {
  const response = await apiFetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error ?? `${fallbackError} (${response.status})`);
  }
  return response.json();
}

const notifyBody = (notify: boolean, notifyContactIds?: string[]) => ({
  notify,
  ...(notify && notifyContactIds?.length ? { notify_contact_ids: notifyContactIds } : {}),
});

/** Corrects a payment's amount; `notify` sends the "payment correction" WhatsApp message. */
export function updateCustomerPayment(
  customerId: string,
  paymentId: string,
  amount: number,
  notify: boolean,
  notifyContactIds?: string[],
): Promise<{ notified: boolean }> {
  return postJson(
    `${API_BASE_URL}/api/customers/${customerId}/payments/${paymentId}`,
    "PATCH",
    { amount, ...notifyBody(notify, notifyContactIds) },
    "Failed to update the payment",
  );
}

/** Deletes a payment; `notify` sends the "payment deletion" WhatsApp message. */
export function deleteCustomerPayment(
  customerId: string,
  paymentId: string,
  notify: boolean,
  notifyContactIds?: string[],
): Promise<{ notified: boolean }> {
  return postJson(
    `${API_BASE_URL}/api/customers/${customerId}/payments/${paymentId}`,
    "DELETE",
    notifyBody(notify, notifyContactIds),
    "Failed to delete the payment",
  );
}

/** Re-sends the WhatsApp message for a payment's last correction or deletion. */
export function resendPaymentChangeNotification(
  customerId: string,
  paymentId: string,
  notifyContactIds?: string[],
): Promise<{ notified: boolean }> {
  return postJson(
    `${API_BASE_URL}/api/customers/${customerId}/payments/${paymentId}/notify-change`,
    "POST",
    notifyContactIds?.length ? { notify_contact_ids: notifyContactIds } : {},
    "Failed to send notification",
  );
}

/** Sends a return's "Return Notice" WhatsApp message (with its PDF) to the customer. */
export function sendInvoiceReturnNotification(
  invoiceId: string,
  creditNoteId: string,
  notifyContactIds?: string[],
): Promise<{ notified: boolean }> {
  return postJson(
    `${API_BASE_URL}/api/invoices/${invoiceId}/returns/${creditNoteId}/notify`,
    "POST",
    notifyContactIds?.length ? { notify_contact_ids: notifyContactIds } : {},
    "Failed to send the return notice",
  );
}

export async function sendCustomerPaymentNotification(
  customerId: string,
  paymentId: string,
  notifyContactIds?: string[],
): Promise<{ notified: boolean }> {
  const response = await apiFetch(`${API_BASE_URL}/api/customers/${customerId}/payments/${paymentId}/notify`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(notifyContactIds?.length ? { notify_contact_ids: notifyContactIds } : {}),
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to send notification (${response.status})`);
  }

  return response.json();
}

export type AddContactPayload = {
  first_name: string;
  phone: string;
  is_primary_contact?: boolean;
};

export async function addCustomerContact(customerId: string, payload: AddContactPayload): Promise<Contact> {
  const response = await apiFetch(`${API_BASE_URL}/api/customers/${customerId}/contacts`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to add contact (${response.status})`);
  }

  const data = await response.json();
  return data.customer;
}

export async function updateCustomerContact(
  customerId: string,
  contactPersonId: string,
  payload: { first_name: string; phone: string },
): Promise<Contact> {
  const response = await apiFetch(`${API_BASE_URL}/api/customers/${customerId}/contacts/${contactPersonId}`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to update contact (${response.status})`);
  }

  const data = await response.json();
  return data.customer;
}

export async function deleteCustomerContact(customerId: string, contactPersonId: string): Promise<Contact> {
  const response = await apiFetch(`${API_BASE_URL}/api/customers/${customerId}/contacts/${contactPersonId}`, {
    method: "DELETE",
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to delete contact (${response.status})`);
  }

  const data = await response.json();
  return data.customer;
}

export async function markCustomerContactPrimary(customerId: string, contactPersonId: string): Promise<Contact> {
  const response = await apiFetch(`${API_BASE_URL}/api/customers/${customerId}/contacts/${contactPersonId}/primary`, {
    method: "POST",
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to set primary contact (${response.status})`);
  }

  const data = await response.json();
  return data.customer;
}

export type InvoiceLineItemPayload = {
  item_id: string;
  description: string;
  quantity: number;
  rate: number;
  unit: string;
};

export type CreateInvoicePayload = {
  contact_id: string;
  date?: string;
  invoice_id?: string;
  line_items: InvoiceLineItemPayload[];
  /** Skips the Telegram notification for this submission — Zoho invoice only. */
  skip_telegram?: boolean;
};

export async function createInvoice(payload: CreateInvoicePayload) {
  const response = await apiFetch(`${API_BASE_URL}/api/invoices`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to create invoice (${response.status})`);
  }

  return response.json();
}

async function fetchDraftInvoicesUncached(): Promise<DraftInvoice[]> {
  const response = await apiFetch(`${API_BASE_URL}/api/invoices/drafts`);

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to fetch draft invoices (${response.status})`);
  }

  const data = await response.json();
  return data.drafts;
}

export function fetchDraftInvoices(options?: { force?: boolean }): Promise<DraftInvoice[]> {
  if (options?.force) invalidateCache("draftInvoices");
  return cachedFetch("draftInvoices", fetchDraftInvoicesUncached);
}

export type TodayEstimate = {
  estimatedTotal: number;
  collectedToday: number;
  draftCountToday: number;
  /** Unsent drafts dated before today (shown under today) — computed live, never part of the cached estimate. */
  pastDueTotal?: number;
  pastDueCount?: number;
};

/**
 * The Drafts tab's "estimated amount for the day" plus how much of it has
 * been collected so far — computed and cached server-side (Redis) so the
 * estimate doesn't shrink as today's drafts get paid/sent. Always fetched
 * fresh (never cached client-side): it reflects payments recorded from
 * anywhere in the app, not just this tab.
 */
export async function fetchTodayEstimate(): Promise<TodayEstimate> {
  const response = await apiFetch(`${API_BASE_URL}/api/invoices/estimate/today`, { cache: "no-store" });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to fetch today's estimate (${response.status})`);
  }

  return response.json();
}

/**
 * Invoices from the last 30 days that aren't drafts — fetched all at once
 * (no pagination/lazy loading), for the Drafts tab's "Previous Transactions" view.
 */
export async function fetchRecentInvoices(): Promise<DraftInvoice[]> {
  const response = await apiFetch(`${API_BASE_URL}/api/invoices/recent`, { cache: "no-store" });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to fetch recent invoices (${response.status})`);
  }

  const data = await response.json();
  return data.invoices;
}

/** Posts just a list of items to the Telegram channel ("Items Only" mode) and keeps it as a backup list: no invoice is created. */
export async function sendItemsListToTelegram(payload: {
  date?: string;
  line_items: { item_id: string; description: string; quantity: number; unit: string }[];
}): Promise<{ list: BackupList }> {
  const response = await apiFetch(`${API_BASE_URL}/api/telegram/items-list`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to send items list (${response.status})`);
  }

  invalidateCache("backupLists");
  return response.json();
}

async function fetchBackupListsUncached(): Promise<{ lists: BackupList[]; missing: BackupMissingItem[] }> {
  const response = await apiFetch(`${API_BASE_URL}/api/backup-lists`);

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to fetch backup lists (${response.status})`);
  }

  const data = await response.json();
  return { lists: data.lists ?? [], missing: data.missing ?? [] };
}

/**
 * The backup lists not removed yet, newest first (with what was reported
 * and taken), and today's items quick invoices sent that no list had.
 */
export function fetchBackupLists(options?: { force?: boolean }): Promise<{ lists: BackupList[]; missing: BackupMissingItem[] }> {
  if (options?.force) invalidateCache("backupLists");
  return cachedFetch("backupLists", fetchBackupListsUncached);
}

/** Removes a backup list, deleting its Telegram message too when Telegram allows it. */
export async function deleteBackupList(id: string): Promise<{ deleted_from_telegram: boolean; telegram_error?: string }> {
  const response = await apiFetch(`${API_BASE_URL}/api/backup-lists/${encodeURIComponent(id)}`, { method: "DELETE" });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to remove backup list (${response.status})`);
  }

  invalidateCache("backupLists");
  return response.json();
}

export async function sendTelegramMessage(text: string) {
  const response = await apiFetch(`${API_BASE_URL}/api/telegram/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ text }),
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to send message (${response.status})`);
  }

  return response.json();
}

export async function replyToTelegramMessage(text: string, invoice_id: string) {
  const response = await apiFetch(`${API_BASE_URL}/api/telegram/messages/reply`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ text, invoice_id }),
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to reply to message (${response.status})`);
  }

  return response.json();
}

export type TelegramLogMessage = {
  message_id: number;
  chat_id: string;
  text: string;
  created_at: number;
  edited?: boolean;
};

/**
 * Messages sent through this app to the Telegram channel in the last week. There's no way for a bot to fetch a channel's full history, so
 * this list only ever covers messages this app itself sent.
 */
export async function fetchTelegramMessages(): Promise<TelegramLogMessage[]> {
  const response = await apiFetch(`${API_BASE_URL}/api/telegram/messages`);

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to fetch messages (${response.status})`);
  }

  const data = await response.json();
  return data.messages;
}

export async function editTelegramMessage(messageId: number, text: string) {
  const response = await apiFetch(`${API_BASE_URL}/api/telegram/messages/${messageId}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ text }),
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to edit message (${response.status})`);
  }

  return response.json();
}

/**
 * Removes a message from the history, and from the channel when Telegram
 * allows it — `deleted_from_telegram` is false (with `telegram_error`) when
 * the channel copy couldn't be deleted, e.g. it's older than 48 hours.
 */
export async function deleteTelegramMessage(
  messageId: number,
): Promise<{ ok: true; deleted_from_telegram: boolean; telegram_error?: string }> {
  const response = await apiFetch(`${API_BASE_URL}/api/telegram/messages/${messageId}`, {
    method: "DELETE",
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to delete message (${response.status})`);
  }

  return response.json();
}

export type ScheduledVisit = { customer_id: string; customer_name: string; day: string; scheduled_at: string };
export type VisitConfirmation =
  | "at_location"
  | "away_from_location"
  | "no_customer_location"
  | "location_not_checked"
  | "payment"
  | "delivery"
  | "return";
export type DoneVisit = ScheduledVisit & {
  visited_at: string;
  confirmation: VisitConfirmation;
  distance_m?: number;
  position?: { lat: number; lng: number; accuracy?: number };
};

/** Scheduled visits not done yet, and the current business day. */
export async function fetchVisits(): Promise<{ today: string; visits: ScheduledVisit[]; done: DoneVisit[] }> {
  const response = await apiFetch(`${API_BASE_URL}/api/visits`);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to load visits (${response.status})`);
  }
  return response.json();
}

export async function scheduleCustomerVisit(customerId: string, customerName: string, day: string): Promise<ScheduledVisit> {
  const result = await postJson<{ visit: ScheduledVisit }>(
    `${API_BASE_URL}/api/customers/${customerId}/visit`,
    "PUT",
    { day, customer_name: customerName },
    "Failed to schedule the visit",
  );
  return result.visit;
}

export function cancelCustomerVisit(customerId: string): Promise<{ ok: boolean }> {
  return postJson(`${API_BASE_URL}/api/customers/${customerId}/visit`, "DELETE", {}, "Failed to cancel the visit");
}

/** Marks a customer's visit done, confirmed by the phone's position, without it, or by a payment / delivery / return. */
export function markCustomerVisited(
  customerId: string,
  confirmation:
    | { method: "location"; position: { lat: number; lng: number; accuracy?: number } }
    | { method: "not_checked" | "payment" | "delivery" | "return" },
): Promise<{ visit: DoneVisit; can_save_location: boolean }> {
  return postJson(`${API_BASE_URL}/api/customers/${customerId}/visit/done`, "POST", confirmation, "Failed to mark the visit as done");
}

/** Saves a phone position as the customer's map location (on their address). */
/**
 * Saves a point as the customer's map location. `onlyIfMissing` (a customer
 * with none) is refused when the customer already has one, and fills an
 * address they don't have from the same point. `replace` overwrites the saved
 * location (sent with the server's required confirmation); the old link comes
 * back as `previous_link`.
 */
export function saveCustomerLocation(
  customerId: string,
  position: { lat: number; lng: number },
  options: { onlyIfMissing?: boolean; replace?: boolean } = {},
): Promise<{ location_link: string; previous_link?: string | null }> {
  return postJson(
    `${API_BASE_URL}/api/customers/${customerId}/location`,
    "POST",
    {
      ...position,
      ...(options.onlyIfMissing ? { only_if_missing: true } : {}),
      ...(options.replace ? { replace: true, confirm: "replace" } : {}),
    },
    "Failed to save the location",
  );
}

type DistrictAndStreet = { district: string; street: string };

/**
 * Set when the customer's written district differs from the map's official
 * district at their saved pin: what's written now, and the map's district and
 * street ("" for what the map doesn't know).
 */
export type AddressMismatch = { current: DistrictAndStreet; map: DistrictAndStreet };

export type CustomerLocationCheck = (
  | { status: "missing" }
  | { status: "same" | "different"; distance_m: number; location_link: string }
  | { status: "unreadable"; location_link: string }
  | { status: "not_compared"; location_link?: string }
) & { address?: AddressMismatch };

/**
 * Compares where the phone is now with the customer's saved map location,
 * and their district with the map's official one at that location (reads
 * only). Without a position, only the district is checked (`status: "not_compared"`).
 */
export function checkCustomerLocation(
  customerId: string,
  position?: { lat: number; lng: number; accuracy?: number },
): Promise<CustomerLocationCheck> {
  return postJson(`${API_BASE_URL}/api/customers/${customerId}/location/check`, "POST", position ?? {}, "Failed to check the location");
}

/**
 * Puts the map's district and street (read again on the server from the
 * customer's saved pin) in place of the written ones; city and map link stay.
 */
export function applyMapAddress(customerId: string): Promise<{ before: DistrictAndStreet; after: DistrictAndStreet }> {
  return postJson(`${API_BASE_URL}/api/customers/${customerId}/address/from-map`, "POST", {}, "Failed to update the address");
}

export type DailyReportDays = {
  today: string;
  previous: string;
  /** WhatsApp sending as set up in Settings: the template's name (null if none) and how many numbers. */
  whatsapp?: { template: string | null; recipients: number };
};

/** The current business day and the one before it (4am to 4am), as YYYY-MM-DD. */
export async function fetchDailyReportDays(): Promise<DailyReportDays> {
  const response = await apiFetch(`${API_BASE_URL}/api/reports/daily/days`);
  if (!response.ok) throw new Error(`Failed to load report days (${response.status})`);
  return response.json();
}

export type DailyReportWhatsAppSettings = {
  template: { name: string; language: string } | null;
  /** Digits only, international format (e.g. "966512345678"). */
  recipients: string[];
};
export type DailyReportTemplateOption = { id: string; name: string; language: string; status: string };

export async function fetchDailyReportWhatsAppSettings(force = false): Promise<{
  selected: DailyReportWhatsAppSettings;
  options: DailyReportTemplateOption[];
  maxRecipients: number;
}> {
  const response = await apiFetch(`${API_BASE_URL}/api/settings/daily-report-whatsapp${force ? "?refresh=1" : ""}`);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to load the daily report settings (${response.status})`);
  }
  return response.json();
}

export async function saveDailyReportWhatsAppSettings(settings: DailyReportWhatsAppSettings): Promise<DailyReportWhatsAppSettings> {
  const result = await postJson<{ selected: DailyReportWhatsAppSettings }>(
    `${API_BASE_URL}/api/settings/daily-report-whatsapp`,
    "PUT",
    settings,
    "Failed to save the daily report settings",
  );
  return result.selected;
}

/** Sends a business day's report on WhatsApp to the numbers chosen in Settings; one result per number. */
export async function sendDailyReport(day: string): Promise<{ phone: string; ok: boolean; error?: string }[]> {
  const result = await postJson<{ results: { phone: string; ok: boolean; error?: string }[] }>(
    `${API_BASE_URL}/api/reports/daily/send`,
    "POST",
    { day },
    "Failed to send the report",
  );
  return result.results;
}

/** URL for a business day's daily report PDF. Append `&download=1` to have it served as an attachment. */
export function dailyReportUrl(day: string) {
  return `${API_BASE_URL}/api/reports/daily?day=${encodeURIComponent(day)}`;
}

/** URL for the invoice's PDF. Append `?download=1` to have it served as an attachment. */
export function invoicePdfUrl(invoiceId: string): string {
  return `${API_BASE_URL}/api/invoices/${invoiceId}/pdf`;
}

export async function fetchInvoiceById(invoiceId: string): Promise<InvoiceDetail> {
  const response = await apiFetch(`${API_BASE_URL}/api/invoices/${invoiceId}`);

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to fetch invoice (${response.status})`);
  }

  const data = await response.json();
  return data.invoice;
}

/** An order's (invoice id or BK- id) preparation in the Telegram group: its status, who confirmed it, its shortages. */
export async function fetchOrderPreparation(orderId: string): Promise<OrderPreparation> {
  const response = await apiFetch(`${API_BASE_URL}/api/telegram/group/orders/${encodeURIComponent(orderId)}/preparation`);

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to fetch preparation (${response.status})`);
  }

  return response.json();
}

/**
 * Records that an order's item was set to what the preparers reported, after
 * that change was saved to the invoice — so it stops showing as short.
 */
export async function recordAppliedShortage(orderId: string, itemKey: string, quantity: number, unit: string): Promise<void> {
  const response = await apiFetch(`${API_BASE_URL}/api/telegram/group/orders/${encodeURIComponent(orderId)}/applied`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ item_key: itemKey, quantity, unit }),
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to record the change (${response.status})`);
  }
}

/** Several orders' preparation at once, by order id (for the drafts list and the Items tab). */
export async function fetchPreparationStatuses(
  orderIds: string[],
): Promise<Record<string, Omit<OrderPreparation, "order_id">>> {
  if (orderIds.length === 0) return {};
  const response = await apiFetch(`${API_BASE_URL}/api/telegram/group/preparation?ids=${orderIds.map(encodeURIComponent).join(",")}`);

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to fetch preparation statuses (${response.status})`);
  }

  const data = await response.json();
  return data.statuses ?? {};
}

export function invoiceCacheKey(invoiceId: string) {
  return `invoice:${invoiceId}`;
}

/**
 * Cached read of an invoice's details, shared across components and kept
 * warm across remounts (e.g. navigating away from Drafts and back) so the
 * expensive per-draft prefetch in DraftsPage doesn't refetch on every visit.
 * Callers that need post-mutation freshness should use fetchInvoiceById
 * directly, or invalidate `invoiceCacheKey(invoiceId)` first.
 */
export function fetchInvoiceByIdCached(invoiceId: string): Promise<InvoiceDetail> {
  return cachedFetch(invoiceCacheKey(invoiceId), () => fetchInvoiceById(invoiceId));
}

export type UpdateLineItemPayload = {
  item_id: string;
  description: string;
  quantity: number;
  rate: number;
  unit: string;
};

/**
 * Persists edited line items on an existing invoice. Must always include the
 * full current set of line items. `reason` is required by the backend when
 * the invoice is already sent (not a draft).
 */
export async function updateInvoiceLineItems(
  invoiceId: string,
  lineItems: UpdateLineItemPayload[],
  reason?: string,
): Promise<InvoiceDetail> {
  const response = await apiFetch(`${API_BASE_URL}/api/invoices/${invoiceId}/line-items`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ line_items: lineItems, ...(reason ? { reason } : {}) }),
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to update invoice line items (${response.status})`);
  }

  const data = await response.json();
  return data.invoice;
}

/** Reassigns an invoice to a different customer. `reason` is required by the backend when the invoice is already sent. */
export async function updateInvoiceCustomer(
  invoiceId: string,
  customerId: string,
  reason?: string,
): Promise<InvoiceDetail> {
  const response = await apiFetch(`${API_BASE_URL}/api/invoices/${invoiceId}/customer`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ customer_id: customerId, ...(reason ? { reason } : {}) }),
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to update invoice customer (${response.status})`);
  }

  const data = await response.json();
  return data.invoice;
}

export async function splitInvoiceToSelectedItems(
  invoiceId: string,
  selectedLineItemIds: string[],
  createNewDraft: boolean,
  /** YYYY-MM-DD day for the new draft; the server uses today when left out. */
  newDraftDate?: string,
): Promise<InvoiceDetail> {
  const response = await apiFetch(`${API_BASE_URL}/api/invoices/${invoiceId}/split`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      selected_line_item_ids: selectedLineItemIds,
      create_new_draft: createNewDraft,
      ...(newDraftDate ? { new_draft_date: newDraftDate } : {}),
    }),
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to split invoice (${response.status})`);
  }

  const data = await response.json();
  return data.invoice;
}

/**
 * Whether the payment/balance WhatsApp notification actually went out.
 * Exactly one of the two is meaningful per call, matching which branch the
 * backend took (invoice was a draft vs. already sent) — the other stays false.
 */
export type PaymentNotifiedResult = { balance: boolean; payment: boolean };

export async function recordInvoicePayment(
  invoiceId: string,
  amount: number,
  discount?: number,
  notify?: boolean,
  notifyContactIds?: string[],
): Promise<{ payment: { date?: string } & Record<string, unknown>; notified: PaymentNotifiedResult }> {
  const response = await apiFetch(`${API_BASE_URL}/api/invoices/${invoiceId}/payments`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      amount,
      ...(discount ? { discount } : {}),
      notify: !!notify,
      ...(notifyContactIds?.length ? { notify_contact_ids: notifyContactIds } : {}),
    }),
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to record payment (${response.status})`);
  }

  return response.json();
}

/** Marks a draft as sent. A `discount` is taken off the invoice's total first (Zoho's invoice-wide discount). */
export async function markInvoiceAsSent(
  invoiceId: string,
  notify?: boolean,
  /** Contact person ids to send to, or "all" for every contact of the customer. */
  notifyContactIds?: string[] | "all",
  discount?: number,
): Promise<{ invoice: InvoiceDetail; notified: boolean }> {
  const response = await apiFetch(`${API_BASE_URL}/api/invoices/${invoiceId}/status/sent`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      notify: !!notify,
      ...(notifyContactIds === "all" || notifyContactIds?.length ? { notify_contact_ids: notifyContactIds } : {}),
      ...(discount ? { discount } : {}),
    }),
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to mark invoice as sent (${response.status})`);
  }

  return response.json();
}

/** Voids an invoice. Zoho refuses ones with payments or credits still applied; its reason comes back as the error. */
export async function voidInvoice(invoiceId: string): Promise<{ invoice: InvoiceDetail }> {
  const response = await apiFetch(`${API_BASE_URL}/api/invoices/${invoiceId}/status/void`, { method: "POST" });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to void invoice (${response.status})`);
  }

  // A voided draft leaves the drafts list, and the cached copy of this invoice is stale.
  invalidateCache(invoiceCacheKey(invoiceId));
  invalidateCache("draftInvoices");
  return response.json();
}

/**
 * Re-sends just the WhatsApp notification for an invoice — never repeats
 * the payment or status change that triggered it the first time, so it's
 * safe to retry after a failed notification without side effects.
 */
export async function resendInvoiceNotification(
  invoiceId: string,
  payload: { kind: "sent" } | { kind: "payment"; amount: number; date?: string },
  /** Contact person ids to send to; "all" (invoice messages only) for every contact of the customer. */
  notifyContactIds?: string[] | "all",
): Promise<{ notified: boolean }> {
  const response = await apiFetch(`${API_BASE_URL}/api/invoices/${invoiceId}/notify`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      ...payload,
      ...(notifyContactIds === "all" || notifyContactIds?.length ? { notify_contact_ids: notifyContactIds } : {}),
    }),
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to resend notification (${response.status})`);
  }

  return response.json();
}

/** `reason` is required by the backend when the invoice is already sent (not a draft). */
export async function updateInvoiceDate(invoiceId: string, date: string, reason?: string) {
  const response = await apiFetch(`${API_BASE_URL}/api/invoices/${invoiceId}/date`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ date, ...(reason ? { reason } : {}) }),
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to update invoice date (${response.status})`);
  }

  return response.json();
}

async function fetchDraftLineItemsUncached(): Promise<DraftLineItemSummary[]> {
  const response = await apiFetch(`${API_BASE_URL}/api/draftitems`);

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to fetch draft items (${response.status})`);
  }

  const data = await response.json();
  return data.items;
}

export function fetchDraftLineItems(options?: { force?: boolean }): Promise<DraftLineItemSummary[]> {
  if (options?.force) invalidateCache("draftLineItems");
  return cachedFetch("draftLineItems", fetchDraftLineItemsUncached);
}

export async function fetchZohoUsage(): Promise<{ date: string; count: number }> {
  const response = await apiFetch(`${API_BASE_URL}/api/zoho-usage`);

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to fetch Zoho usage (${response.status})`);
  }

  return response.json();
}

export async function resendInvoiceTelegramMessage(invoiceId: string, date?: string) {
  const response = await apiFetch(`${API_BASE_URL}/api/invoices/${invoiceId}/telegram/resend`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(date ? { date } : {}),
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to resend invoice (${response.status})`);
  }

  return response.json();
}
export type WhatsAppChatPreview = { text: string; timestamp: number; direction: "in" | "out" };

/** One row of the WhatsApp contact list: a customer's phone, or any other number with stored history. */
export type WhatsAppChat = {
  phone: string;
  name: string;
  /** "whatsapp": not a Zoho customer — `name` is the one they set on their WhatsApp profile. */
  name_source?: "whatsapp";
  customer_id?: string;
  /** The customer's name when `name` is a person under that customer — shown second, after the person's name. */
  customer_name?: string;
  /** Saved in the app's contact list: given a name, or linked to a customer. */
  saved?: "name" | "customer";
  /** From the customer's address, for filtering the list by city / district. */
  city?: string;
  district?: string;
  last_message?: WhatsAppChatPreview;
};

export type WhatsAppMessage = {
  id: string;
  direction: "in" | "out";
  timestamp: number;
  type: string;
  text: string;
  status?: string;
  /** WhatsApp's reason, on a failed message. */
  error?: string;
  reaction?: string;
  /** A template that failed or was never delivered, and can be sent again. */
  can_retry?: boolean;
  /** Set on image / voice / video / document messages; load with fetchWhatsAppMedia. */
  media?: { mime_type?: string; filename?: string; voice?: boolean };
  /** Id of the message this one replies to (quoted above it). */
  reply_to?: string;
  /** Template messages: the template's own wording with the sent values filled in, as the recipient sees it. */
  template?: SentWhatsAppTemplate;
  /** A voice note's transcript, once someone has asked for it (the Transcribe button). */
  transcript?: VoiceNoteTranscript;
};

/** What ElevenLabs heard in a voice note. "no_speech": nothing understandable (silence, noise, only sounds). */
export type VoiceNoteTranscript = {
  status: "ok" | "no_speech";
  text: string;
  /** Language it was transcribed in (ISO 639, e.g. "am" / "amh"). */
  language?: string;
  /** The customer's language it was told to expect, if the number is a customer's. */
  requested_language?: string;
  transcribed_at: number;
};

/** A sent template, rendered from its definition: header (text or a file), body, footer and buttons. */
export type SentWhatsAppTemplate = {
  header?: string;
  header_media?: { kind: "document" | "image" | "video"; filename?: string };
  body: string;
  footer?: string;
  buttons?: { type: string; text: string; url?: string }[];
};

/** A conversation's stored history, oldest first, and whether a free-form reply is allowed right now. */
export type WhatsAppConversation = {
  messages: WhatsAppMessage[];
  can_reply: boolean;
  reply_window_expires_at?: number;
};

export async function fetchWhatsAppChats(): Promise<WhatsAppChat[]> {
  const response = await apiFetch(`${API_BASE_URL}/api/whatsapp/chats`);

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to load chats (${response.status})`);
  }

  const data = await response.json();
  return data.chats;
}

/**
 * Saves a number (one that isn't a customer's own phone) to the app's
 * contact list: `{ name }` names it, `{ customer_id }` links it to a
 * customer. Resolves to its updated chat-list entry.
 */
export async function saveWhatsAppContact(
  phone: string,
  contact: { name: string } | { customer_id: string; name?: string },
): Promise<WhatsAppChat> {
  const response = await apiFetch(`${API_BASE_URL}/api/whatsapp/chats/${encodeURIComponent(phone)}/contact`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(contact),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error ?? `Failed to save contact (${response.status})`);
  return body.chat;
}

/** Whether a number is already one of this customer's contact persons, and under what name. */
export async function lookupWhatsAppContact(
  phone: string,
  customerId: string,
): Promise<{ customer_name: string; contact: { contact_person_id: string; name: string | null } | null }> {
  const response = await apiFetch(
    `${API_BASE_URL}/api/whatsapp/chats/${encodeURIComponent(phone)}/contact/lookup?customer_id=${encodeURIComponent(customerId)}`,
  );
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error ?? `Failed to look up contact (${response.status})`);
  return body;
}

/** Removes a number's saved name / customer link. */
export async function removeWhatsAppContact(phone: string): Promise<void> {
  const response = await apiFetch(`${API_BASE_URL}/api/whatsapp/chats/${encodeURIComponent(phone)}/contact`, { method: "DELETE" });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to remove contact (${response.status})`);
  }
}

export async function fetchWhatsAppConversation(phone: string): Promise<WhatsAppConversation> {
  const response = await apiFetch(`${API_BASE_URL}/api/whatsapp/chats/${encodeURIComponent(phone)}/messages`);

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to load conversation (${response.status})`);
  }

  return response.json();
}

/** Sends a free-text reply (quoting `replyTo`, if given); resolves to the updated conversation. */
export async function sendWhatsAppChatMessage(phone: string, text: string, replyTo?: string): Promise<WhatsAppConversation> {
  const response = await apiFetch(`${API_BASE_URL}/api/whatsapp/chats/${encodeURIComponent(phone)}/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ text, ...(replyTo && { reply_to: replyTo }) }),
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to send message (${response.status})`);
  }

  return response.json();
}

/**
 * Sends a failed / undelivered template message again. Resolves to the
 * updated conversation; if this attempt fails too, throws with WhatsApp's
 * reason and the conversation (which shows the new failed attempt) attached.
 */
/** A WhatsApp template that failed to send and can be resent (see the WhatsApp tab's failed-messages prompt). */
export type FailedWhatsAppMessage = { phone: string; id: string; summary: string; error: string | null; timestamp: number };

/** Template messages that failed in the last 7 days and can be resent. */
export async function fetchFailedWhatsAppMessages(): Promise<FailedWhatsAppMessage[]> {
  const response = await apiFetch(`${API_BASE_URL}/api/whatsapp/failed`);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error ?? `Failed to load failed messages (${response.status})`);
  return body.messages ?? [];
}

/**
 * Resends the given failed messages. Each is only ever resent once: one
 * already resent elsewhere is skipped. `failed` lists the ones WhatsApp
 * refused again, with its reason.
 */
/**
 * Forgets failed messages for good: they leave the failed list and can't be
 * resent (from the prompt or the chat). Only the messages passed are ignored.
 * The server refuses without the explicit confirmation sent here. Can't be undone.
 */
export async function ignoreFailedWhatsAppMessages(
  messages: { phone: string; id: string }[],
): Promise<{ ignored: number; skipped: number }> {
  return postJson<{ ignored: number; skipped: number }>(
    `${API_BASE_URL}/api/whatsapp/failed/ignore`,
    "POST",
    { messages: messages.map(({ phone, id }) => ({ phone, id })), confirm: "ignore" },
    "Failed to ignore the messages",
  );
}

export async function resendFailedWhatsAppMessages(
  messages: { phone: string; id: string }[],
): Promise<{ sent: number; skipped: number; failed: { phone: string; id: string; error: string }[] }> {
  const response = await apiFetch(`${API_BASE_URL}/api/whatsapp/failed/resend`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messages: messages.map(({ phone, id }) => ({ phone, id })) }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error ?? `Failed to resend messages (${response.status})`);
  return body;
}

export async function retryWhatsAppMessage(phone: string, messageId: string): Promise<WhatsAppConversation> {
  const response = await apiFetch(
    `${API_BASE_URL}/api/whatsapp/chats/${encodeURIComponent(phone)}/messages/${encodeURIComponent(messageId)}/retry`,
    { method: "POST" },
  );

  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error ?? `Failed to send again (${response.status})`) as Error & {
      conversation?: WhatsAppConversation;
    };
    if (Array.isArray(body.messages)) error.conversation = body;
    throw error;
  }

  return body;
}

export type WhatsAppTemplateButton = { type: string; text: string; url?: string; phone_number?: string };

export type WhatsAppTemplateComponent = {
  type: "HEADER" | "BODY" | "FOOTER" | "BUTTONS";
  format?: string;
  text?: string;
  buttons?: WhatsAppTemplateButton[];
  /** Meta's example values (body_text, header_text, body_text_named_params, …). */
  example?: Record<string, unknown>;
};

/** A message template on the WhatsApp Business Account, as Meta reports it. */
export type WhatsAppTemplate = {
  id: string;
  name: string;
  language: string;
  /** APPROVED, PENDING, REJECTED, PAUSED, DISABLED, … — only APPROVED can be sent. */
  status: string;
  category: string;
  components: WhatsAppTemplateComponent[];
  rejected_reason?: string;
};

export type NewWhatsAppTemplate = {
  name: string;
  language: string;
  category: "UTILITY" | "MARKETING";
  /** TEXT (default) or a file sent with each message. */
  header_format?: WhatsAppTemplateHeaderFormat;
  header?: string;
  /** File headers: the sample file's handle, from uploadWhatsAppTemplateSample. */
  header_handle?: string;
  header_example?: string;
  body: string;
  body_examples?: string[];
  footer?: string;
  buttons?: (
    | { type: "QUICK_REPLY"; text: string }
    | { type: "URL"; text: string; url: string }
    | { type: "PHONE_NUMBER"; text: string; phone_number: string }
  )[];
};

/** Values for a template's variables, keyed by placeholder ("1", "2", …); `buttons` is keyed by button index. */
export type WhatsAppTemplateHeaderFormat = "TEXT" | "IMAGE" | "VIDEO" | "DOCUMENT";

export type WhatsAppTemplateValues = {
  header?: Record<string, string>;
  /** File headers: the file to send, from uploadWhatsAppTemplateMedia. */
  header_media?: { id: string; filename?: string };
  body?: Record<string, string>;
  buttons?: Record<string, string>;
};

export async function fetchWhatsAppTemplates(force = false): Promise<WhatsAppTemplate[]> {
  const response = await apiFetch(`${API_BASE_URL}/api/whatsapp/templates${force ? "?refresh=1" : ""}`);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to load templates (${response.status})`);
  }
  const data = await response.json();
  return data.templates;
}

/** Submits a new template for WhatsApp's review; resolves to its initial status (usually PENDING). */
export async function createWhatsAppTemplate(template: NewWhatsAppTemplate): Promise<{ id: string; status: string }> {
  const response = await apiFetch(`${API_BASE_URL}/api/whatsapp/templates`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(template),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to create template (${response.status})`);
  }
  return response.json();
}

/** Deletes a template from the WhatsApp Business Account (just this language of it). */
export async function deleteWhatsAppTemplate(id: string): Promise<void> {
  const response = await apiFetch(`${API_BASE_URL}/api/whatsapp/templates/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to delete template (${response.status})`);
  }
}

/** Posts a file's raw bytes to a backend upload endpoint (same as sendWhatsAppMedia does). */
async function uploadRaw(url: string, file: File) {
  const response = await apiFetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "X-File-Type": file.type || "application/octet-stream",
      "X-File-Name": encodeURIComponent(file.name),
    },
    body: file,
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error ?? (response.status === 413 ? "File is too large" : `Upload failed (${response.status})`));
  return body;
}

/** Uploads the sample file a new template's file header needs for WhatsApp's review; resolves to its handle. */
export async function uploadWhatsAppTemplateSample(format: WhatsAppTemplateHeaderFormat, file: File): Promise<string> {
  const body = await uploadRaw(`${API_BASE_URL}/api/whatsapp/templates/sample?format=${format}`, file);
  return body.handle;
}

/** Uploads the file to send in a template's file header. */
export async function uploadWhatsAppTemplateMedia(file: File): Promise<{ id: string; filename: string }> {
  return uploadRaw(`${API_BASE_URL}/api/whatsapp/templates/media`, file);
}

/**
 * Sends an approved template to a contact (allowed any time, unlike
 * free-text replies). Resolves to the updated conversation; if WhatsApp
 * rejects it, throws with the reason and the conversation attached.
 */
export async function sendWhatsAppTemplateMessage(
  phone: string,
  template: { name: string; language: string },
  values: WhatsAppTemplateValues,
): Promise<WhatsAppConversation> {
  const response = await apiFetch(`${API_BASE_URL}/api/whatsapp/chats/${encodeURIComponent(phone)}/templates`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: template.name, language: template.language, values }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error ?? `Failed to send template (${response.status})`) as Error & {
      conversation?: WhatsAppConversation;
    };
    if (Array.isArray(body.messages)) error.conversation = body;
    throw error;
  }
  return body;
}

/** Largest file the backend accepts (WhatsApp's limit for audio and video). */
export const MAX_WHATSAPP_UPLOAD_BYTES = 16 * 1024 * 1024;

/**
 * Sends a file as a WhatsApp reply: images and video show inline, an
 * Ogg/Opus recording with `voice` shows as a voice note, anything else goes
 * as a document. Resolves to the updated conversation.
 */
export async function sendWhatsAppMedia(
  phone: string,
  file: Blob,
  options: { filename: string; caption?: string; voice?: boolean; replyTo?: string },
): Promise<WhatsAppConversation> {
  const params = new URLSearchParams();
  if (options.replyTo) params.set("reply_to", options.replyTo);
  if (options.caption) params.set("caption", options.caption);
  if (options.voice) params.set("voice", "1");
  const query = params.toString();
  const response = await apiFetch(
    `${API_BASE_URL}/api/whatsapp/chats/${encodeURIComponent(phone)}/media${query ? `?${query}` : ""}`,
    {
      method: "POST",
      headers: {
        // Raw bytes, so the backend's JSON parser never touches the file.
        "Content-Type": "application/octet-stream",
        "X-File-Type": file.type || "application/octet-stream",
        "X-File-Name": encodeURIComponent(options.filename),
      },
      body: file,
    },
  );

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? (response.status === 413 ? "File is too large" : `Failed to send file (${response.status})`));
  }

  return response.json();
}

/** Downloads a message's image / voice note / file (through the backend, which fetches it from WhatsApp). */
export async function fetchWhatsAppMedia(phone: string, messageId: string): Promise<Blob> {
  const response = await apiFetch(
    `${API_BASE_URL}/api/whatsapp/chats/${encodeURIComponent(phone)}/messages/${encodeURIComponent(messageId)}/media`,
  );

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to load media (${response.status})`);
  }

  return response.blob();
}

/** Unread inbound WhatsApp messages (since each chat was last opened in the app): the total, and per chat phone. */
export type WhatsAppUnread = { total: number; chats: Record<string, number> };

export async function fetchWhatsAppUnread(): Promise<WhatsAppUnread> {
  const response = await apiFetch(`${API_BASE_URL}/api/whatsapp/unread`);
  if (!response.ok) throw new Error(`Failed to load unread messages (${response.status})`);
  return response.json();
}

/** Marks a chat as read in the app (on every device). */
/** Transcribes a voice note (ElevenLabs, once per voice note — asking again returns the saved transcript). */
export async function transcribeWhatsAppVoiceNote(phone: string, messageId: string): Promise<VoiceNoteTranscript> {
  const response = await apiFetch(
    `${API_BASE_URL}/api/whatsapp/chats/${encodeURIComponent(phone)}/messages/${encodeURIComponent(messageId)}/transcribe`,
    { method: "POST" },
  );
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error ?? `Failed to transcribe (${response.status})`);
  return body.transcript;
}

export async function markWhatsAppChatRead(phone: string): Promise<void> {
  const response = await apiFetch(`${API_BASE_URL}/api/whatsapp/chats/${encodeURIComponent(phone)}/read`, { method: "POST" });
  if (!response.ok) throw new Error(`Failed to mark chat as read (${response.status})`);
}

/** An invoice item as offered for return ("Return Invoice" = a Zoho credit note). */
export type ReturnableItem = {
  item_id: string;
  name: string;
  description: string;
  unit: string;
  /** Price credited per unit (after the invoice's discounts). */
  rate: number;
  invoiced: number;
  returned: number;
  returnable: number;
};

export type InvoiceReturnSummary = {
  invoice_id: string;
  invoice_number: string;
  customer_name: string;
  items: ReturnableItem[];
  returns: { creditnote_id: string; creditnote_number: string; date: string; status: string; total: number }[];
};

export type CreatedInvoiceReturn = {
  creditnote_id: string;
  creditnote_number: string;
  total: number;
  /** Credit taken off this invoice's unpaid balance. */
  applied_to_invoice: number;
  /** The rest, taken off the customer's other unpaid invoices (oldest first). */
  applied_to_other_invoices: { invoice_id: string; invoice_number: string; amount: number }[];
  /** Anything beyond what the customer owes, kept as credit on their account. */
  left_as_credit: number;
  warnings: string[];
};

/** The returns made from an invoice (cheap: no Zoho calls when there are none). */
export async function fetchInvoiceReturnList(invoiceId: string): Promise<InvoiceReturnSummary["returns"]> {
  const response = await apiFetch(`${API_BASE_URL}/api/invoices/${invoiceId}/returns/list`);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to load returns (${response.status})`);
  }
  return (await response.json()).returns;
}

/** URL for a return's "Return Notice" PDF. Append `?download=1` to have it served as an attachment. */
export function returnNoticePdfUrl(invoiceId: string, creditNoteId: string): string {
  return `${API_BASE_URL}/api/invoices/${invoiceId}/returns/${creditNoteId}/pdf`;
}

export async function fetchInvoiceReturns(invoiceId: string): Promise<InvoiceReturnSummary> {
  const response = await apiFetch(`${API_BASE_URL}/api/invoices/${invoiceId}/returns`);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to load returnable items (${response.status})`);
  }
  return response.json();
}

export async function createInvoiceReturn(
  invoiceId: string,
  items: { item_id: string; quantity: number }[],
  reason?: string,
): Promise<CreatedInvoiceReturn> {
  const response = await apiFetch(`${API_BASE_URL}/api/invoices/${invoiceId}/returns`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ items, ...(reason?.trim() ? { reason: reason.trim() } : {}) }),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to create the return (${response.status})`);
  }
  return response.json();
}

/** The automatic WhatsApp notifications whose template can be chosen in Settings. */
export type NotificationKind = "payment" | "balance" | "return" | "payment_correction" | "payment_deletion";
export type NotificationLanguage = "am" | "ar" | "en";

/** A template is identified by its name plus the language it was registered in. */
export type TemplateRef = { name: string; language: string };

export type NotificationTemplateSlots = Record<NotificationKind, Partial<Record<NotificationLanguage, TemplateRef>>>;

export type NotificationTemplateSettings = {
  /** What's been chosen in Settings; an empty slot uses `defaults`. */
  selected: NotificationTemplateSlots;
  /** The server's env-configured templates. */
  defaults: NotificationTemplateSlots;
  /** Approved templates whose variables fit each notification. */
  options: Record<NotificationKind, WhatsAppTemplate[]>;
};

export async function fetchNotificationTemplateSettings(force = false): Promise<NotificationTemplateSettings> {
  const response = await apiFetch(`${API_BASE_URL}/api/settings/notification-templates${force ? "?refresh=1" : ""}`);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to load template settings (${response.status})`);
  }
  return response.json();
}

/** Saves the chosen templates; leave a slot out to use the default. */
export async function saveNotificationTemplateSettings(
  selected: NotificationTemplateSlots,
): Promise<NotificationTemplateSlots> {
  const response = await apiFetch(`${API_BASE_URL}/api/settings/notification-templates`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(selected),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to save template settings (${response.status})`);
  }
  const data = await response.json();
  return data.selected;
}

export type ItemCategorySettings = {
  /** Category names in the order the Items tab lists them, highest priority first. */
  order: string[];
  /** Every category in the item catalog. */
  categories: string[];
  /** "invoice" when Zoho Inventory couldn't be reached, so there are no categories. */
  source?: "inventory" | "invoice";
};

async function fetchItemCategorySettingsUncached(refresh = false): Promise<ItemCategorySettings> {
  const response = await apiFetch(`${API_BASE_URL}/api/settings/item-categories${refresh ? "?refresh=1" : ""}`);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to load item categories (${response.status})`);
  }
  return response.json();
}

export function fetchItemCategorySettings(options?: { force?: boolean }): Promise<ItemCategorySettings> {
  if (options?.force) invalidateCache("itemCategories");
  return cachedFetch("itemCategories", () => fetchItemCategorySettingsUncached(options?.force));
}

/** Saves the Items tab's category order, highest priority first. */
export async function saveItemCategoryOrder(order: string[]): Promise<string[]> {
  const response = await apiFetch(`${API_BASE_URL}/api/settings/item-categories`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ order }),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to save category order (${response.status})`);
  }
  const data = await response.json();
  updateCachedValue<ItemCategorySettings>("itemCategories", (settings) => ({ ...settings, order: data.order }));
  return data.order;
}

export type TransactionType = "invoices" | "payments" | "returns";

export type InvoiceTransaction = { invoice_id: string; invoice_number: string; date: string; status: string; total: number; balance: number };
export type PaymentTransaction = {
  payment_id: string;
  payment_number?: string;
  date: string;
  amount: number;
  payment_mode?: string;
  invoice_numbers?: string;
};
export type ReturnTransaction = {
  creditnote_id: string;
  creditnote_number: string;
  date: string;
  status: string;
  total: number;
  invoice_number?: string;
  invoice_id?: string;
  /** Made in the app, so its return notice PDF exists. */
  has_notice: boolean;
};

export type CustomerTransactions =
  | { type: "invoices"; from: string; to: string; items: InvoiceTransaction[]; totals: { count: number; total: number; balance: number } }
  | { type: "payments"; from: string; to: string; items: PaymentTransaction[]; totals: { count: number; amount: number } }
  | { type: "returns"; from: string; to: string; items: ReturnTransaction[]; totals: { count: number; total: number } };

/** The customer's invoices, payments or returns dated from–to (inclusive), with the period's totals. */
export async function fetchCustomerTransactions(customerId: string, type: TransactionType, from: string, to: string): Promise<CustomerTransactions> {
  const query = new URLSearchParams({ type, from, to }).toString();
  const response = await apiFetch(`${API_BASE_URL}/api/customers/${customerId}/transactions?${query}`, { cache: "no-store" });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to load transactions (${response.status})`);
  }
  return response.json();
}

/** How long new invoices have before Zoho marks them overdue. */
export type InvoiceDueSetting = { period: "month" } | { period: "days"; days: number };

export async function fetchInvoiceDueSetting(): Promise<{ selected: InvoiceDueSetting; maxDays: number }> {
  const response = await apiFetch(`${API_BASE_URL}/api/settings/invoice-due`, { cache: "no-store" });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to load the overdue period (${response.status})`);
  }
  return response.json();
}

export async function saveInvoiceDueSetting(setting: InvoiceDueSetting): Promise<InvoiceDueSetting> {
  const result = await postJson<{ selected: InvoiceDueSetting }>(
    `${API_BASE_URL}/api/settings/invoice-due`,
    "PUT",
    setting,
    "Failed to save the overdue period",
  );
  return result.selected;
}

/**
 * Street, district and city in English for a point (OpenStreetMap, through
 * the backend); empty when unknown. `official_district` is the map's official
 * district name there (its district boundaries), the one customers' districts follow.
 */
export async function reverseGeocode(
  lat: number,
  lng: number,
): Promise<{ street: string; district: string; city: string; display: string; official_district?: string }> {
  const query = new URLSearchParams({ lat: String(lat), lng: String(lng) }).toString();
  const response = await apiFetch(`${API_BASE_URL}/api/geocode/reverse?${query}`);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to look up the address (${response.status})`);
  }
  return response.json();
}

/** The general items: catalog items whose unit can be changed on each invoice line (chosen in Settings). */
export type GeneralItemsWhatsAppSettings = {
  template: { name: string; language: string } | null;
  /** Digits only, international format (e.g. "966512345678"). */
  recipient: string | null;
};
/** A template whose body has exactly {{1}} invoice number, {{2}} and {{3}} items, {{4}} day. */
export type GeneralItemsTemplateOption = { id: string; name: string; language: string; status: string };

export async function fetchGeneralItemsWhatsAppSettings(force = false): Promise<{
  selected: GeneralItemsWhatsAppSettings;
  options: GeneralItemsTemplateOption[];
}> {
  const response = await apiFetch(`${API_BASE_URL}/api/settings/general-items-whatsapp${force ? "?refresh=1" : ""}`);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to load the general items WhatsApp settings (${response.status})`);
  }
  return response.json();
}

export async function saveGeneralItemsWhatsAppSettings(settings: GeneralItemsWhatsAppSettings): Promise<GeneralItemsWhatsAppSettings> {
  const result = await postJson<{ selected: GeneralItemsWhatsAppSettings }>(
    `${API_BASE_URL}/api/settings/general-items-whatsapp`,
    "PUT",
    settings,
    "Failed to save the general items WhatsApp settings",
  );
  return result.selected;
}

export async function fetchGeneralItemIds(): Promise<{ item_ids: string[]; max: number }> {
  const response = await apiFetch(`${API_BASE_URL}/api/settings/general-items`, { cache: "no-store" });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to load the general items (${response.status})`);
  }
  return response.json();
}

export async function saveGeneralItemIds(itemIds: string[]): Promise<string[]> {
  const result = await postJson<{ item_ids: string[] }>(`${API_BASE_URL}/api/settings/general-items`, "PUT", { item_ids: itemIds }, "Failed to save the general items");
  return result.item_ids;
}

/** One number an invoice was sent to on WhatsApp, with its message's latest status. */
export type InvoiceWhatsAppSend = {
  phone: string;
  contactPersonId: string;
  name: string;
  status: "sent" | "delivered" | "read" | "failed";
  error?: string;
  sentAt: string;
};

/** Who an invoice was sent to on WhatsApp, and how far each message got. */
export async function fetchInvoiceWhatsAppSends(invoiceId: string): Promise<InvoiceWhatsAppSend[]> {
  const response = await apiFetch(`${API_BASE_URL}/api/invoices/${invoiceId}/whatsapp-sends`, { cache: "no-store" });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to load the WhatsApp sends (${response.status})`);
  }
  const data = await response.json();
  return data.sends ?? [];
}

/** Whether marking an invoice as sent asks before sending it on WhatsApp (default: sends to every contact). */
export type InvoiceSentNotifySetting = { askBeforeSending: boolean };

export async function fetchInvoiceSentNotifySetting(): Promise<InvoiceSentNotifySetting> {
  const response = await apiFetch(`${API_BASE_URL}/api/settings/invoice-sent-notify`, { cache: "no-store" });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Failed to load the WhatsApp setting (${response.status})`);
  }
  return response.json();
}

export async function saveInvoiceSentNotifySetting(setting: InvoiceSentNotifySetting): Promise<InvoiceSentNotifySetting> {
  return postJson<InvoiceSentNotifySetting>(
    `${API_BASE_URL}/api/settings/invoice-sent-notify`,
    "PUT",
    setting,
    "Failed to save the WhatsApp setting",
  );
}

async function jsonOrThrow<T>(response: Response, fallback: string): Promise<T> {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error ?? (response.status === 413 ? "The receipt is too large" : `${fallback} (${response.status})`));
  return body as T;
}

/** Expenses of the last `days` days, newest first. */
export async function fetchExpenses(days = 30): Promise<Expense[]> {
  const response = await apiFetch(`${API_BASE_URL}/api/expenses?days=${days}`);
  return (await jsonOrThrow<{ expenses: Expense[] }>(response, "Failed to fetch expenses")).expenses;
}

/** The expense types to choose from (cached for the page's life; `force` re-reads Zoho). */
export function fetchExpenseCategories(options?: { force?: boolean }): Promise<ExpenseCategory[]> {
  if (options?.force) invalidateCache("expense-categories");
  return cachedFetch("expense-categories", async () => {
    const response = await apiFetch(`${API_BASE_URL}/api/expenses/categories${options?.force ? "?refresh=1" : ""}`);
    return (await jsonOrThrow<{ categories: ExpenseCategory[] }>(response, "Failed to fetch expense types")).categories;
  });
}

/** Records an expense (dated today) with its receipt; nothing is saved if the receipt doesn't upload. */
export async function createExpense(input: { amount: number; account_id: string; description?: string }, receipt: Blob): Promise<Expense> {
  const query = new URLSearchParams({ amount: String(input.amount), account_id: input.account_id });
  if (input.description) query.set("description", input.description);
  const response = await apiFetch(`${API_BASE_URL}/api/expenses?${query}`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream", "X-File-Type": receipt.type || "image/jpeg" },
    body: receipt,
  });
  return (await jsonOrThrow<{ expense: Expense }>(response, "Failed to record the expense")).expense;
}

export async function updateExpense(expenseId: string, input: { amount: number; account_id: string; description?: string }): Promise<Expense> {
  const response = await apiFetch(`${API_BASE_URL}/api/expenses/${encodeURIComponent(expenseId)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return (await jsonOrThrow<{ expense: Expense }>(response, "Failed to update the expense")).expense;
}

/** Replaces an expense's receipt. */
export async function replaceExpenseReceipt(expenseId: string, receipt: Blob): Promise<void> {
  const response = await apiFetch(`${API_BASE_URL}/api/expenses/${encodeURIComponent(expenseId)}/receipt`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream", "X-File-Type": receipt.type || "image/jpeg" },
    body: receipt,
  });
  await jsonOrThrow(response, "Failed to upload the receipt");
}

/** Deletes an expense for good (the server wants the explicit confirmation too). */
export async function deleteExpense(expenseId: string): Promise<void> {
  const response = await apiFetch(`${API_BASE_URL}/api/expenses/${encodeURIComponent(expenseId)}`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ confirm: "delete" }),
  });
  await jsonOrThrow(response, "Failed to delete the expense");
}

/** The expense's receipt file. */
export async function fetchExpenseReceipt(expenseId: string): Promise<Blob> {
  const response = await apiFetch(`${API_BASE_URL}/api/expenses/${encodeURIComponent(expenseId)}/receipt`);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? "Couldn't load the receipt");
  }
  return response.blob();
}
