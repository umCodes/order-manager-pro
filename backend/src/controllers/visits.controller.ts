import type { Request, Response } from 'express';
import { requireAccessToken } from '../utils/requireAccessToken.js';
import { businessDayKey } from '../utils/businessDate.js';
import { ZohoGetCustomerById, ZohoSetCustomerAddressFromMap, ZohoSetCustomerLocationLink, getContactAddress } from '../services/zoho/customers/index.js';
import { deleteCache } from '../utils/cache.js';
import { officialDistrict, reverseGeocode } from '../services/reverseGeocode.js';
import {
    AT_LOCATION_METRES,
    cancelVisit,
    completeVisit,
    distanceMetres,
    listDoneVisits,
    listScheduledVisits,
    listVerifiedCustomers,
    markCustomerVerified,
    resolveLinkCoordinates,
    scheduleVisit,
} from '../services/visits.js';

/** Scheduled visits not done yet (earliest day first), the current business day, the latest done ones, and the customers with the visited badge. */
export async function getVisits(_req: Request, res: Response) {
    try {
        const [visits, done, verified] = await Promise.all([listScheduledVisits(), listDoneVisits(20), listVerifiedCustomers()]);
        res.status(200).json({ today: businessDayKey(), visits, done, verified });
    } catch (error) {
        console.error('Error loading visits:', error);
        res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to load visits' });
    }
}

/** Schedules or moves a customer's visit: `{ day: "YYYY-MM-DD", customer_name }` (the name is only for display). */
export async function putCustomerVisit(req: Request, res: Response) {
    try {
        const visit = await scheduleVisit(String(req.params.id ?? ""), String(req.body?.customer_name ?? ""), String(req.body?.day ?? ""));
        res.status(200).json({ visit });
    } catch (error) {
        res.status(400).json({ error: error instanceof Error ? error.message : 'Failed to schedule the visit' });
    }
}

export async function deleteCustomerVisit(req: Request, res: Response) {
    try {
        await cancelVisit(String(req.params.id ?? ""));
        res.status(200).json({ ok: true });
    } catch (error) {
        res.status(400).json({ error: error instanceof Error ? error.message : 'Failed to cancel the visit' });
    }
}

function distanceLabel(metres: number) {
    return metres < 1000 ? `${metres} m` : `${(metres / 1000).toFixed(1)} km`;
}

/**
 * Marks a customer visited from where the phone is, scheduled or not. Body:
 * `{ confirm: "visit", position: { lat, lng, accuracy? } }` — refused without
 * the confirmation or a position.
 *
 * - The customer has a saved map pin: the phone must be within
 *   AT_LOCATION_METRES of it (or the GPS accuracy, if worse), else the visit
 *   is refused and nothing is recorded. When it is, the visit is logged, the
 *   customer's district and street become the map's at their pin (city, pin
 *   and everything else stay), and the customer gets the "visited, map
 *   verified" badge — which stops the location check after each transaction.
 * - No usable pin: the visit is logged where the phone was, with the map's
 *   district there. Nothing is saved on the customer, and no badge.
 *
 * Answers `{ visit, verified, address }`: `address` is `{ before, after }`
 * when the district or street changed, and `address_error` says why the
 * update failed (the visit stays recorded, without the badge).
 */
export async function markCustomerVisited(req: Request, res: Response) {
    const id = String(req.params.id ?? "");
    try {
        if (req.body?.confirm !== "visit") throw new Error('Marking a visit needs confirm: "visit"');
        const lat = Number(req.body?.position?.lat);
        const lng = Number(req.body?.position?.lng);
        const accuracy = Number(req.body?.position?.accuracy);
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
            throw new Error("A visit is marked from where you are: this phone's location is needed");
        }
        const position = { lat, lng, ...(Number.isFinite(accuracy) && accuracy > 0 ? { accuracy: Math.round(accuracy) } : {}) };

        const access_token = requireAccessToken(req, "A problem occured checking the customer's location");
        const contact = await ZohoGetCustomerById(access_token, id);
        const customerName = String(contact?.contact_name || contact?.company_name || "");
        const stored = getContactAddress(contact);
        const customerPoint = stored?.location_link ? await resolveLinkCoordinates(stored.location_link) : null;

        if (!customerPoint) {
            const { district } = await addressFromMap(lat, lng);
            const visit = await completeVisit(
                id,
                { confirmation: "no_customer_location", position, ...(district ? { district } : {}) },
                { customerName },
            );
            res.status(200).json({ visit, verified: false, address: null });
            return;
        }

        const distance_m = distanceMetres(position, customerPoint);
        const allowed = Math.max(AT_LOCATION_METRES, position.accuracy ?? 0);
        if (distance_m > allowed) {
            res.status(409).json({
                error: `You're ${distanceLabel(distance_m)} from ${customerName || "the customer"}'s map location, so the visit wasn't recorded. Mark it when you're there.`,
                distance_m,
            });
            return;
        }

        const visit = await completeVisit(id, { confirmation: "at_location", distance_m, position }, { customerName });

        // The map's district and street at the customer's pin replace the written ones.
        let address: { before: { district: string; street: string }; after: { district: string; street: string } } | null = null;
        let address_error: string | undefined;
        try {
            const fromMap = await addressFromMap(customerPoint.lat, customerPoint.lng);
            if (!fromMap.district) throw new Error("The map has no district name at the customer's location");
            const current = { district: stored?.district ?? "", street: stored?.street ?? "" };
            const changes = !sameDistrict(current.district, fromMap.district) || (!!fromMap.street && fromMap.street !== current.street);
            if (changes) {
                const result = await ZohoSetCustomerAddressFromMap(access_token, id, fromMap);
                deleteCache("customers");
                address = {
                    before: { district: result.before.district, street: result.before.street },
                    after: { district: result.after.district, street: result.after.street },
                };
            }
        } catch (error) {
            console.error(`Visits: couldn't set customer ${id}'s address from the map`, error);
            address_error = error instanceof Error ? error.message : "Couldn't update the address from the map";
        }
        const verified = !address_error;
        if (verified && visit) await markCustomerVerified(id, visit.visited_at);
        res.status(200).json({ visit, verified, address, ...(address_error ? { address_error } : {}) });
    } catch (error) {
        console.error('Error marking a visit as done:', error);
        res.status(400).json({ error: error instanceof Error ? error.message : 'Failed to mark the visit as done' });
    }
}

/** Two district names written the same way, ignoring case and spacing. */
function sameDistrict(a: string, b: string) {
    const norm = (v: string) => v.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    return norm(a) === norm(b);
}

/**
 * Checks a customer's location and district after a payment, a sent invoice
 * or a return. Reads only — nothing is changed.
 *
 * With `{ lat, lng, accuracy? }` (where the phone is now), `status` compares
 * it with the customer's saved map location: "missing" (no map link), "same"
 * (within AT_LOCATION_METRES, or the GPS accuracy if worse), "different"
 * (with `distance_m`), or "unreadable" (a link with no coordinates the server
 * can find). Without a position, `status` is "not_compared".
 *
 * `address` is set when the district written on the customer differs from
 * the map's official district at their saved pin: `{ current, map }`, each
 * `{ district, street }` (the map's street is the road at the pin, "" when
 * unknown). Left out when the districts match, or the map has no (English)
 * district name there.
 */
export async function checkCustomerLocation(req: Request, res: Response) {
    try {
        const access_token = requireAccessToken(req, "A problem occured checking the customer's location");
        const lat = Number(req.body?.lat);
        const lng = Number(req.body?.lng);
        const accuracy = Number(req.body?.accuracy);
        const hasPosition = req.body?.lat !== undefined || req.body?.lng !== undefined;
        if (hasPosition && (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180)) {
            throw new Error("lat and lng must be valid coordinates");
        }
        const address = getContactAddress(await ZohoGetCustomerById(access_token, String(req.params.id ?? "")));
        const link = address?.location_link?.trim();
        if (!link) {
            res.status(200).json({ status: hasPosition ? "missing" : "not_compared" });
            return;
        }
        const saved = await resolveLinkCoordinates(link);
        if (!saved) {
            res.status(200).json({ status: hasPosition ? "unreadable" : "not_compared", location_link: link });
            return;
        }

        // The district check needs only the saved pin. A failed lookup just skips it.
        const mapAddress = await addressFromMap(saved.lat, saved.lng);
        const current = { district: address?.district ?? "", street: address?.street ?? "" };
        const district =
            mapAddress.district && !sameDistrict(current.district, mapAddress.district) ? { address: { current, map: mapAddress } } : {};

        if (!hasPosition) {
            res.status(200).json({ status: "not_compared", location_link: link, ...district });
            return;
        }
        const distance_m = distanceMetres({ lat, lng }, saved);
        const allowed = Math.max(AT_LOCATION_METRES, Number.isFinite(accuracy) && accuracy > 0 ? accuracy : 0);
        res.status(200).json({ status: distance_m <= allowed ? "same" : "different", distance_m, location_link: link, ...district });
    } catch (error) {
        console.error('Error checking a customer location:', error);
        res.status(400).json({ error: error instanceof Error ? error.message : 'Failed to check the location' });
    }
}

/** The map's district (official name) and street at a point; "" for what it doesn't know or when the lookup fails. */
async function addressFromMap(lat: number, lng: number): Promise<{ district: string; street: string }> {
    const [district, found] = await Promise.all([
        officialDistrict(lat, lng).catch(() => ""),
        reverseGeocode(lat, lng).catch(() => undefined),
    ]);
    return { district, street: (found?.street ?? "").replace(/,/g, " ").trim() };
}

/**
 * Puts the map's district and street, looked up again here from the
 * customer's own saved pin, in place of the written ones (city, map link and
 * the rest stay). Answers `{ before, after }`.
 */
export async function setCustomerAddressFromMap(req: Request, res: Response) {
    try {
        const access_token = requireAccessToken(req, "A problem occured updating the address");
        const id = String(req.params.id ?? "");
        const link = getContactAddress(await ZohoGetCustomerById(access_token, id))?.location_link?.trim();
        const saved = link ? await resolveLinkCoordinates(link) : null;
        if (!saved) throw new Error("This customer has no map location to read the address from");
        const fromMap = await addressFromMap(saved.lat, saved.lng);
        if (!fromMap.district) throw new Error("The map has no district name for this customer's location");
        const { contact, before, after } = await ZohoSetCustomerAddressFromMap(access_token, id, fromMap);
        deleteCache("customers");
        res.status(200).json({ customer: contact, before, after });
    } catch (error) {
        console.error('Error updating a customer address from the map:', error);
        res.status(400).json({ error: error instanceof Error ? error.message : 'Failed to update the address' });
    }
}

/**
 * Saves a phone position (`{ lat, lng }`) as the customer's map location:
 * after marking a visit done at a customer with no usable map location, or
 * when the app offers it after a payment, a sent invoice or a return.
 * - `only_if_missing: true` (a customer with none): refused when the customer
 *   already has a map link; fills an address they don't have yet from the
 *   same position.
 * - `replace: true` (the customer's saved location is somewhere else): the
 *   old link is overwritten, so it needs `confirm: "replace"` too; the old
 *   link comes back as `previous_link`.
 * Either way, the district and street become the map's for the new point
 * (official district name, the road at the pin), where it knows them.
 */
export async function saveCustomerLocation(req: Request, res: Response) {
    try {
        const access_token = requireAccessToken(req, "A problem occured saving the location");
        const lat = Number(req.body?.lat);
        const lng = Number(req.body?.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
            throw new Error("lat and lng are required");
        }
        const onlyIfMissing = req.body?.only_if_missing === true;
        const replace = req.body?.replace === true;
        if (replace && req.body?.confirm !== "replace") {
            throw new Error('Replacing a customer\'s location needs confirm: "replace"');
        }
        const link = `https://maps.google.com/?q=${lat.toFixed(6)},${lng.toFixed(6)}`;
        // The map's district (official name) and street for the new point replace the
        // written ones, and its city fills a missing one. What the map doesn't know stays.
        const fallback = onlyIfMissing || replace ? await reverseGeocode(lat, lng).catch(() => undefined) : undefined;
        const fromMap = onlyIfMissing || replace ? await addressFromMap(lat, lng) : undefined;
        const { contact, previousLink } = await ZohoSetCustomerLocationLink(access_token, String(req.params.id ?? ""), link, {
            onlyIfMissing,
            ...(fallback ? { fallback } : {}),
            ...(fromMap ? { fromMap } : {}),
        });
        deleteCache("customers");
        res.status(200).json({ customer: contact, location_link: link, previous_link: previousLink });
    } catch (error) {
        console.error('Error saving a customer location:', error);
        res.status(400).json({ error: error instanceof Error ? error.message : 'Failed to save the location' });
    }
}
