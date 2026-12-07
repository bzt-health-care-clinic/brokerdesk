import {activeParsedSources} from "./active-evidence.ts";
import type { InsuranceCase, Vehicle } from "./insurance-types.ts";
import type { DocumentType, UploadedDocumentRecord } from "./extraction-types.ts";
import { activeBoundEvidence, type IntakeEvidenceBinding } from "./intake-person-evidence.ts";
import { normalizePolicyChangeTransactions } from "./policy-change-transactions.mjs";

export type SupportPurpose = "OPCF43" | "SIGNED_OPCF" | "DISCOUNT" | "OLD_VEHICLE";
export type DiscountKind = "DRIVER_TRAINING" | "STUDENT" | "WINTER_TIRES" | "ANTI_THEFT" | "RETIREE";
export const DISCOUNT_TYPES: readonly DiscountKind[] = ["DRIVER_TRAINING","STUDENT","WINTER_TIRES","ANTI_THEFT","RETIREE"];
export const SIGNED_OPCFS = ["28A","49","19","13C"] as const;
export type SignedOpcf = typeof SIGNED_OPCFS[number];
export interface IntakeSupportProof extends IntakeEvidenceBinding {
  purpose: SupportPurpose;
  code: string;
  subject_key: string;
  vehicle_vin?: string; // OPCF 43 support is valid only for this current VIN.
  signature_page?: number;
  signer_name?: string;
  verified_at: string;
  verified_by: string;
}
/** Server-owned vehicle selection for a policy-level OPCF 43 on a multi-vehicle case. */
export interface Opcf43VehicleAssignment {
  vehicle_key: string;
  vehicle_vin: string;
  verified_at: string;
  verified_by: string;
}
export interface SelectedDiscount {
  kind: DiscountKind;
  subject_key: string;
}
export interface DiscountSelectionReview {
  reviewed_at: string;
  reviewed_by: string;
  selections: SelectedDiscount[];
}
export interface IntakeWarningFacts {
  quote_issued_date?: string;
  quote_bound?: boolean;
  planned_bind_date?: string;
  vehicle_physical_damage?: Array<{ vehicle_key: string; selected: boolean }>;
}
export interface SupportIssue {
  code: string;
  message: string;
  field?: string;
  vehicle_id?: string;
  document_id?: string;
}
export const proofKey = (p: Pick<IntakeSupportProof,"purpose"|"code"|"subject_key">) =>
  [p.purpose, p.code.toUpperCase(), p.subject_key].join("|");

/** Never match arbitrary text or PDF filenames. These are explicitly selected structured policy fields. */
export function selectedOpcfCodes(item: InsuranceCase): {code:string; subject_key?:string}[] {
  const rows: Array<{code:string;subject_key?:string}> = [];
  const fromValue = (value: unknown, subject_key?:string) => {
    if (typeof value !== "string") return;
    const normalized = value.toUpperCase().replace(/[\u2010-\u2015]/g,"-");
    const pattern = /(?:^|[^A-Z0-9])(?:OPCF[\s\-]*)?(43|28A|49|19|13C)(?![A-Z0-9])/g;
    for (const match of normalized.matchAll(pattern)) rows.push({code:match[1],...(subject_key ? {subject_key}: {})});
  };
  for (const entry of item.coverage?.endorsements ?? []) fromValue(entry);
  for (const entry of item.policy_change?.endorsement_changes ?? []) {
    if (entry.action === "REMOVE" ||
      entry.new_status === "DECLINED" || entry.new_status === "NOT_ELIGIBLE" ||
      entry.new_status === "REMOVED") continue;
    fromValue(entry.endorsement,entry.vehicle);
  }
  // Explicit per-vehicle transactions take precedence over ambiguous policy-level listings.
  const specific=new Set(rows.filter(entry=>entry.subject_key).map(entry=>entry.code));
  return [...new Map(rows.filter(entry=>entry.subject_key || !specific.has(entry.code))
    .map(entry => [entry.code+"|"+(entry.subject_key??""),entry])).values()];
}
export function vehicleKey(vehicle: Vehicle): string {
  return String(vehicle.id || vehicle.vin || "").trim();
}
export function availableSubjectKeys(item: InsuranceCase, type: "VEHICLE"|"DRIVER"): string[] {
  if (type === "VEHICLE") {
    const keys=(item.vehicles??[]).map(vehicleKey);
    return keys.length === new Set(keys.map(k=>k.toUpperCase())).size && keys.every(Boolean) ? keys : [];
  }
  const keys=(item.drivers??[]).map(driver => String(driver.id || driver.name || "").trim());
  return keys.length === new Set(keys.map(v=>v.toUpperCase())).size && keys.every(Boolean) ? keys : [];
}
export function expectedDiscountSubjectType(kind: DiscountKind): "VEHICLE"|"DRIVER" {
  return kind==="WINTER_TIRES"||kind==="ANTI_THEFT"?"VEHICLE":"DRIVER";
}
export function allowedSupportDocumentTypes(purpose: SupportPurpose, code: string): DocumentType[] {
  switch(purpose) {
    case "OPCF43": return code==="43" ? ["BILL_OF_SALE"] : [];
    case "SIGNED_OPCF": return (SIGNED_OPCFS as readonly string[]).includes(code) ? ["OPCF_FORM","POLICY_CHANGE"] : [];
    case "OLD_VEHICLE": return code==="PHYSICAL_DAMAGE" ? ["VEHICLE_PHOTO","SAFETY_INSPECTION"] : [];
    case "DISCOUNT":
      switch(code) {
        case "DRIVER_TRAINING": return ["DRIVER_TRAINING_CERTIFICATE"];
        case "STUDENT": return ["STUDENT_PROOF"];
        case "WINTER_TIRES": return ["WINTER_TIRE_PROOF"];
        case "ANTI_THEFT": return ["ANTI_THEFT_PROOF"];
        case "RETIREE": return ["RETIREMENT_PROOF"];
        default: return [];
      }
  }
}
export function proofEvidenceValid(proof: IntakeSupportProof | undefined, records: UploadedDocumentRecord[]): boolean {
  if (!proof || !proof.verified_at || !proof.verified_by ||
    !allowedSupportDocumentTypes(proof.purpose,proof.code).length ||
    !activeBoundEvidence(proof,records,allowedSupportDocumentTypes(proof.purpose,proof.code))) return false;
  if (proof.purpose === "SIGNED_OPCF") return Boolean(
    proof.logical_document_id && proof.signer_name && Number.isInteger(proof.signature_page) &&
    Number.isInteger(proof.start_page) && Number.isInteger(proof.end_page) &&
    proof.signature_page! >= proof.start_page! && proof.signature_page! <= proof.end_page!);
  return true;
}
const anyValid = (proofs: IntakeSupportProof[], records: UploadedDocumentRecord[],
  purpose: SupportPurpose, code: string, subject_key?:string) =>
  proofs.some(p => p.purpose===purpose && p.code===code &&
    (subject_key===undefined || p.subject_key.toUpperCase()===subject_key.toUpperCase()) &&
    !proofs.some(other=>other!==p && other.purpose===purpose && other.code===code &&
      other.subject_key.toUpperCase()!==p.subject_key.toUpperCase() && other.document_id===p.document_id &&
      other.logical_document_id===p.logical_document_id) &&
    proofEvidenceValid(p,records));
const normalizedVehicleRef=(value:unknown)=>typeof value==="string"?value.normalize("NFKC").trim().toUpperCase():"";
export function currentOpcf43Vehicle(item:InsuranceCase,reference:unknown):Vehicle|undefined {
  const key=normalizedVehicleRef(reference),vehicles=item.vehicles??[];
  const matching=vehicles.filter(vehicle=>key&&[normalizedVehicleRef(vehicle.id),normalizedVehicleRef(vehicle.vin)].includes(key));
  if(matching.length!==1)return;
  const vehicle=matching[0],vin=normalizedVehicleRef(vehicle.vin);
  if(!/^[A-Z0-9]{17}$/.test(vin)||vehicles.filter(candidate=>normalizedVehicleRef(candidate.vin)===vin).length!==1||
    (vehicle.id&&vehicles.filter(candidate=>[normalizedVehicleRef(candidate.id),normalizedVehicleRef(candidate.vin)].includes(normalizedVehicleRef(vehicle.id))).length!==1))return;
  return vehicle;
}
export function opcf43SourceMatchesVehicle(item:InsuranceCase,subject:string,records:UploadedDocumentRecord[],documentId?:string,sectionId?:string):boolean {
  const vehicle=currentOpcf43Vehicle(item,subject),record=records.find(record=>record.id===documentId),section=record?.logicalDocuments?.find(row=>row.id===sectionId);
  if(!vehicle||!record||section?.subjectType!=="VEHICLE"||currentOpcf43Vehicle(item,section.subjectId)!==vehicle)return false;
  const observed=activeParsedSources(record).filter(source=>source.documentType==="BILL_OF_SALE"&&(!source.logicalDocumentId||source.logicalDocumentId===sectionId))
    .map(source=>normalizedVehicleRef(source.data?.vin).replace(/[\s-]/g,"")).filter(Boolean);
  // An explicit section association never overrides contradictory active VIN facts.
  return observed.every(vin=>vin===normalizedVehicleRef(vehicle.vin));
}
export function opcf43BillOfSaleValid(item:InsuranceCase,proof:IntakeSupportProof,records:UploadedDocumentRecord[]):boolean {
  const vehicle=currentOpcf43Vehicle(item,proof.subject_key);
  return Boolean(vehicle&&proof.purpose==="OPCF43"&&proof.code==="43"&&proof.document_type==="BILL_OF_SALE"&&
    normalizedVehicleRef(proof.vehicle_vin)===normalizedVehicleRef(vehicle.vin)&&proofEvidenceValid(proof,records)&&
    opcf43SourceMatchesVehicle(item,proof.subject_key,records,proof.document_id,proof.logical_document_id));
}
/** Current additions only: historical policy coverage and reused IDs do not
 * turn an unrelated operation/replacement into a new OPCF 43 request. */
function currentOpcf43Additions(item:InsuranceCase):Vehicle[] {
  if(!["new_auto","auto_policy_change"].includes(item.case_type))return [];
  const types=normalizePolicyChangeTransactions(item.policy_change?.requested_action??"",item.policy_change?.transaction_types??[]);
  const replacement=types.includes("VEHICLE_SUBSTITUTION")||types.includes("ADD_VEHICLE");
  const marker=(value:unknown)=>typeof value==="string"&&/(?:^|[^A-Z0-9])(?:OPCF[\s-]*)?43(?![A-Z0-9])/i.test(value.toUpperCase().replace(/[\u2010-\u2015]/g,"-"));
  const rows=(item.policy_change?.endorsement_changes??[]).filter(row=>marker(row.endorsement));
  const additions=rows.filter(row=>row.action==="ADD"&&!["DECLINED","NOT_ELIGIBLE","REMOVED"].includes(row.new_status??""));
  const assignment=item.intake_opcf43_vehicle_target;
  const formal=assignment?.verified_at&&assignment.verified_by?currentOpcf43Vehicle(item,assignment.vehicle_key):undefined;
  const formalCurrent=formal&&normalizedVehicleRef(formal.vin)===normalizedVehicleRef(assignment?.vehicle_vin)?formal:undefined;
  const policyTarget=()=>formalCurrent??(!replacement&&item.vehicles.length===1?currentOpcf43Vehicle(item,vehicleKey(item.vehicles[0])):undefined);
  const targets=additions.map(row=>{
    if(!row.vehicle)return policyTarget();
    const vehicle=currentOpcf43Vehicle(item,row.vehicle);
    return vehicle&&(!replacement||normalizedVehicleRef(row.vehicle)===normalizedVehicleRef(vehicle.vin))?vehicle:undefined;
  }).filter((vehicle):vehicle is Vehicle=>Boolean(vehicle));
  if(item.case_type==="new_auto"&&(item.coverage?.endorsements??[]).some(marker)){const vehicle=policyTarget();if(vehicle)targets.push(vehicle);}
  return [...new Set(targets)];
}
export function opcf43UsedVehicleStops(item:InsuranceCase):SupportIssue[] {
  return currentOpcf43Additions(item).filter(vehicle=>/^used$/i.test(vehicle.purchase_condition?.trim()??"")&&
    !(item.field_sources??[]).some(field=>["purchaseCondition","purchase_condition"].includes(field.canonicalField??field.field)&&field.status==="conflict"&&(!field.subjectId||currentOpcf43Vehicle(item,field.subjectId)===vehicle)))
    .map(vehicle=>({code:"OPCF43_USED_VEHICLE_STOP",message:"ERROR / STOP: OPCF 43 is actually requested/selected as an addition for USED vehicle "+vehicleKey(vehicle)+" (VIN "+vehicle.vin+"). Grace's Key-in rule permits factory-new vehicles only. Do not mark Ready or Keyed. Save/correct/review the draft; coverage has not been removed.",field:"vehicles.purchase_condition",vehicle_id:vehicleKey(vehicle)}));
}
export function opcf43ConditionNotices(item:InsuranceCase):SupportIssue[] {
  return currentOpcf43Additions(item).filter(vehicle=>!(/^(?:used|new|brand[ -]new|factory[ -]new)$/i.test(vehicle.purchase_condition?.trim()??""))||
    (item.field_sources??[]).some(field=>["purchaseCondition","purchase_condition"].includes(field.canonicalField??field.field)&&field.status==="conflict"&&(!field.subjectId||currentOpcf43Vehicle(item,field.subjectId)===vehicle)))
    .map(vehicle=>({code:"OPCF43_NEWNESS_UNVERIFIED",message:"OPCF 43 factory-new status is UNVERIFIED for "+vehicleKey(vehicle)+" (VIN "+vehicle.vin+"). Check reliable evidence; a Bill of Sale or 'new to the insured' alone does not establish factory-new eligibility. This is not the confirmed-USED STOP.",field:"vehicles.purchase_condition",vehicle_id:vehicleKey(vehicle)}));
}
export function checkOpcfSupport(item: InsuranceCase, records: UploadedDocumentRecord[]): SupportIssue[] {
  const findings: SupportIssue[]=[];
  const selections=selectedOpcfCodes(item);
  const proofs=item.intake_support_evidence??[];
  const vehicles=availableSubjectKeys(item,"VEHICLE");
  for (const selection of selections) {
    const {code}=selection;
    if (code==="43") {
      const explicit=selection.subject_key;
      const assignment=item.intake_opcf43_vehicle_target;
      const assignedVehicle=assignment?.verified_at && assignment.verified_by ?
        (item.vehicles??[]).find(vehicle=>
          vehicleKey(vehicle).toUpperCase()===assignment.vehicle_key.toUpperCase() &&
          String(vehicle.vin??"").toUpperCase()===assignment.vehicle_vin.toUpperCase()) : undefined;
      const explicitVehicle=explicit?currentOpcf43Vehicle(item,explicit):undefined;
      const target=explicit ? explicitVehicle&&vehicleKey(explicitVehicle) :
        (vehicles.length===1 ? vehicles[0] :
          assignedVehicle && vehicles.find(v=>v.toUpperCase()===vehicleKey(assignedVehicle).toUpperCase()));
      if (explicit && !target) {
        findings.push({code:"INTAKE_OPCF43_VEHICLE",message:"OPCF 43 target vehicle is not a uniquely identified current vehicle.",field:"policy_change.endorsement_changes"});
      } else if (!target) {
        findings.push({code:"INTAKE_OPCF43_VEHICLE_UNCONFIRMED",
          message:"Multi-vehicle OPCF 43 requires an explicitly saved vehicle assignment; Bill of Sale on any other car cannot release this gate.",
          field:"intake_opcf43_vehicle_target"});
      } else if (!currentOpcf43Vehicle(item,target)||!proofs.some(proof=>proof.subject_key.toUpperCase()===target.toUpperCase()&&opcf43BillOfSaleValid(item,proof,records))) {
        findings.push({code:"INTAKE_OPCF43_PROOF",message:"Selected OPCF 43 requires its target vehicle's active, verified Bill of Sale (vehicle "+target+"). Missing, unassigned or mismatched evidence is UNVERIFIED; Lease Agreement and Ownership are not substitutes.",field:"intake_support_evidence",vehicle_id:target});
      }
      continue;
    }
    const subject=selection.subject_key;
    const validSubject = !subject || vehicles.some(v=>v.toUpperCase()===subject.toUpperCase());
    if (!validSubject) {
      findings.push({code:"INTAKE_OPCF_SIGNED_VEHICLE",message:"Selected OPCF "+code+" has an unknown vehicle target.",field:"policy_change.endorsement_changes"});
    } else if (!anyValid(proofs,records,"SIGNED_OPCF",code,subject)) {
      findings.push({code:"INTAKE_OPCF_SIGNED_PROOF",message:"Selected OPCF "+code+" requires manually verified signed endorsement evidence with a linked signature page.",field:"intake_support_evidence",...(subject?{vehicle_id:subject}:{})});
    }
  }
  return findings;
}
export function checkDiscountSupport(item: InsuranceCase, records: UploadedDocumentRecord[]): SupportIssue[] {
  const issues: SupportIssue[]=[];
  const reviewed=item.intake_discount_review;
  if (!reviewed) return issues; // Only actually selected discounts create proof requirements.
  if (!reviewed.reviewed_at || !reviewed.reviewed_by || !Array.isArray(reviewed.selections)) {
    return [{code:"INTAKE_DISCOUNT_REVIEW_INVALID",message:"Discount selections need a valid broker review.",field:"intake_discount_review"}];
  }
  const proofs=item.intake_support_evidence??[];
  const seen=new Set<string>();
  for (const selection of reviewed.selections) {
    if (!(DISCOUNT_TYPES as readonly string[]).includes(selection.kind)) {
      issues.push({code:"INTAKE_DISCOUNT_KIND_INVALID",message:"Discount type is not supported.",field:"intake_discount_review"});continue;
    }
    const key=selection.kind+"|"+String(selection.subject_key??"").toUpperCase();
    const subject=availableSubjectKeys(item,expectedDiscountSubjectType(selection.kind));
    if (seen.has(key) || !subject.some(value=>value.toUpperCase()===String(selection.subject_key??"").toUpperCase())) {
      issues.push({code:"INTAKE_DISCOUNT_TARGET_INVALID",message:selection.kind+" must be assigned once to an active "+expectedDiscountSubjectType(selection.kind).toLowerCase()+".",field:"intake_discount_review"});continue;
    }
    seen.add(key);
    if (!anyValid(proofs,records,"DISCOUNT",selection.kind,selection.subject_key)) {
      issues.push({code:"INTAKE_DISCOUNT_PROOF",message:"Selected "+selection.kind.replaceAll("_"," ")+" discount requires an active supporting document linked to "+selection.subject_key+".",field:"intake_support_evidence",vehicle_id:expectedDiscountSubjectType(selection.kind)==="VEHICLE"?selection.subject_key:undefined});
    }
  }
  return issues;
}
function calendarUtc(text?:string):number|undefined {
  if (!text || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return undefined;
  const date=new Date(text+"T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0,10)===text ? date.getTime() : undefined;
}
export function validCalendarDate(text:string):boolean {
  try{return calendarUtc(text)!==undefined;}catch{return false;}
}
function vehicleAdvisories(item: InsuranceCase): SupportIssue[] {
  const newBusiness = item.case_type === "new_auto";
  if (!newBusiness && item.case_type !== "auto_policy_change") return [];
  const change = item.policy_change;
  const types = normalizePolicyChangeTransactions(change?.requested_action ?? "", change?.transaction_types ?? []);
  const isAdding = types.includes("ADD_VEHICLE") || types.includes("VEHICLE_SUBSTITUTION");
  const keyOf = (value: unknown) => typeof value === "string" ? value.normalize("NFKC").trim().toUpperCase().replace(/[\u2010-\u2015]/g,"-") : "";
  const vehicles = item.vehicles ?? [];
  const matches = (vehicle: Vehicle, value: unknown) => Boolean(keyOf(value)) &&
    [keyOf(vehicle.id), keyOf(vehicle.vin)].includes(keyOf(value));
  const uniqueTarget = (vehicle: Vehicle, value: unknown) =>
    matches(vehicle, value) && vehicles.filter(candidate => matches(candidate, value)).length === 1;
  const isAddAction = (type: string) => type === "ADD_VEHICLE" || type === "VEHICLE_SUBSTITUTION";
  const targetChanges = (change?.requested_changes ?? []).filter(row => isAddAction(row.type));
  const hasParty = (party: Vehicle["lessor"]) => Boolean(keyOf(party?.name) || keyOf(party?.address));
  const selections = selectedOpcfCodes(item).filter(selection => selection.code === "43");
  const is43 = (value: string) => /(?:^|[^A-Z0-9])(?:OPCF[\s-]*)?43(?![A-Z0-9])/.test(keyOf(value));
  const decisions = (change?.endorsement_changes ?? []).filter(row => is43(row.endorsement));
  const excluded = (row: typeof decisions[number]) => row.action === "REMOVE" ||
    ["DECLINED","NOT_ELIGIBLE","REMOVED"].includes(row.new_status ?? "");
  const exclusions = decisions.filter(excluded);
  // Raw policy selections are kept separate from per-vehicle selections. A saved
  // assignment supplies a VIN snapshot; an old endorsement row's ID does not.
  const policySelected = (item.coverage?.endorsements ?? []).some(is43) ||
    decisions.some(row => !row.vehicle && !excluded(row));
  const proposedVin = (value: unknown) => {
    const key = keyOf(typeof value === "object" && value !== null ? (value as {vin?: string}).vin : value);
    return /^[A-Z0-9]{17}$/.test(key) ? key : "";
  };
  const targets = targetChanges.map(row => {
    const vin = proposedVin(row.new_value);
    const candidates = vehicles.filter(vehicle => row.subject_id
      ? uniqueTarget(vehicle,row.subject_id) && (!vin || uniqueTarget(vehicle,vin))
      : uniqueTarget(vehicle,vin || row.new_value));
    return {row, candidates};
  });
  const warnings: SupportIssue[] = [];
  const offers: SupportIssue[] = [];
  if (isAdding && (targets.some(target => target.candidates.length !== 1) ||
    (!targets.length && !vehicles.some(vehicle => uniqueTarget(vehicle,change?.vin))))) {
    warnings.push({code:"INTAKE_OPCF43_IDENTITY_REVIEW",
      message:"Manual review: the added or replacement vehicle identity is missing, conflicting or not unique. Reconcile the transaction vehicle ID and current VIN before deciding OPCF 43; no current selection or refusal has been inferred.",
      field:"policy_change.requested_changes"});
  }
  for (const [index, vehicle] of vehicles.entries()) {
    const key = vehicleKey(vehicle);
    const label = "Vehicle " + (index + 1) + (vehicle.make || vehicle.model ? " (" + [vehicle.make, vehicle.model].filter(Boolean).join(" ") + ")" : "");
    const vin = keyOf(vehicle.vin);
    const ownership = vehicle.ownership;
    const ownershipVin = keyOf(ownership?.vin);
    const uniqueIdentity = Boolean(vin) && uniqueTarget(vehicle,vin) && (!vehicle.id || uniqueTarget(vehicle,vehicle.id));
    const ownershipMismatch = Boolean(vin && ownershipVin && ownershipVin !== vin);
    // Ownership.received and a subject ID alone are not a content-bound party
    // attestation. Do not adopt roles or names from an unverified association.
    const adoptedOwnership = ownership && uniqueIdentity && ownershipVin === vin ? ownership : undefined;
    const leased = vehicle.leased === true || hasParty(vehicle.lessor) || adoptedOwnership?.leased === true || hasParty(adoptedOwnership?.lessor);
    const lien = hasParty(vehicle.lienholder) || hasParty(adoptedOwnership?.lienholder);
    const ownershipContext = ownership && (leased || lien || ownership.received || ownershipVin ||
      ownership.leased === true || hasParty(ownership.lessor) || hasParty(ownership.lienholder));
    const ownershipIssue = ownershipContext && !adoptedOwnership
      ? "Manual review of vehicle identity is required: " + (ownershipMismatch
        ? "Ownership VIN is inconsistent with the current vehicle VIN. "
        : !vin || !ownershipVin ? "Ownership association is unverified because a current vehicle VIN or Ownership VIN is missing. "
          : "Ownership association is unverified because the VIN or vehicle ID is not unique. ") +
        "Ownership roles and names remain unverified and have not been adopted."
      : "";
    if (leased || lien || ownershipIssue) {
      const party = leased && lien ? "the lessor and lienholder" : leased ? "the lessor" : "the lienholder";
      const names = [
        ...(leased ? [["Lessor", vehicle.lessor?.name, adoptedOwnership?.lessor?.name]] : []),
        ...(lien ? [["Lienholder", vehicle.lienholder?.name, adoptedOwnership?.lienholder?.name]] : []),
      ];
      const facts = (value: unknown) => keyOf(value).replace(/[.,'\u2019]/g,"").replace(/[-\s]+/g," ").trim();
      const issues = names.flatMap(([role, entry, ownershipName]) => {
        const a = facts(entry), b = facts(ownershipName);
        if (!a && !b) return [role + " name is missing."];
        if (a && b && a !== b) return [role + " names conflict between the vehicle record and Ownership."];
        return [];
      });
      if (ownershipIssue) issues.push(ownershipIssue);
      else if (!uniqueIdentity) issues.push("Manual review of vehicle identity is required: VIN or vehicle ID is missing or not unique.");
      warnings.push({code:"INTAKE_LESSOR_LIENHOLDER_REVIEW",
        message:"Important: " + label + (vin ? " (VIN " + vin + ")" : " (VIN not recorded)") + ". " +
          (issues.length ? issues.join(" ") + " " : "") + (leased || lien
            ? "Confirm and list " + party + " and verify the coverage and endorsements required by the carrier and the lease or financing agreement, including whether OPCF 43 is required."
            : "Confirm the correct Ownership association before determining contractual roles."),
        field:"vehicles."+index,vehicle_id:key});
    }
    const affectedRows = targets.filter(target => target.candidates.includes(vehicle)).map(target => target.row);
    const fallbackTarget = !targetChanges.length && uniqueTarget(vehicle,change?.vin);
    const added = newBusiness || (isAdding && (affectedRows.length > 0 || fallbackTarget));
    const replacement = affectedRows.some(row => row.type === "VEHICLE_SUBSTITUTION") ||
      (fallbackTarget && types.includes("VEHICLE_SUBSTITUTION"));
    const assignment = item.intake_opcf43_vehicle_target;
    const assignedHere = Boolean(assignment && (matches(vehicle,assignment.vehicle_key) || matches(vehicle,assignment.vehicle_vin)));
    const hasOpcfContext = assignedHere || (policySelected && (!assignment || assignedHere)) ||
      decisions.some(row => row.vehicle ? matches(vehicle,row.vehicle) : excluded(row) || !assignment || assignedHere);
    // An ordinary VIN correction must not create an offer, but it must still
    // expose existing OPCF identity/decision conflicts after a saved reload.
    if ((!added && !hasOpcfContext) || targets.some(target => target.candidates.length !== 1 &&
      (matches(vehicle,target.row.subject_id) || matches(vehicle,proposedVin(target.row.new_value))))) continue;
    const formalTarget = Boolean(assignment?.verified_by && assignment.verified_at && vin &&
      uniqueTarget(vehicle,assignment.vehicle_key) && keyOf(assignment.vehicle_vin) === vin && uniqueTarget(vehicle,vin));
    // Never retroactively attach ID-only history to a new physical vehicle. Only
    // a unique current VIN, or a policy selection with its formal key+VIN target,
    // confirms a replacement selection. Non-substitution VIN corrections retain
    // their existing ID-based behavior. This advisory never changes support gates.
    const alreadyRequested = replacement
      ? decisions.some(row => !excluded(row) && Boolean(vin) && keyOf(row.vehicle) === vin && uniqueTarget(vehicle,vin)) || (policySelected && formalTarget)
      : (policySelected && formalTarget) || selections.some(selection => selection.subject_key ? uniqueTarget(vehicle,selection.subject_key)
        : !assignment || formalTarget);
    const expresslyExcluded = exclusions.some(row => replacement
      ? Boolean(vin) && keyOf(row.vehicle) === vin && uniqueTarget(vehicle,vin)
      : !row.vehicle || uniqueTarget(vehicle,row.vehicle));
    const ambiguous = !uniqueIdentity || ownershipMismatch ||
      (assignment && vehicles.some(other => other !== vehicle &&
        ((matches(vehicle,assignment.vehicle_key) && matches(other,assignment.vehicle_vin)) ||
          (matches(vehicle,assignment.vehicle_vin) && matches(other,assignment.vehicle_key)))));
    if (ambiguous || (alreadyRequested && expresslyExcluded)) {
      warnings.push({code:"INTAKE_OPCF43_IDENTITY_REVIEW",
        message:"Manual OPCF 43 review: " + label + (vin ? " (VIN " + vin + ")" : " (VIN not recorded)") +
          (ownershipMismatch ? " has inconsistent current vehicle and Ownership VIN evidence."
            : ambiguous ? " has conflicting or non-unique vehicle identity." : " has conflicting OPCF 43 selection and refusal records.") +
          " Reconcile the current vehicle and decisions; no current selection or refusal has been inferred.",
        field:"vehicles."+index,vehicle_id:key});
      continue;
    }
    if (added && /^(?:new|brand[ -]new|factory[ -]new)$/i.test(vehicle.purchase_condition?.trim() ?? "") && !alreadyRequested && !expresslyExcluded) {
      offers.push({code:"INTAKE_OPCF43_AVAILABLE_REVIEW",
        message:label + (vin ? " (VIN " + vin + ")" : "") + " is marked new and OPCF 43 is not confirmed for this vehicle. Consider offering it and confirm the carrier's eligibility before adding it.",
        field:"vehicles."+index+".purchase_condition",vehicle_id:key});
    }
  }
  return [...warnings, ...offers];
}
export function evaluateIntakeWarnings(item:InsuranceCase, records:UploadedDocumentRecord[],
  evaluatedOn=new Date().toISOString().slice(0,10)):SupportIssue[] {
  const warnings = vehicleAdvisories(item);
  const facts=item.intake_warning_facts;
  if (!facts) return warnings;
  const referenceDate=calendarUtc(item.policy_change?.change_effective_date || item.policy?.effective_date);
  const referenceYear=referenceDate===undefined?undefined:new Date(referenceDate).getUTCFullYear();
  const proofs=item.intake_support_evidence??[];
  for (const [index,vehicle] of (item.vehicles??[]).entries()) {
    const key=vehicleKey(vehicle);
    const damage=facts.vehicle_physical_damage?.find(v=>v.vehicle_key===key)?.selected;
    if (damage!==true || referenceYear===undefined || !Number.isInteger(vehicle.year) ||
      vehicle.year<1900 || vehicle.year>referenceYear || referenceYear-vehicle.year<15) continue;
    if (!anyValid(proofs,records,"OLD_VEHICLE","PHYSICAL_DAMAGE",key))
      warnings.push({code:"INTAKE_OLD_VEHICLE_PHYSICAL_DAMAGE",message:"Vehicle "+(index+1)+" ("+vehicle.year+") is at least 15 years old with selected Physical Damage; obtain relevant vehicle photos or safety inspection.",field:"intake_warning_facts.vehicle_physical_damage",vehicle_id:key});
  }
  if (["new_auto","new_home","new_condo","new_tenant"].includes(item.case_type)) return warnings;
  if (facts.quote_bound !== false || !validCalendarDate(facts.quote_issued_date??"") ||
    !validCalendarDate(evaluatedOn)) return warnings;
  const issued=calendarUtc(facts.quote_issued_date)!;
  const current=calendarUtc(evaluatedOn)!;
  const planned=validCalendarDate(facts.planned_bind_date??"")?calendarUtc(facts.planned_bind_date):undefined;
  const assessment=Math.max(current,planned??current);
  const age=Math.floor((assessment-issued)/86400000);
  const max=/\bmax\b/i.test(item.policy?.company??"");
  const threshold=max?60:30;
  if (age>threshold) warnings.push({code:"INTAKE_QUOTE_AGE",
    message:"Unbound "+(max?"Max ":"")+"quote "+(assessment>current?"will be ":"is ")+age+
      " days old "+(assessment>current?"on the planned bind date ":"")+
      "(threshold "+threshold+" days); refresh or confirm current terms before binding.",
    field:"intake_warning_facts.quote_issued_date"});
  return warnings;
}
