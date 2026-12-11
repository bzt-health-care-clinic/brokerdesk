import { isIntactCarrier } from "./carrier-identity.ts";
import type { InsuranceCase, Driver } from "./insurance-types.ts";
import type { UploadedDocumentRecord, DocumentType } from "./extraction-types.ts";
import { activeParsedSources } from "./active-evidence.ts";
import { activeBoundEvidence, type IntakeEvidenceBinding } from "./intake-person-evidence.ts";

export const KEYIN_BUSINESS_ZONE = "America/Toronto";
export type KeyInDateKind = "signature" | "quote" | "mvr";
export interface RequiredSignerDate extends Partial<IntakeEvidenceBinding> {
  name: string; completed: boolean; date: string; evidence_page?: number; same_application?: true;
}
export interface RequiredSignerDates {
  names: string[]; roster_confirmed: true; entries: RequiredSignerDate[]; optional_names?: string[];
}
export const signerNameKey = (name:string) => name.normalize("NFKC").trim().replace(/\s+/g," ").toUpperCase();
export interface KeyInDateEvidence extends IntakeEvidenceBinding {
  id: string; kind: KeyInDateKind; date: string; evidence_page: number; policy_identity: string;
  auto_policy_context?: string; driver_key?: string; driver_identity?: string; required_signers?: RequiredSignerDates;
  completed_signature?: boolean; signature_audit?: boolean; signature_application?: IntakeEvidenceBinding; same_policy: true;
  verified_at: string; verified_by: string;
}
export interface KeyInDateFinding {
  id: string; kind: KeyInDateKind; label: string;
  status: "PASS" | "REVIEW" | "UNVERIFIED" | "CONFLICT" | "STOP";
  effective_date: string; actual_date?: string; days?: number;
  sources: string[]; message: string;
  same_day_acknowledgment_required?: boolean;
}
export interface SameDaySignatureOverride {
  context: string; reason: string; verified_at: string; verified_by: string;
}
export interface KeyInDateReview {
  applicable: boolean; time_zone: string;
  status: "NOT_APPLICABLE" | "PASS" | "REVIEW" | "UNVERIFIED" | "CONFLICT" | "STOP";
  can_continue: boolean; findings: KeyInDateFinding[];
}
export const isDateReviewedNewBusiness = (item: Pick<InsuranceCase,"case_type">) =>
  ["new_auto","new_home","new_condo","new_tenant"].includes(item.case_type);
export const datePolicyIdentity = (item:InsuranceCase) => {
  const norm=(value:unknown)=>String(value??"").normalize("NFKC").trim().replace(/\s+/g," ").toUpperCase();
  return JSON.stringify([item.case_type,item.policy?.company,item.policy?.policy_number,
    item.case_type==="new_auto"?(item.policy?.auto_quote_number||item.policy?.quote_number):(item.policy?.hab_quote_number||item.policy?.quote_number)].map(norm));
};

/** Current Auto sections establish scope. A quote number is a signal to review,
 * never a verified effective date. Property-only cases have no MVR requirement. */
export function autoMvrContext(item:InsuranceCase,records:UploadedDocumentRecord[]) {
  const autoTypes:DocumentType[]=["AUTO_APPLICATION","AUTO_QUOTE"];
  const candidates=records.flatMap(record=>(record.logicalDocuments??[])
    .filter(section=>section.presenceStatus==="FOUND"&&autoTypes.includes(section.documentType))
    .map(section=>({record,section})));
  const applicable=item.case_type==="new_auto"||Boolean(item.policy?.auto_quote_number?.trim())||candidates.length>0||
    (item.keyin_date_evidence??[]).some(row=>row.kind==="mvr"&&Boolean(row.auto_policy_context));
  const current=candidates.filter(({record,section})=>activeBoundEvidence({
    document_id:record.id,logical_document_id:section.id,source_sha256:record.sourceHash,
    document_type:section.documentType,start_page:section.startPage,end_page:section.endPage
  } as IntakeEvidenceBinding,records,autoTypes));
  const sources=current.flatMap(({record,section})=>activeParsedSources(record)
    .filter(source=>source.logicalDocumentId===section.id&&!source.entityId)
    .map(source=>({source,section})));
  const conflict=sources.some(({source})=>source.warnings?.some(w=>
    /CONFLICT/.test(w.code)&&(!w.field||["effectiveDate","effective_date"].includes(w.field))));
  const dates=sources.flatMap(({source,section})=>source.fieldEvidence.effectiveDate?.some(e=>
    Number.isInteger(e.page)&&e.page!>=(section.startPage??1)&&
    e.page!<=(section.endPage??section.startPage??1))?[String(source.data.effectiveDate??"")]:[]);
  const distinct=[...new Set(dates)];
  const effective=item.case_type==="new_auto"?item.policy?.effective_date??"":
    !conflict&&distinct.length===1&&calendarDate(distinct[0])?distinct[0]:"";
  const identity=JSON.stringify([effective,item.policy?.auto_quote_number??"",current.map(({record,section})=>
    [record.id,record.sourceHash,section.id,section.startPage,section.endPage]).sort()]);
  return {applicable,effective,identity,conflict:item.case_type!=="new_auto"&&(conflict||distinct.length>1)};
}

export const dateDriverKey = (driver: Driver) => String(driver.id || driver.licence_number || driver.name || "").trim();
export const dateDriverIdentity = (driver: Driver) => JSON.stringify([driver.id??"",driver.licence_number??"",driver.name??""]);
/** A readable licence contradiction cannot be overridden by picking a section
 * which has not yet been assigned. Unreadable originals still allow manual review. */
export function mvrDriverEvidenceAgrees(record:UploadedDocumentRecord|undefined, sectionId:string|undefined, driver:Driver):boolean {
  if(!record||!sectionId)return false;
  const section=record.logicalDocuments?.find(s=>s.id===sectionId&&s.documentType==="MVR");
  if(!section||section.subjectId&&section.subjectId!==dateDriverKey(driver))return false;
  const normalize=(v:unknown)=>typeof v==="string"?v.normalize("NFKC").toUpperCase().replace(/[\s-]/g,""):"";
  const expected=normalize(driver.licence_number);
  if(!expected)return true;
  const observed=activeParsedSources(record).filter(s=>s.documentType==="MVR"&&s.logicalDocumentId===sectionId)
    .flatMap(s=>["licenceNumber","licence"].map(field=>{
      const value=normalize(s.data[field]);
      return /^[A-Z0-9]{5,25}$/.test(value)&&s.fieldEvidence[field]?.some(e=>
        Number.isInteger(e.page)&&e.page!>=(section.startPage??1)&&e.page!<=(section.endPage??section.startPage??1))?value:"";
    })).filter(Boolean);
  return observed.every(value=>value===expected);
}
export function calendarDate(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return;
  const date=new Date(value+"T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0,10)===value ? value : undefined;
}
/** Calendar dates keep their printed day. Only offset-qualified signature times
 * are converted; never use server timezone, elapsed hours, or verified/importedAt. */
export function businessDate(value: unknown, kind: KeyInDateKind): string | undefined {
  const day=calendarDate(value);if(day)return day;
  if(kind!=="signature" || typeof value!=="string" ||
    !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/.test(value) ||
    !calendarDate(value.slice(0,10)))return;
  const date=new Date(value);if(!Number.isFinite(date.getTime()))return;
  const parts=new Intl.DateTimeFormat("en-CA",{timeZone:KEYIN_BUSINESS_ZONE,year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(date);
  const get=(type:string)=>parts.find(part=>part.type===type)?.value;
  return get("year")+"-"+get("month")+"-"+get("day");
}
const dayNumber=(day:string)=>Date.parse(day+"T00:00:00Z")/86400000;
export function compareKeyInDate(kind:KeyInDateKind,actual:string,effective:string):{status:KeyInDateFinding["status"];days?:number} {
  const a=businessDate(actual,kind),e=calendarDate(effective);
  if(!a||!e)return {status:"UNVERIFIED"};
  const days=dayNumber(e)-dayNumber(a);
  // Only historical MVR pull age is held; verified on/after-effective pulls pass this age rule.
  if(kind==="mvr")return {status:days>=30?"STOP":"PASS",days};
  return {status:days<0?"CONFLICT":kind==="signature"&&days===0?"REVIEW":
    days>=30?"REVIEW":"PASS",days};
}
export function sameDaySignatureContext(item:InsuranceCase) {
  return JSON.stringify([item.case_id,datePolicyIdentity(item),item.policy?.effective_date,
    item.signed_document_id,item.signed_logical_document_id,
    (item.keyin_date_evidence??[]).filter(row=>row.kind==="signature").map(row=>row.id).sort()]);
}
export const keyInDateTypes=(item:InsuranceCase,kind:KeyInDateKind):DocumentType[] => kind==="mvr"?["MVR"]:
  kind==="signature"?[item.case_type==="new_auto"?"AUTO_APPLICATION":"HAB_APPLICATION","OTHER"]:
    [item.case_type==="new_auto"?"AUTO_QUOTE":"HAB_QUOTE"];
function dateSourceValid(item:InsuranceCase,row:KeyInDateEvidence,records:UploadedDocumentRecord[]):boolean {
  if(row.policy_identity!==datePolicyIdentity(item)||row.same_policy!==true||!row.verified_at||!row.verified_by||
    !Number.isInteger(row.evidence_page)||row.evidence_page<1||
    !activeBoundEvidence(row,records,keyInDateTypes(item,row.kind)))return false;
  if(row.evidence_page<(row.start_page??1)||row.evidence_page>(row.end_page??row.start_page??1))return false;
  if(row.kind==="signature") {
    const application=row.signature_application;
    if((!row.required_signers&&row.completed_signature!==true)||item.signed!==true||!application||
      application.document_id!==item.signed_document_id||application.logical_document_id!==item.signed_logical_document_id||
      !activeBoundEvidence(application,records,[item.case_type==="new_auto"?"AUTO_APPLICATION":"HAB_APPLICATION"]))return false;
    if(row.document_type==="OTHER"?row.signature_audit!==true:
      row.document_id!==application.document_id||row.logical_document_id!==application.logical_document_id)return false;
  }
  if(row.kind==="mvr"){
    if(item.case_type!=="new_auto"&&row.auto_policy_context!==autoMvrContext(item,records).identity)return false;
    const drivers=item.drivers.filter(d=>dateDriverKey(d)===row.driver_key);
    if(drivers.length!==1||dateDriverIdentity(drivers[0])!==row.driver_identity)return false;
    const record=records.find(r=>r.id===row.document_id);
    if(!mvrDriverEvidenceAgrees(record,row.logical_document_id,drivers[0]))return false;
  }
  return true;
}
/** Aggregate only a source-confirmed roster for this current application. Different
 * whole-application dates are still compared as conflicts by the caller. */
export function requiredSignerCompletion(item:InsuranceCase,row:KeyInDateEvidence,records:UploadedDocumentRecord[]):{status:"VERIFIED"|"UNVERIFIED"|"CONFLICT";date?:string} {
  const roster=row.required_signers,app=row.signature_application;
  if(row.kind!=="signature"||!roster?.roster_confirmed||!app||!dateSourceValid(item,row,records)||
    row.document_id!==app.document_id||row.logical_document_id!==app.logical_document_id||
    !roster.names.length||roster.names.length>16||roster.names.some(name=>!signerNameKey(name))||
    new Set(roster.names.map(signerNameKey)).size!==roster.names.length)return {status:"UNVERIFIED"};
  let incomplete=false,conflict=false;const lastDays:string[]=[];
  for(const name of roster.names){
    const entries=roster.entries.filter(entry=>signerNameKey(entry.name)===signerNameKey(name));
    if(!entries.length){incomplete=true;continue;}
    const valid=entries.filter(entry=>entry.completed===true&&entry.same_application===true&&businessDate(entry.date,"signature")&&
      Number.isInteger(entry.evidence_page)&&entry.evidence_page! >=(entry.start_page??1)&&entry.evidence_page! <=(entry.end_page??entry.start_page??1)&&
      activeBoundEvidence(entry as IntakeEvidenceBinding,records,keyInDateTypes(item,"signature"))&&
      (entry.document_type==="OTHER"||(entry.document_id===app.document_id&&entry.logical_document_id===app.logical_document_id)));
    if(valid.length!==entries.length)incomplete=true;
    const days=[...new Set(valid.map(entry=>businessDate(entry.date,"signature")!))];
    if(days.length>1)conflict=true;
    if(days.length===1)lastDays.push(days[0]);
  }
  if(conflict)return {status:"CONFLICT"};
  if(incomplete||lastDays.length!==roster.names.length)return {status:"UNVERIFIED"};
  return {status:"VERIFIED",date:lastDays.sort().at(-1)};
}
export function dateEvidenceValid(item:InsuranceCase,row:KeyInDateEvidence,records:UploadedDocumentRecord[]):boolean {
  return dateSourceValid(item,row,records)&&(row.required_signers?
    requiredSignerCompletion(item,row,records).status==="VERIFIED":Boolean(businessDate(row.date,row.kind)));
}
export function reviewKeyInDates(item:InsuranceCase,records:UploadedDocumentRecord[]=[]):KeyInDateReview {
  if(!isDateReviewedNewBusiness(item))return {applicable:false,time_zone:KEYIN_BUSINESS_ZONE,status:"NOT_APPLICABLE",can_continue:true,findings:[]};
  const auto=autoMvrContext(item,records);
  const policyEffective=item.policy?.effective_date??"";
  const targets:Array<{kind:KeyInDateKind;label:string;driver?:Driver}>=[{kind:"signature",label:"Completed application signature"},{kind:"quote",label:"Quote issue date"}];
  if(auto.applicable) for(const [i,driver] of (item.drivers??[]).entries())
    targets.push({kind:"mvr",label:"MVR pulled date - Driver "+(i+1)+" ("+(driver.name||dateDriverKey(driver)||"unidentified")+")",driver});
  if(auto.applicable&&!item.drivers?.length)targets.push({kind:"mvr",label:"MVR pulled date - applicable drivers not yet identified"});
  const findings=targets.map(({kind,label,driver}):KeyInDateFinding=>{
    const effective=kind==="mvr"?auto.effective:policyEffective;
    const id=kind+(driver?":"+dateDriverKey(driver):"");
    const rows=(item.keyin_date_evidence??[]).filter(row=>row.kind===kind&&
      (kind!=="mvr"||(driver&&row.driver_key===dateDriverKey(driver))));
    const resolved=rows.map(row=>row.required_signers?requiredSignerCompletion(item,row,records):{status:"VERIFIED",date:businessDate(row.date,kind)});
    const describe=(ref:Partial<IntakeEvidenceBinding>,page:number|undefined,raw:string,local:string|undefined)=>{
      const gap=local&&calendarDate(effective)?dayNumber(effective)-dayNumber(local):undefined;
      return (records.find(record=>record.id===ref.document_id)?.fileName??ref.document_id??"No date source")+" / "+(ref.logical_document_id??"whole file")+" p."+(page??"unverified")+"; entered "+(raw||"UNVERIFIED")+"; local "+(local??"UNVERIFIED")+"; "+(gap===undefined?"gap unavailable":gap+" calendar days");
    };
    const sources=rows.flatMap((row,index)=>[describe(row,row.evidence_page,row.required_signers?"required-signer roster":row.date,resolved[index].date)+"; verified by "+row.verified_by,
      ...(row.required_signers?["Required signers (complete roster checked): "+row.required_signers.names.join(", ")+"; last completion "+(resolved[index].date??resolved[index].status),
        ...row.required_signers.entries.map(entry=>"Required signer "+entry.name+"; "+(entry.completed?"actual signature reported":"NOT SIGNED")+"; "+describe(entry,entry.evidence_page,entry.date,businessDate(entry.date,"signature"))),
        ...(row.required_signers.optional_names?.length?["Optional signatures excluded: "+row.required_signers.optional_names.join(", ")]:[])]:[])]);
    const normalized=[...new Set(resolved.map(result=>result.date).filter(Boolean))];
    const rosterConflict=kind==="signature"&&new Set(rows.filter(row=>row.required_signers).map(row=>JSON.stringify(row.required_signers!.names.map(signerNameKey).sort()))).size>1;
    const aliases=kind==="signature"?["signatureDate","signedDate"]:kind==="quote"?["quoteDate","quoteIssuedDate"]:["pulledDate"];
    const sourceConflict=(item.field_sources??[]).some(field=>
      (aliases.includes(field.canonicalField??field.field)||["effectiveDate","effective_date"].includes(field.canonicalField??field.field))&&
      field.status==="conflict"&&(!driver||!field.subjectId||field.subjectId===dateDriverKey(driver)));
    let status:KeyInDateFinding["status"]=normalized.length>1||sourceConflict||rosterConflict||(kind==="mvr"&&auto.conflict)||resolved.some(result=>result.status==="CONFLICT")?"CONFLICT":"UNVERIFIED";
    let days:number|undefined;
    if(status!=="CONFLICT"&&normalized.length===1&&rows.length&&rows.every(row=>dateEvidenceValid(item,row,records))){
      ({status,days}=compareKeyInDate(kind,normalized[0]!,effective));
    }
    const actual=normalized.length===1?normalized[0]:undefined;
    const legacy=kind==="quote"?item.intake_warning_facts?.quote_issued_date:kind==="mvr"?driver?.mvr_reply_date:undefined;
    const origin=sources.join(" | ")||(legacy?"Legacy unbound date "+legacy+" (not verified as issue/pulled date)":"No verified date source");
    const dates="actual "+(actual??(rows.map(row=>row.date).join(" / ")||"UNVERIFIED"))+"; effective "+(effective||"UNVERIFIED")+"; "+(days===undefined?"day difference unavailable":days+" calendar days")+"; source: "+origin+".";
    const sameDay=kind==="signature"&&days===0&&status==="REVIEW";
    // Exact carrier names only; unrelated carriers and policy changes keep their own rules.
    const intactStop=sameDay&&isIntactCarrier(item.policy?.company);
    if(intactStop)status="STOP";
    const override=item.same_day_signature_override;
    const acknowledged=sameDay&&!intactStop&&override?.context===sameDaySignatureContext(item)&&Boolean(override.reason&&override.verified_at&&override.verified_by);
    const prefix=intactStop?"INTACT SAME-DAY SIGNATURE / STOP":status==="STOP"?"MVR AGE / STOP":sameDay?"SAME-DAY SIGNATURE / WARNING":status==="UNVERIFIED"?"DATE UNVERIFIED":status==="CONFLICT"?"DATE CONFLICT":status==="REVIEW"?(days===30?"30-DAY BOUNDARY / REVIEW":"DATE AGE WARNING"):"DATE CHECK PASSED";
    const reason=intactStop?" Intact new business cannot have application signing completed on its effective day. This cannot be overridden, including urgent cases; submission or binding time is a separate check.":status==="STOP"?" A new MVR is required for this driver. This warning cannot be overridden.":
      sameDay?(acknowledged?" Override recorded: "+override!.reason:" Record an explicit override to continue.") :
      rosterConflict?" Required-signer lists disagree; verify the complete list in the current application.":
      kind==="mvr"&&status==="PASS"&&days!==undefined&&days<=0?" The verified MVR pulled date is on or after this Auto policy's effective day; the historical age hold does not apply.":
      days!==undefined&&days<0?" Source date is later than this policy's effective date; resolve the conflict.":
      status==="REVIEW"?" Review the original; this age finding is a warning, not a hard stop.":
      status==="UNVERIFIED"||status==="CONFLICT"?" Verify the actual completed/issued/pulled date and this policy's source; no pass is inferred.":"";
    return {id,kind,label,status,effective_date:effective,actual_date:actual,days,sources,message:prefix+": "+label+" - "+dates+reason,
      ...(sameDay&&!intactStop&&!acknowledged?{same_day_acknowledgment_required:true}:{})};
  });
  const status=(["STOP","CONFLICT","UNVERIFIED","REVIEW"] as const).find(state=>findings.some(row=>row.status===state))??"PASS";
  return {applicable:true,time_zone:KEYIN_BUSINESS_ZONE,status,
    can_continue:(status==="PASS"||status==="REVIEW")&&!findings.some(row=>row.same_day_acknowledgment_required),findings};
}
