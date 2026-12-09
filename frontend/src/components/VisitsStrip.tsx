import { useState } from "react";
import { CalendarCheck, ChevronDown } from "lucide-react";
import { useVisits, visitDayLabel, visitSummary } from "../lib/visits";

const OPEN_KEY = "visitsStrip.open";

/**
 * The customers to visit, as one slim line above the draft invoices: how
 * many, how many today and overdue. Tapping it opens a compact list of names
 * with their day (overdue in red); tapping a name opens the customer.
 * Hidden when there are none. Open or closed is remembered on this phone.
 */
export default function VisitsStrip({ onSelectCustomer }: { onSelectCustomer?: (customerId: string) => void }) {
  const visits = useVisits();
  const { visits: list, overdue, dueToday, total } = visitSummary(visits);
  const [isOpen, setIsOpen] = useState(() => localStorage.getItem(OPEN_KEY) === "1");

  if (total === 0) return null;

  function toggle() {
    const next = !isOpen;
    setIsOpen(next);
    try {
      localStorage.setItem(OPEN_KEY, next ? "1" : "0");
    } catch {
      // Not remembered; it still toggles.
    }
  }

  return (
    <div className={`visits-strip${overdue ? " visits-strip--overdue" : ""}`}>
      <button type="button" className="visits-strip__summary" onClick={toggle} aria-expanded={isOpen}>
        <CalendarCheck size={14} />
        <span className="visits-strip__text">
          {total} to visit
          {dueToday > 0 && ` · ${dueToday} today`}
          {overdue > 0 && <span className="visits-strip__overdue"> · {overdue} overdue</span>}
        </span>
        <ChevronDown size={14} className={`visits-strip__chevron${isOpen ? " visits-strip__chevron--open" : ""}`} />
      </button>
      {isOpen && (
        <div className="visits-strip__list">
          {list.map((visit) => (
            <button
              key={visit.customer_id}
              type="button"
              className={`visits-strip__chip${visit.day < visits.today ? " visits-strip__chip--overdue" : ""}`}
              onClick={() => onSelectCustomer?.(visit.customer_id)}
              disabled={!onSelectCustomer}
            >
              <span className="visits-strip__name">{visit.customer_name}</span>
              <span className="visits-strip__day">{visitDayLabel(visit.day, visits.today).replace("Overdue · ", "")}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
