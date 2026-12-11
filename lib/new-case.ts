import type { InsuranceCase } from "./insurance-types.ts";
import { createBlankAutoCase, createBlankHabCase, createBlankPolicyChangeCase } from "./case-factories.ts";

export type NewCaseType = "AUTO" | "HAB" | "CONDO" | "TENANT" | "POLICY_CHANGE" | "HOME_POLICY_CHANGE";

export function createBlankCaseForType(type: NewCaseType): InsuranceCase {
  if (type === "HAB") return createBlankHabCase();
  if (type === "CONDO" || type === "TENANT") {
    const item=createBlankHabCase();
    item.case_type=type === "CONDO" ? "new_condo" : "new_tenant";
    item.label=type === "CONDO" ? "New Condo case" : "New Tenant case";
    return item;
  }
  if (type === "POLICY_CHANGE") return createBlankPolicyChangeCase();
  if (type === "HOME_POLICY_CHANGE") {
    const item=createBlankHabCase();
    item.case_type="home_policy_change";item.label="New Home Policy Change";
    item.documents=item.documents.map(document=>({...document,required:false}));
    item.policy_change=createBlankPolicyChangeCase().policy_change;
    return item;
  }
  return createBlankAutoCase();
}
