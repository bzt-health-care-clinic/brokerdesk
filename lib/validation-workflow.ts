export type CaseValidationStatus = "NOT_STARTED" | "IN_PROGRESS" | "COMPLETE";

// An imported case is already in the review queue even before validation starts.
export function beforeValidationStatus(item: { status: string; submission_origin?: { package_id: string } }) {
  return item.status === "in_review" && item.submission_origin?.package_id ? "in_review" : "new";
}

export function validationHasStarted(item: { validationStatus?: CaseValidationStatus }) {
  // Existing saved and fixture cases predate this field and retain their current validation behavior.
  return item.validationStatus !== "NOT_STARTED";
}
