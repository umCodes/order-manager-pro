import { useState } from "react";
import type { ScheduleOption } from "../lib/scheduledDate";
import DayPickerRow from "./DayPickerRow";

type Props = {
  selectedCount: number;
  totalCount: number;
  /** Days offered for the new draft (Today, Tomorrow, ...). */
  scheduleOptions: ScheduleOption[];
  isSaving: boolean;
  error?: string | null;
  /** Split off the unselected items into a new draft dated `date`, then proceed. */
  onSplitAndContinue: (date: string) => void;
  /** Drop the unselected items (no new draft), then proceed. */
  onDropAndContinue: () => void;
  onCancel: () => void;
};

/**
 * Shown before marking an invoice as sent when only some of its line items
 * are selected. Lets the user choose whether the unselected items should be
 * split into a new draft, or simply dropped from the invoice. Choosing a new
 * draft then asks which day it's for, the same way changing an invoice's date does.
 */
export default function SplitConfirmModal({
  selectedCount,
  totalCount,
  scheduleOptions,
  isSaving,
  error,
  onSplitAndContinue,
  onDropAndContinue,
  onCancel,
}: Props) {
  const unselectedCount = totalCount - selectedCount;
  const itemsLabel = `${unselectedCount} unselected item${unselectedCount === 1 ? "" : "s"}`;
  const [step, setStep] = useState<"choose" | "pickDay">("choose");
  const [action, setAction] = useState<{ kind: "draft"; date: string } | { kind: "drop" } | null>(null);

  const pendingDate = isSaving && action?.kind === "draft" ? action.date : null;
  const pendingLabel = scheduleOptions.find((o) => o.date === pendingDate)?.label;

  function handlePickDay(date: string) {
    if (isSaving) return;
    setAction({ kind: "draft", date });
    onSplitAndContinue(date);
  }

  function handleDrop() {
    setAction({ kind: "drop" });
    onDropAndContinue();
  }

  return (
    <div className="modal-overlay">
      <div className="modal-overlay__backdrop" onClick={isSaving ? undefined : onCancel} />
      <div className="modal">
        {step === "choose" ? (
          <>
            <div className="modal__title">Only {selectedCount} of {totalCount} items selected</div>
            <div className="invoice-details__summary-row" style={{ marginBottom: 14 }}>
              Create a new draft for the {itemsLabel} before marking this invoice as sent?
            </div>
            {error && <div className="form-error">{error}</div>}
            <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 14 }}>
              <button
                type="button"
                className="btn btn--primary btn--full"
                onClick={() => setStep("pickDay")}
                disabled={isSaving}
              >
                Yes, create new draft
              </button>
              <button type="button" className="btn btn--secondary btn--full" onClick={handleDrop} disabled={isSaving}>
                {isSaving && action?.kind === "drop" ? "Working..." : "No, drop them"}
              </button>
              <button type="button" className="btn btn--secondary btn--full" onClick={onCancel} disabled={isSaving}>
                Cancel
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="modal__title">Which day is the new draft for?</div>
            <div className="invoice-details__summary-row" style={{ marginBottom: 14 }}>
              The {itemsLabel} move to a new draft on the day you pick.
            </div>
            <DayPickerRow
              options={scheduleOptions}
              selectedDate={null}
              pendingDate={pendingDate}
              onSelect={handlePickDay}
              disabled={isSaving}
            />
            {pendingLabel && <div className="day-picker__status">Creating the draft for {pendingLabel}...</div>}
            {error && <div className="form-error">{error}</div>}
            <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 14 }}>
              <button
                type="button"
                className="btn btn--secondary btn--full"
                onClick={() => setStep("choose")}
                disabled={isSaving}
              >
                Back
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
