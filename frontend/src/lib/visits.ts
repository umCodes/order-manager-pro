import { useSyncExternalStore } from "react";
import {
  cancelCustomerVisit,
  fetchVisits,
  markCustomerVisited,
  scheduleCustomerVisit,
  type ScheduledVisit,
  type VerifiedCustomer,
} from "./api";
import { businessDayKey } from "./businessTime";

/**
 * Scheduled customer visits, shared app-wide (the Customers tab badge, the
 * pinned customers, each customer's Visit button). Kept on the server, so
 * every phone sees the same list. Refreshed when the app starts, when it
 * comes back to the foreground, every few minutes while it's on screen, and
 * right after any change made here.
 */

const REFRESH_MS = 5 * 60_000;

type VisitsState = {
  today: string;
  byCustomer: Record<string, ScheduledVisit>;
  /** Customers with the "visited, map verified" badge. */
  verified: Record<string, VerifiedCustomer>;
  loaded: boolean;
};

let state: VisitsState = { today: businessDayKey(), byCustomer: {}, verified: {}, loaded: false };
const listeners = new Set<() => void>();

function setState(next: VisitsState) {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useVisits(): VisitsState {
  return useSyncExternalStore(subscribe, () => state);
}

export function refreshVisits(): Promise<void> {
  return fetchVisits()
    .then(({ today, visits, verified }) =>
      setState({
        today,
        byCustomer: Object.fromEntries(visits.map((v) => [v.customer_id, v])),
        verified: Object.fromEntries((verified ?? []).map((v) => [v.customer_id, v])),
        loaded: true,
      }),
    )
    .catch(() => {
      // Keep what we have; the next refresh will try again.
    });
}

/** Visits not done yet, earliest day first; `overdue` ones are for a business day already over. */
export function visitSummary(current: VisitsState) {
  const visits = Object.values(current.byCustomer).sort((a, b) => a.day.localeCompare(b.day));
  const overdue = visits.filter((v) => v.day < current.today).length;
  const dueToday = visits.filter((v) => v.day === current.today).length;
  return { visits, overdue, dueToday, total: visits.length };
}

export async function scheduleVisit(customerId: string, customerName: string, day: string) {
  const visit = await scheduleCustomerVisit(customerId, customerName, day);
  setState({ ...state, byCustomer: { ...state.byCustomer, [customerId]: visit } });
  return visit;
}

function dropLocally(customerId: string) {
  const byCustomer = { ...state.byCustomer };
  delete byCustomer[customerId];
  setState({ ...state, byCustomer });
}

export async function cancelVisit(customerId: string) {
  await cancelCustomerVisit(customerId);
  dropLocally(customerId);
}

/** Marks a customer visited from where the phone is (scheduled or not); see markCustomerVisited. */
export async function completeVisit(customerId: string, position: Parameters<typeof markCustomerVisited>[1]) {
  const result = await markCustomerVisited(customerId, position);
  dropLocally(customerId);
  if (result.verified) {
    setState({ ...state, verified: { ...state.verified, [customerId]: { customer_id: customerId, visited_at: result.visit.visited_at } } });
  }
  return result;
}

/** Whether a customer has the "visited, map verified" badge (as last loaded). */
export function isVisitVerified(customerId: string) {
  return !!state.verified[customerId];
}

/** Starts keeping the visits fresh; returns a stop function. Call once, from the app root. */
export function startVisitsWatcher() {
  let timer: number | undefined;

  function schedule() {
    window.clearInterval(timer);
    timer = document.visibilityState === "visible" ? window.setInterval(refreshVisits, REFRESH_MS) : undefined;
  }

  function handleVisibilityChange() {
    if (document.visibilityState === "visible") refreshVisits();
    schedule();
  }

  refreshVisits();
  schedule();
  document.addEventListener("visibilitychange", handleVisibilityChange);
  return () => {
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", handleVisibilityChange);
  };
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function addDays(day: string, n: number) {
  const [y = 0, m = 1, d = 1] = day.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + n));
  return date.toISOString().slice(0, 10);
}

/** "Today", "Tomorrow", "Tue 21 Oct"; overdue visits read "Overdue · Mon 18 Oct". */
export function visitDayLabel(day: string, today: string) {
  const [y = 0, m = 1, d = 1] = day.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  const plain = `${WEEKDAYS[date.getUTCDay()]} ${d} ${MONTHS[m - 1]}`;
  if (day < today) return `Overdue · ${plain}`;
  if (day === today) return "Today";
  if (day === addDays(today, 1)) return "Tomorrow";
  return plain;
}
