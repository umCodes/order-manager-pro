import { Loader2 } from "lucide-react";
import type { ScheduleOption } from "../lib/scheduledDate";

type Props = {
  options: ScheduleOption[];
  selectedDate: string | null;
  onSelect: (date: string) => void;
  disabled?: boolean;
  /** The day that was just tapped and is being saved: it shows as chosen with a spinner. */
  pendingDate?: string | null;
  /** Extra leading pill, e.g. "None" for optional-date pickers. */
  extraOption?: { label: string; onClick: () => void; isActive: boolean };
};

/** Row of day pills (Today, Tomorrow, Wed, ...) shared by every scheduled-date picker. */
export default function DayPickerRow({ options, selectedDate, onSelect, disabled, pendingDate, extraOption }: Props) {
  return (
    <div className="day-pill-row">
      {extraOption && (
        <button
          type="button"
          className={`pill${extraOption.isActive ? " pill--active" : ""}`}
          onClick={extraOption.onClick}
        >
          {extraOption.label}
        </button>
      )}
      {options.map(({ date, label }) => {
        const isPending = pendingDate === date;
        const isActive = pendingDate ? isPending : selectedDate === date;
        return (
          <button
            key={date}
            type="button"
            className={`pill${isActive ? " pill--active" : ""}${isPending ? " pill--pending" : ""}`}
            disabled={disabled}
            aria-busy={isPending || undefined}
            onClick={() => onSelect(date)}
          >
            {isPending && <Loader2 size={13} className="pill__spinner" aria-hidden />}
            {label}
          </button>
        );
      })}
    </div>
  );
}
