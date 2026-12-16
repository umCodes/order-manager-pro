import { useState } from "react";
import { CalendarCheck, CalendarPlus, CheckCircle2, Loader2, MapPin, TriangleAlert } from "lucide-react";
import DayPickerRow from "./DayPickerRow";
import { buildScheduleOptions } from "../lib/scheduledDate";
import { businessDayDate } from "../lib/businessTime";
import { cancelVisit, completeVisit, scheduleVisit, useVisits, visitDayLabel } from "../lib/visits";
import { getPosition, positionError } from "../lib/geolocation";
import { useConfirmArmedAction } from "../hooks/useConfirmArmedAction";

type Props = {
  customerId: string;
  customerName: string;
  /** Smaller button, for tight spots like the invoice page. */
  compact?: boolean;
};

type Step =
  | { kind: "closed" }
  | { kind: "edit" }
  | { kind: "locating" }
  | { kind: "noLocation"; reason: string }
  | { kind: "refused"; reason: string }
  | { kind: "result"; result: Awaited<ReturnType<typeof completeVisit>> }
  | { kind: "confirmCancel" };

/** The server's AT_LOCATION_METRES. */
const AT_LOCATION_LABEL = "200 m";

function distanceLabel(metres: number) {
  return metres < 1000 ? `${metres} m` : `${(metres / 1000).toFixed(1)} km`;
}

/** What the result of marking a visit says. */
function resultMessage({ visit, verified, address, address_error }: Awaited<ReturnType<typeof completeVisit>>): { ok: boolean; text: string } {
  if (visit.confirmation === "no_customer_location") {
    return {
      ok: true,
      text: `Visit recorded${visit.district ? ` in ${visit.district}` : " where you are"}. The customer has no map location, so nothing was saved on them.`,
    };
  }
  const where = `at the customer's location${visit.distance_m !== undefined ? ` (${distanceLabel(visit.distance_m)} away)` : ""}`;
  if (!verified) {
    return { ok: false, text: `Visit recorded ${where}, but the address couldn't be updated from the map (${address_error ?? "unknown error"}), so no badge.` };
  }
  const changed = address
    ? ` Address updated from the map: ${[address.before.district, address.before.street].filter(Boolean).join(", ") || "—"} → ${[address.after.district, address.after.street].filter(Boolean).join(", ")}.`
    : " The address already matched the map.";
  return { ok: true, text: `Visit recorded ${where}.${changed} Marked as visited — no more location checks after transactions.` };
}

/**
 * A customer's visit: "Schedule visit" when there's none, or the visit's day
 * (red when overdue). Opens a window to pick or change the day — the usual
 * day buttons, or any later date — cancel it, or mark the customer visited,
 * scheduled or not. Marking is a tap, wait, tap again: it reads the phone's
 * location once and the server refuses it when the customer has a map
 * location and the phone isn't there (see markCustomerVisited).
 */
export default function VisitButton({ customerId, customerName, compact }: Props) {
  const visits = useVisits();
  const visit = visits.byCustomer[customerId];
  const today = visits.today;
  const [step, setStep] = useState<Step>({ kind: "closed" });
  const [day, setDay] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const options = buildScheduleOptions(businessDayDate());
  const isOverdue = !!visit && visit.day < today;

  function open() {
    setDay(visit?.day ?? null);
    setError(null);
    setStep({ kind: "edit" });
  }

  function close() {
    if (isSaving) return;
    setStep({ kind: "closed" });
  }

  function save() {
    if (!day) return;
    setIsSaving(true);
    setError(null);
    scheduleVisit(customerId, customerName, day)
      .then(() => setStep({ kind: "closed" }))
      .catch((e) => setError(e instanceof Error ? e.message : "Failed to schedule the visit"))
      .finally(() => setIsSaving(false));
  }

  function markVisited() {
    setError(null);
    setStep({ kind: "locating" });
    getPosition()
      .then((p) => {
        setIsSaving(true);
        return completeVisit(customerId, { lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy })
          .then((result) => setStep({ kind: "result", result }))
          .catch((e) => setStep({ kind: "refused", reason: e instanceof Error ? e.message : "Failed to mark the visit" }))
          .finally(() => setIsSaving(false));
      }, (e) => setStep({ kind: "noLocation", reason: positionError(e) }));
  }

  // Marking a visit can change the customer's address: tap, wait, tap again.
  const markArm = useConfirmArmedAction(markVisited);

  function cancel() {
    setIsSaving(true);
    setError(null);
    cancelVisit(customerId)
      .then(() => setStep({ kind: "closed" }))
      .catch((e) => {
        setError(e instanceof Error ? e.message : "Failed to cancel the visit");
        setStep({ kind: "edit" });
      })
      .finally(() => setIsSaving(false));
  }

  const otherDate = day && !options.some((o) => o.date === day) ? day : "";

  return (
    <>
      <button
        type="button"
        className={`visit-button${compact ? " visit-button--compact" : ""}${visit ? " visit-button--scheduled" : ""}${isOverdue ? " visit-button--overdue" : ""}`}
        onClick={open}
        title={visit ? "Visit — change, mark visited or cancel" : "Schedule a visit or mark visited"}
      >
        {visit ? <CalendarCheck size={compact ? 13 : 15} /> : <CalendarPlus size={compact ? 13 : 15} />}
        {visit ? `Visit · ${visitDayLabel(visit.day, today)}` : compact ? "Schedule visit" : "Visit"}
      </button>

      {step.kind !== "closed" && (
        <div className="modal-overlay">
          <div className="modal-overlay__backdrop" onClick={step.kind === "locating" ? undefined : close} />
          <div className="modal">
            {step.kind === "edit" && (
              <>
                <div className="modal__title">Visit</div>
                <div className="invoice-details__summary-row" style={{ marginBottom: 12 }}>
                  {customerName}
                  {visit && (
                    <span className={`visit-day-tag${isOverdue ? " visit-day-tag--overdue" : ""}`} style={{ marginLeft: 8 }}>
                      {visitDayLabel(visit.day, today)}
                    </span>
                  )}
                </div>

                <div className="field-label">{visit ? "Change the day" : "Day"}</div>
                <DayPickerRow options={options} selectedDate={day} onSelect={setDay} disabled={isSaving} />
                <label className="visit-other-date">
                  <span>Or a date</span>
                  <input
                    type="date"
                    className="input"
                    value={otherDate}
                    min={options[0]?.date}
                    onChange={(e) => setDay(e.target.value || null)}
                    disabled={isSaving}
                  />
                </label>

                {error && <div className="form-error">{error}</div>}
                <div className="invoice-details__actions" style={{ marginTop: 14 }}>
                  <button type="button" className="btn btn--secondary" disabled={isSaving} onClick={close}>
                    Close
                  </button>
                  <button
                    type="button"
                    className="btn btn--primary"
                    disabled={isSaving || !day || day === visit?.day}
                    onClick={save}
                  >
                    {isSaving ? "Saving..." : visit ? "Change day" : "Schedule"}
                  </button>
                </div>

                <div className="visit-done-actions">
                  <div className="invoice-details__summary-row invoice-details__summary-row--muted visit-mark-explain">
                    {visit ? "" : "Not scheduled — you can still mark it. "}
                    Uses this phone's location. If {customerName} has a map location you must be within {AT_LOCATION_LABEL} of
                    it, or the visit is refused. There, their district and street are updated from the map and they're marked
                    as visited (no more location checks after transactions). With no map location, the visit is recorded in
                    the district you're in and nothing is saved on the customer.
                  </div>
                  <button
                    type="button"
                    className={`btn ${markArm.isArmed ? "btn--primary" : "btn--secondary"} btn--full visit-mark-done`}
                    disabled={isSaving || markArm.isCoolingDown}
                    onClick={markArm.trigger}
                  >
                    <MapPin size={15} />{" "}
                    {markArm.isCoolingDown ? "Wait..." : markArm.isArmed ? "Tap again to mark visited" : "Mark visited"}
                  </button>
                  {visit && (
                    <button
                      type="button"
                      className="link-btn btn--danger-text"
                      disabled={isSaving}
                      onClick={() => setStep({ kind: "confirmCancel" })}
                    >
                      Cancel this visit
                    </button>
                  )}
                </div>
              </>
            )}

            {step.kind === "locating" && (
              <>
                <div className="modal__title">Mark visited</div>
                <div className="visit-status-line">
                  <Loader2 size={16} className="refresh-button__icon--spinning" />
                  {isSaving ? "Checking the location…" : "Getting this phone's location…"}
                </div>
              </>
            )}

            {(step.kind === "noLocation" || step.kind === "refused") && (
              <>
                <div className="modal__title">{step.kind === "noLocation" ? "Location unavailable" : "Visit not recorded"}</div>
                <div className="notify-banner notify-banner--failed">
                  <TriangleAlert className="notify-banner__icon" size={14} />
                  <span>
                    {step.kind === "noLocation" ? `${step.reason}. A visit can only be marked from where you are.` : step.reason}
                  </span>
                </div>
                <div className="invoice-details__actions" style={{ marginTop: 12 }}>
                  <button type="button" className="btn btn--secondary" onClick={() => setStep({ kind: "edit" })}>
                    Back
                  </button>
                  <button type="button" className="btn btn--primary" onClick={close}>
                    Close
                  </button>
                </div>
              </>
            )}

            {step.kind === "result" && (
              <>
                <div className="modal__title">Visit done</div>
                <div className={`notify-banner ${resultMessage(step.result).ok ? "notify-banner--success" : "notify-banner--failed"}`}>
                  {resultMessage(step.result).ok ? (
                    <CheckCircle2 className="notify-banner__icon" size={14} />
                  ) : (
                    <TriangleAlert className="notify-banner__icon" size={14} />
                  )}
                  <span>{resultMessage(step.result).text}</span>
                </div>
                <div className="invoice-details__actions" style={{ marginTop: 12 }}>
                  <button type="button" className="btn btn--primary" onClick={close}>
                    Close
                  </button>
                </div>
              </>
            )}

            {step.kind === "confirmCancel" && (
              <>
                <div className="modal__title">Cancel this visit?</div>
                <div className="invoice-details__summary-row" style={{ marginBottom: 14 }}>
                  {customerName} will no longer be pinned as a customer to visit.
                </div>
                <div className="invoice-details__actions">
                  <button type="button" className="btn btn--secondary" disabled={isSaving} onClick={() => setStep({ kind: "edit" })}>
                    Keep it
                  </button>
                  <button type="button" className="btn btn--secondary btn--danger-text" disabled={isSaving} onClick={cancel}>
                    {isSaving ? "Cancelling..." : "Cancel visit"}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </>
  );
}
