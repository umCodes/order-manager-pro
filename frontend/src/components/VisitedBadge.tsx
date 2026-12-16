import { BadgeCheck } from "lucide-react";
import { useVisits } from "../lib/visits";

/**
 * "Visited" badge: the customer was visited at their saved map location and
 * their district and street were set from the map, so the app no longer
 * checks their location after each payment, delivery or return.
 */
export default function VisitedBadge({ customerId, className }: { customerId: string; className?: string }) {
  const verified = useVisits().verified[customerId];
  if (!verified) return null;
  const date = new Date(verified.visited_at).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  return (
    <span
      className={`badge badge--success visited-badge${className ? ` ${className}` : ""}`}
      title={`Visited at their map location on ${date}; address set from the map. No location checks after transactions.`}
    >
      <BadgeCheck size={12} /> visited
    </span>
  );
}
