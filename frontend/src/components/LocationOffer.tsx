import { useEffect, useState } from "react";
import { CheckCircle2, ExternalLink, Loader2, MapPin, TriangleAlert } from "lucide-react";
import { reverseGeocode, saveCustomerLocation } from "../lib/api";
import { getPosition, googleMapsLink, positionError } from "../lib/geolocation";
import { closeLocationOffer, useLocationOffer } from "../lib/locationOffer";

type Found = { lat: number; lng: number; accuracy: number; place: string };

type Step =
  | { kind: "locating" }
  | { kind: "noLocation"; reason: string }
  | { kind: "confirm"; found: Found }
  | { kind: "saved" };

/** Accuracy worse than this gets a warning to check the pin before saving. */
const ROUGH_METRES = 100;

/**
 * The window offering to save where the phone is now as a customer's map
 * location (see lib/locationOffer). Reads the phone's position, looks up the
 * place's name, then asks: save it, or not now. Nothing is saved without
 * "Save location".
 */
export default function LocationOffer() {
  const offer = useLocationOffer();
  // Keyed, so each offer starts fresh (locating, no error).
  return offer ? <LocationOfferWindow key={offer.customerId} offer={offer} /> : null;
}

function LocationOfferWindow({ offer }: { offer: NonNullable<ReturnType<typeof useLocationOffer>> }) {
  const [step, setStep] = useState<Step>({ kind: "locating" });
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    getPosition()
      .then(async (p) => {
        const { latitude: lat, longitude: lng, accuracy } = p.coords;
        const place = await reverseGeocode(lat, lng)
          .then((a) => [a.street, a.district, a.city].filter(Boolean).join(", "))
          .catch(() => "");
        if (!cancelled) setStep({ kind: "confirm", found: { lat, lng, accuracy, place } });
      })
      .catch((e) => {
        if (!cancelled) setStep({ kind: "noLocation", reason: positionError(e) });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  function save(found: Found) {
    setIsSaving(true);
    setError(null);
    saveCustomerLocation(offer.customerId, { lat: found.lat, lng: found.lng }, { onlyIfMissing: true })
      .then(() => setStep({ kind: "saved" }))
      .catch((e) => setError(e instanceof Error ? e.message : "Failed to save the location"))
      .finally(() => setIsSaving(false));
  }

  const close = () => {
    if (isSaving) return;
    closeLocationOffer(step.kind === "saved");
  };

  return (
    <div className="modal-overlay location-offer">
      <div className="modal-overlay__backdrop" onClick={step.kind === "locating" ? undefined : close} />
      <div className="modal">
        <div className="modal__title">
          {step.kind === "saved" ? "Location saved" : `${offer.customerName} has no location`}
        </div>

        {step.kind === "locating" && (
          <>
            <div className="visit-status-line">
              <Loader2 size={16} className="refresh-button__icon--spinning" />
              Finding where you are now…
            </div>
            <div className="invoice-details__actions" style={{ marginTop: 14 }}>
              <button type="button" className="btn btn--secondary" onClick={close}>
                Not now
              </button>
            </div>
          </>
        )}

        {step.kind === "noLocation" && (
          <>
            <div className="invoice-details__summary-row" style={{ marginBottom: 14 }}>
              {offer.customerName} has no map location, but this phone's location couldn't be read ({step.reason}). You can add
              it later from the customer's page.
            </div>
            <div className="invoice-details__actions">
              <button type="button" className="btn btn--secondary" onClick={close}>
                Close
              </button>
            </div>
          </>
        )}

        {step.kind === "confirm" && (
          <>
            <div className="invoice-details__summary-row" style={{ marginBottom: 10 }}>
              Save where you are now as {offer.customerName}'s location? Only say yes if you're at their shop.
            </div>
            <div className="location-offer__place">
              <MapPin size={15} className="location-offer__pin" />
              <div>
                <div className="location-offer__name">{step.found.place || "Unnamed spot"}</div>
                <div className="location-offer__meta">
                  ±{Math.round(step.found.accuracy)} m ·{" "}
                  <a href={googleMapsLink(step.found.lat, step.found.lng)} target="_blank" rel="noopener noreferrer">
                    Check on the map <ExternalLink size={11} />
                  </a>
                </div>
              </div>
            </div>
            {step.found.accuracy > ROUGH_METRES && (
              <div className="notify-banner notify-banner--failed" style={{ marginTop: 10 }}>
                <TriangleAlert className="notify-banner__icon" size={14} />
                <span>This phone's location is rough — check the pin on the map first.</span>
              </div>
            )}
            {!offer.hasAddress && (
              <div className="location-offer__note">Their missing address (city, district, street) will be filled in from this spot too.</div>
            )}
            {error && <div className="form-error">{error}</div>}
            <div className="invoice-details__actions" style={{ marginTop: 14 }}>
              <button type="button" className="btn btn--secondary" disabled={isSaving} onClick={close}>
                Not now
              </button>
              <button type="button" className="btn btn--primary" disabled={isSaving} onClick={() => save(step.found)}>
                {isSaving ? "Saving..." : "Save location"}
              </button>
            </div>
          </>
        )}

        {step.kind === "saved" && (
          <>
            <div className="notify-banner notify-banner--success">
              <CheckCircle2 className="notify-banner__icon" size={14} />
              <span>{offer.customerName}'s map location is saved.</span>
            </div>
            <div className="invoice-details__actions" style={{ marginTop: 12 }}>
              <button type="button" className="btn btn--primary" onClick={close}>
                Done
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
