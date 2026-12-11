import type { InsuranceCase } from "./insurance-types.ts";
import { DEFAULT_RULE_CONFIG } from "./insurance-types.ts";
import type { UploadedDocumentRecord } from "./extraction-types.ts";
import { assessClaims } from "./claim-assessment.ts";
import { reviewUploadedDocuments } from "./document-underwriting.ts";
import { opcf43UsedVehicleStops } from "./intake-support-evidence.ts";
import { reviewKeyInDates } from "./keyin-date-review.ts";
import { evaluateGroupDiscount, runPhase3Rules } from "./phase3-rules.ts";
import { isPolicyChange, policyChangeCanComplete } from "./policy-change.ts";
import { runRules } from "./rule-engine.ts";

/** Shared final gate: save drafts and preserve history separately from entering Ready/Keyed. */
export function keyInCompletionBlockers(item: InsuranceCase, records: UploadedDocumentRecord[]): string[] {
  const blockers = opcf43UsedVehicleStops(item).map(issue => issue.message);
  if (isPolicyChange(item)) {
    if (!policyChangeCanComplete(item)) blockers.push("This policy change still has a blocker or pending underwriting approval.");
    return blockers;
  }
  const dates = reviewKeyInDates(item, records);
  if (!dates.can_continue) blockers.push(...dates.findings.filter(row => row.same_day_acknowledgment_required || !["PASS","REVIEW"].includes(row.status)).map(row => row.message));
  if (!item.signed) blockers.push("Application is not signed. Confirm signing before marking complete.");
  if (item.uw_referral_pending) blockers.push("Underwriting referral is still pending. Wait for the UW decision before marking complete.");
  if (evaluateGroupDiscount(item).validation.status === "NOT_CONFIRMED") blockers.push("Group discount selection is not confirmed.");
  const alerts = [...runRules(item, DEFAULT_RULE_CONFIG, assessClaims(item, DEFAULT_RULE_CONFIG)), ...runPhase3Rules(item), ...reviewUploadedDocuments(item, records).alerts];
  blockers.push(...alerts.filter(row => !row.resolved && row.severity === "high").map(row => row.message));
  if (records.some(record => record.state !== "PARSED" || record.packageProgress?.status === "ANALYZING"))
    blockers.push("A document is still being read or needs review.");
  return [...new Set(blockers)];
}

export function markCaseComplete<T extends InsuranceCase>(item: T): T {
  return { ...item, status: "keyed" };
}

export function markCaseIncomplete<T extends InsuranceCase>(item: T): T {
  return { ...item, status: "incomplete" };
}

export function completionActionLabel(status: InsuranceCase["status"]) {
  return status === "keyed" ? "Mark incomplete" : "Mark complete";
}
