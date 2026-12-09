import { useEffect, useState } from "react";
import { CheckCircle2, ExternalLink, Loader2, MapPin, TriangleAlert } from "lucide-react";
import { checkCustomerLocation, reverseGeocode, saveCustomerLocation } from "../lib/api";
import { getPosition, googleMapsLink, positionError } from "../lib/geolocation";
import { closeLocationOffer, useLocationOffer } from "../lib/locationOffer";
import { useConfirmArmedAction } from "../hooks/useConfirmArmedAction";

type Found = { lat: number; lng: number; accuracy: number; place: string };

/** Why the window asks: the customer has no location, or theirs is somewhere else. */
type Ask =
  | { kind: "add" }
  | { kind: "replace"; savedLink: string; distanceM?: number };

type Step =
  | { kind: "locating" }
  | { kind: "noLocation"; reason: string }
  | { kind: "confirm"; found: Found; ask: Ask }
  | { kind: "saved"; replaced: boolean; previousLink?: string | null };

/** Accuracy worse than this gets a warning to check the pin before saving. */
const ROUGH_METRES = 100;

function distanceLabel(metres: number) {
  return metres < 1000 ? `${metres} m` : `${(metres / 1000).toFixed(1)} km`;
}

async function placeName(lat: number, lng: number) {
  return reverseGeocode(lat, lng)
    .then((a) => [a.street, a.district, a.city].filter(Boolean).join(", "))
    .catch(() => "");
}

/**
 * The location check after a payment, a sent invoice or a return (see
 * lib/locationOffer). Reads the phone's position, then:
 * - customer with no location: asks whether to save this spot as theirs;
 * - customer with one: compares quietly, showing nothing when it's the same
 *   place (or the check can't be done); when it's somewhere else, asks
 *   whether to replace it — a careful confirm, since the old pin is
 *   overwritten (its link is shown after, so it can be put back).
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
  const quiet = offer.kind === "existing";

  useEffect(() => {
    let cancelled = false;
    (async () => {
      let position: GeolocationPosition;
      try {
        position = await getPosition();
      } catch (e) {
        if (cancelled) return;
        // A customer who already has a location isn't bothered when the phone can't tell where it is.
        if (quiet) closeLocationOffer(false);
        else setStep({ kind: "noLocation", reason: positionError(e) });
        return;
      }
      const { latitude: lat, longitude: lng, accuracy } = position.coords;

      let ask: Ask = { kind: "add" };
      if (quiet) {
        const check = await checkCustomerLocation(offer.customerId, { lat, lng, accuracy }).catch(() => null);
        if (cancelled) return;
        if (!check || check.status === "same") {
          closeLocationOffer(false);
          return;
        }
        if (check.status === "different") ask = { kind: "replace", savedLink: check.location_link, distanceM: check.distance_m };
        else if (check.status === "unreadable") ask = { kind: "replace", savedLink: check.location_link };
      }
      const place = await placeName(lat, lng);
      if (!cancelled) setStep({ kind: "confirm", found: { lat, lng, accuracy, place }, ask });
    })();
    return () => {
      cancelled = true;
    };
  }, [offer.customerId, quiet]);

  function save(found: Found, replace: boolean) {
    setIsSaving(true);
    setError(null);
    saveCustomerLocation(offer.customerId, { lat: found.lat, lng: found.lng }, replace ? { replace: true } : { onlyIfMissing: true })
      .then((result) => setStep({ kind: "saved", replaced: replace, previousLink: result.previous_link }))
      .catch((e) => setError(e instanceof Error ? e.message : "Failed to save the location"))
      .finally(() => setIsSaving(false));
  }

  // Replacing overwrites the saved pin: tap, wait, tap again.
  const replaceArm = useConfirmArmedAction(() => {
    if (step.kind === "confirm") save(step.found, true);
  });

  const close = () => {
    if (isSaving) return;
    closeLocationOffer(step.kind === "saved");
  };

  // The quiet check shows nothing until there's something to ask.
  if (quiet && step.kind === "locating") return null;

  const isReplace = step.kind === "confirm" && step.ask.kind === "replace";
  const title =
    step.kind === "saved"
      ? "Location saved"
      : isReplace
        ? `Not at ${offer.customerName}'s location`
        : `${offer.customerName} has no location`;

  return (
    <div className="modal-overlay location-offer">
      <div className="modal-overlay__backdrop" onClick={step.kind === "locating" ? undefined : close} />
      <div className="modal">
        <div className="modal__title">{title}</div>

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
              {step.ask.kind === "replace" ? (
                <>
                  {step.ask.distanceM !== undefined
                    ? `You're ${distanceLabel(step.ask.distanceM)} from ${offer.customerName}'s saved location.`
                    : `${offer.customerName}'s saved location can't be read on the map.`}{" "}
                  Replace it with where you are now? Only if you're at their shop — the saved location will be overwritten.
                </>
              ) : (
                <>Save where you are now as {offer.customerName}'s location? Only say yes if you're at their shop.</>
              )}
            </div>
            <div className="location-offer__place">
              <MapPin size={15} className="location-offer__pin" />
              <div>
                <div className="location-offer__label">You're here now</div>
                <div className="location-offer__name">{step.found.place || "Unnamed spot"}</div>
                <div className="location-offer__meta">
                  ±{Math.round(step.found.accuracy)} m ·{" "}
                  <a href={googleMapsLink(step.found.lat, step.found.lng)} target="_blank" rel="noopener noreferrer">
                    Check on the map <ExternalLink size={11} />
                  </a>
                </div>
              </div>
            </div>
            {step.ask.kind === "replace" && (
              <div className="location-offer__saved">
                Saved location now:{" "}
                <a href={step.ask.savedLink} target="_blank" rel="noopener noreferrer">
                  Open on the map <ExternalLink size={11} />
                </a>
              </div>
            )}
            {step.found.accuracy > ROUGH_METRES && (
              <div className="notify-banner notify-banner--failed" style={{ marginTop: 10 }}>
                <TriangleAlert className="notify-banner__icon" size={14} />
                <span>This phone's location is rough — check the pin on the map first.</span>
              </div>
            )}
            {step.ask.kind === "add" && !offer.hasAddress && (
              <div className="location-offer__note">Their missing address (city, district, street) will be filled in from this spot too.</div>
            )}
            {error && <div className="form-error">{error}</div>}
            <div className="invoice-details__actions" style={{ marginTop: 14 }}>
              <button type="button" className="btn btn--secondary" disabled={isSaving} onClick={close}>
                {step.ask.kind === "replace" ? "Keep the saved one" : "Not now"}
              </button>
              {step.ask.kind === "replace" ? (
                <button
                  type="button"
                  className={`btn ${replaceArm.isArmed ? "btn--primary" : "btn--secondary"}`}
                  disabled={isSaving || replaceArm.isCoolingDown}
                  onClick={replaceArm.trigger}
                >
                  {isSaving
                    ? "Saving..."
                    : replaceArm.isCoolingDown
                      ? "Wait..."
                      : replaceArm.isArmed
                        ? "Tap again to replace"
                        : "Replace location"}
                </button>
              ) : (
                <button type="button" className="btn btn--primary" disabled={isSaving} onClick={() => save(step.found, false)}>
                  {isSaving ? "Saving..." : "Save location"}
                </button>
              )}
            </div>
          </>
        )}

        {step.kind === "saved" && (
          <>
            <div className="notify-banner notify-banner--success">
              <CheckCircle2 className="notify-banner__icon" size={14} />
              <span>
                {offer.customerName}'s map location is {step.replaced ? "replaced" : "saved"}.
              </span>
            </div>
            {step.replaced && step.previousLink && (
              <div className="location-offer__saved">
                The old one, if you need it back:{" "}
                <a href={step.previousLink} target="_blank" rel="noopener noreferrer">
                  Open on the map <ExternalLink size={11} />
                </a>
              </div>
            )}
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
