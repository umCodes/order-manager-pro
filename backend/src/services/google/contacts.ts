import { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN } from "../../constants/env.js";

/**
 * Copies contacts the app adds into the owner's Google Contacts, named
 * "Contact person - Customer", so a customer's number shows up by name on
 * the owner's phone. Add-only: edits and deletes in the app are not mirrored,
 * and nothing in Google is ever changed or removed.
 *
 * Best-effort by design: it never throws and never holds up the request that
 * triggered it, so a Google outage or a revoked token can't stop a customer
 * or contact from being saved in Zoho. Failures are only logged.
 */

/** A contact to copy. Missing phone or customer name: nothing is added. */
export type GoogleContactInput = { personName?: string | undefined; customerName: string; phone?: string | undefined };

let cachedToken: { value: string; expiresAt: number } | undefined;

export function isGoogleContactsEnabled() {
    return Boolean(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET && GOOGLE_REFRESH_TOKEN);
}

async function getAccessToken(): Promise<string> {
    if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.value;

    const response = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            client_id: GOOGLE_CLIENT_ID!,
            client_secret: GOOGLE_CLIENT_SECRET!,
            refresh_token: GOOGLE_REFRESH_TOKEN!,
            grant_type: "refresh_token",
        }),
    });
    const data: any = await response.json();
    if (!response.ok || !data.access_token) {
        throw new Error(`Google token refresh failed: ${data.error_description || data.error || response.status}`);
    }
    cachedToken = { value: data.access_token, expiresAt: Date.now() + Number(data.expires_in ?? 3600) * 1000 };
    return cachedToken.value;
}

/** "Ahmed - Al Noor Trading"; just the customer's name when the person has none, or it's the same. */
export function googleContactName(personName: string | undefined, customerName: string) {
    const person = (personName ?? "").trim();
    const customer = customerName.trim();
    if (!person || person.toLowerCase() === customer.toLowerCase()) return customer;
    return `${person} - ${customer}`;
}

/** Creates one Google contact. Resolves either way; see the note at the top. */
export async function addGoogleContact(input: GoogleContactInput) {
    if (!isGoogleContactsEnabled()) return;
    const phone = input.phone?.trim();
    const customerName = input.customerName?.trim();
    if (!phone || !customerName) return;

    const displayName = googleContactName(input.personName, customerName);
    try {
        const token = await getAccessToken();
        const response = await fetch("https://people.googleapis.com/v1/people:createContact?personFields=names", {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify({
                // The whole "Person - Customer" string goes in givenName so
                // Google shows it exactly like that, with no reordering.
                names: [{ givenName: displayName }],
                phoneNumbers: [{ value: phone, type: "mobile" }],
                organizations: [{ name: customerName }],
            }),
        });
        if (!response.ok) {
            const body = await response.text();
            throw new Error(`HTTP ${response.status}: ${body.slice(0, 300)}`);
        }
        console.log(`Google Contacts: added "${displayName}"`);
    } catch (error) {
        console.error(`Google Contacts: couldn't add "${displayName}":`, error);
    }
}

/** Fire-and-forget wrapper for request handlers: starts the sync and returns at once. */
export function syncGoogleContact(input: GoogleContactInput) {
    void addGoogleContact(input);
}
