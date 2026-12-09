import { useState } from "react";
import type { ScheduleOption } from "../lib/scheduledDate";
import DayPickerRow from "./DayPickerRow";

type Props = {
  title: string;
  /** Optional line under the title, e.g. what the chosen day is for. */
  subtitle?: string;
  options: ScheduleOption[];
  selectedDate: string | null;
  isSaving: boolean;
  error: string | null;
  onSelect: (date: string) => void;
  onClose: () => void;
};

/**
 * Modal wrapper around DayPickerRow, used to change an existing invoice's
 * scheduled date. The tapped day shows as chosen with a spinner straight
 * away, while it saves, so the tap is never silent.
 */
export default function DayPickerModal({ title, subtitle, options, selectedDate, isSaving, error, onSelect, onClose }: Props) {
  const [tappedDate, setTappedDate] = useState<string | null>(null);
  const pendingDate = isSaving ? tappedDate : null;
  const pendingLabel = options.find((o) => o.date === pendingDate)?.label;

  function handleSelect(date: string) {
    if (isSaving) return;
    setTappedDate(date);
    onSelect(date);
  }

  return (
    <div className="modal-overlay">
      <div className="modal-overlay__backdrop" onClick={isSaving ? undefined : onClose} />
      <div className="modal">
        <div className="modal__title">{title}</div>
        {subtitle && (
          <div className="invoice-details__summary-row" style={{ marginBottom: 14 }}>
            {subtitle}
          </div>
        )}
        <DayPickerRow
          options={options}
          selectedDate={selectedDate}
          pendingDate={pendingDate}
          onSelect={handleSelect}
          disabled={isSaving}
        />
        {pendingLabel && <div className="day-picker__status">Saving {pendingLabel}...</div>}
        {error && <div className="form-error">{error}</div>}
      </div>
    </div>
  );
}
