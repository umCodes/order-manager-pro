import type { Request, Response } from 'express';
import { officialDistrict, reverseGeocode } from '../services/reverseGeocode.js';

/**
 * `?lat=&lng=` → `{ street, district, city, display, official_district }` in
 * English (see reverseGeocode). `official_district` is the map's official
 * name for the district there ("" when unknown or the lookup failed).
 */
export async function getReverseGeocode(req: Request, res: Response) {
    try {
        const lat = Number(req.query.lat);
        const lng = Number(req.query.lng);
        const [result, official_district] = await Promise.all([
            reverseGeocode(lat, lng),
            officialDistrict(lat, lng).catch(() => ""),
        ]);
        res.status(200).json({ ...result, official_district });
    } catch (error) {
        console.error('Error looking up an address:', error);
        res.status(502).json({ error: error instanceof Error ? error.message : 'Failed to look up the address' });
    }
}
