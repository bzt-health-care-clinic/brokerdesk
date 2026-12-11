import type { InsuranceCase } from "@/lib/insurance-types";
import type { KeyInDateReview } from "@/lib/keyin-date-review";
import { opcf43UsedVehicleStops } from "@/lib/intake-support-evidence";

export function KeyInTransferNotice({ item, dates }: {
  item: InsuranceCase; dates?: KeyInDateReview;
}) {
  const dateBlocked = dates?.applicable && !dates.can_continue;
  const holds = [
    ...opcf43UsedVehicleStops(item).map(hold => hold.message),
    ...(dateBlocked ? dates.findings.filter(finding => finding.same_day_acknowledgment_required ||
      !["PASS", "REVIEW"].includes(finding.status)).map(finding => finding.message) : []),
  ];
  if (!holds.length && !dateBlocked) return null;
  return <div className="pilot-preflight-issue" role="status">
    <strong>Key-in is blocked. This is separate from package transfer.</strong>
    {holds.length > 0 && <ul>{[...new Set(holds)].map(hold => <li key={hold}>{hold}</li>)}</ul>}
  </div>;
}
