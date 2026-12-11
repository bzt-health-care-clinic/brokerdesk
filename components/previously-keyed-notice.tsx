import type { InsuranceCase } from "@/lib/insurance-types";

export function PreviouslyKeyedNotice({ status, blockers }: {
  status: InsuranceCase["status"]; blockers: string[];
}) {
  if (status !== "keyed" || blockers.length === 0) return null;
  return <div className="pilot-preflight-issue" role="status">
    <strong>Previously Keyed. The current case is not ready to key.</strong>
    <ul>{blockers.map(blocker => <li key={blocker}>{blocker}</li>)}</ul>
  </div>;
}
