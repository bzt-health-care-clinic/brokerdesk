import type { InsuranceCase } from "./insurance-types.ts";
import type { UploadedDocumentRecord, ParsedSource } from "./extraction-types.ts";
import { activeParsedSources } from "./active-evidence.ts";
import { calendarDate } from "./keyin-date-review.ts";
import { normalizePolicyChangeTransactions } from "./policy-change.ts";

export type NewAppsKind = "NB" | "PCH" | "CANC" | "";
export interface SubjectDraft { kind: NewAppsKind; insurer: string; effectiveDate: string; clientCode: string; policyNumbers: string; detail: string; line: string; confirmed: boolean }
export interface SubjectRow { id: string; draft: SubjectDraft; sources: string[]; issues: string[] }
export interface NewAppsFile { id: string; name: string; sha256: string; size: number; eligible: boolean; selected: boolean; notice: string }
export interface NewAppsPreview { caseId: string; snapshot: string; files: NewAppsFile[]; rows: SubjectRow[]; issues: string[]; knownQuoteNumbers: string[] }
export interface FormBinding { documentId: string; logicalId?: string }
const clean=(v:unknown)=>typeof v==="string"?v.normalize("NFKC").trim().replace(/\s+/g," "):"";
const key=(v:string)=>clean(v).toUpperCase();
const unique=(values:string[])=>[...new Map(values.filter(Boolean).map(v=>[key(v),v])).values()];
const defaults=new Set(["AUTO_APPLICATION","HAB_APPLICATION","AUTO_QUOTE","HAB_QUOTE","OWNERSHIP","BILL_OF_SALE","MVR","DASH","POLICY_CHANGE","CANCELLATION_REQUEST","OPCF_FORM","LEASE_DOCUMENT","FINANCE_DOCUMENT","MORTGAGE_DOCUMENT","VEHICLE_PHOTO","SAFETY_INSPECTION","DRIVER_TRAINING_CERTIFICATE","PRIOR_AUTO_POLICY","PRIOR_PROPERTY_POLICY"]);
export function newAppsFiles(records:UploadedDocumentRecord[]):NewAppsFile[]{return records.map(r=>{
  const types=[r.documentType,...(r.logicalDocuments??[]).filter(s=>s.presenceStatus==="FOUND").map(s=>s.documentType)];
  const eligible=Boolean(r.sourceHash&&r.currentSourceHash!=="MISSING"&&(!r.currentSourceHash||r.currentSourceHash===r.sourceHash)&&!r.staleExtraction);
  const sensitive=types.some(t=>["PAYMENT_AUTHORIZATION","VOID_CHEQUE"].includes(t))||/bank|cheque|credit.?card|payment/i.test(r.fileName);
  const standard=types.every(t=>defaults.has(t));
  return{id:r.id,name:r.originalFileName||r.fileName,sha256:r.sourceHash||"",size:r.size,eligible,selected:eligible&&standard&&!sensitive,
    notice:!eligible?"Changed, stale or unavailable original: excluded.":sensitive?"Banking/payment file: unchecked; include only deliberately.":!standard?"Unclassified/internal/support file: unchecked; inspect before selecting.":"Original file; no PDF rewriting."};
});}
function isoDay(value:unknown){const text=clean(value);if(calendarDate(text))return text;const m=text.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);return m?calendarDate(m[3]+"-"+m[1]+"-"+m[2]):undefined;}
interface Form { type:string; signed:boolean; source:string; dates:string[]; policies:string[]; policyScopes:{policy:string;line:string}[]; insurers:string[]; clients:string[]; details:string[]; lines:string[]; issues:string[]; dateUnverified:boolean }
// Exact labels within one current physical source/section only. Never use a signature/submission date or free-text inference.
function labelled(text:string,labels:string[]){const wanted=new Set(labels.map(key));return text.split(/\r?\n/).flatMap(line=>{const m=line.match(/^\s*([^:]{1,65}):\s*(\S.*?)\s*$/);return m&&wanted.has(key(m[1]))?[clean(m[2])]:[];});}
const lineName=(text:string)=>({AUTO:"Auto Only","AUTO ONLY":"Auto Only",HOME:"Home Only",PROPERTY:"Home Only",HAB:"Home Only","HOME ONLY":"Home Only","HOME & AUTO":"Home & Auto","AUTO & HOME":"Home & Auto"}[key(text)]??"");
// Only exact current identifiers with a physical source/section, plus saved Case quote fields.
// This context stays outside editable subject fields and is also used after manual correction.
function knownNewAppsQuoteNumbers(item:InsuranceCase,records:UploadedDocumentRecord[]):string[]{
 const found=[item.policy.quote_number,item.policy.auto_quote_number??"",item.policy.hab_quote_number??""];
 const types=new Set(["AUTO_QUOTE","HAB_QUOTE","AUTO_APPLICATION","HAB_APPLICATION","POLICY_CHANGE","OPCF_FORM","CANCELLATION_REQUEST"]);
 for(const record of records){
  if(!newAppsFiles([record])[0].eligible)continue;
  for(const section of record.logicalDocuments??[]){
   const start=section.startPage??1,end=section.endPage??start;
   if(section.presenceStatus!=="FOUND"||!types.has(section.documentType)||(record.withdrawnSectionRanges??[]).some(w=>start<=w.endPage&&end>=w.startPage))continue;
   const text=(record.packagePages??[]).filter(p=>p.page>=start&&p.page<=end&&p.extractionStatus==="COMPLETE"&&p.extractionProvider==="embedded_pdf_text").map(p=>p.text??"").join("\n");
   for(const label of ["Quote Number","Auto Quote Number","Home Quote Number","Quote #"]){const values=unique(labelled(text,[label]));if(values.length===1)found.push(values[0]);}
   for(const source of activeParsedSources(record).filter(p=>p.logicalDocumentId===section.id&&!p.entityId)){
    if(source.warnings?.some(w=>(w.field==="quoteNumber"&&w.severity!=="info")||(/CONFLICT/.test(w.code)&&!w.field)))continue;
    if((source.fieldEvidence.quoteNumber??[]).some(e=>Number.isInteger(e.page)&&e.page!>=start&&e.page!<=end&&(e.confidence??0)>=.9))found.push(clean(source.data.quoteNumber));
   }
  }
 }
 return unique(found);
}
function overlappingPolicyCandidates(forms:Form[]):boolean{
 const candidates=forms.flatMap(f=>f.policyScopes);
 return candidates.some((a,i)=>candidates.slice(i+1).some(b=>key(a.policy)!==key(b.policy)&&(!a.line||!b.line||a.line===b.line||a.line==="Home & Auto"||b.line==="Home & Auto")));
}
export function buildNewAppsRows(item:InsuranceCase,records:UploadedDocumentRecord[],bindings:FormBinding[]):{rows:SubjectRow[];issues:string[];knownQuoteNumbers:string[]} {
  const nb=["new_auto","new_home","new_condo","new_tenant"].includes(item.case_type);
  const tx=normalizePolicyChangeTransactions(item.policy_change?.requested_action??"",item.policy_change?.transaction_types??[]);
  const ambiguous=!nb&&tx.includes("CANCELLATION")&&tx.length>1;
  const kind:NewAppsKind=nb?"NB":ambiguous?"":tx.includes("CANCELLATION")?"CANC":"PCH";
  const accepted=nb?["AUTO_APPLICATION","HAB_APPLICATION"]:kind==="CANC"?["CANCELLATION_REQUEST"]:["POLICY_CHANGE","OPCF_FORM"];
  const forms:Form[]=[];
  for(const record of records){
    if(!newAppsFiles([record])[0].eligible)continue;
    for(const section of record.logicalDocuments??[]){
      if(section.presenceStatus!=="FOUND"||!accepted.includes(section.documentType)||(record.withdrawnSectionRanges??[]).some(w=>(section.startPage??1)<=w.endPage&&(section.endPage??section.startPage??1)>=w.startPage))continue;
      const signed=bindings.some(ref=>ref.documentId===record.id&&(!ref.logicalId||ref.logicalId===section.id));
      const parsed=activeParsedSources(record).filter(s=>s.logicalDocumentId===section.id&&!s.entityId);
      const evidence=(s:ParsedSource,k:string)=>(s.fieldEvidence[k]??[]).some(e=>Number.isInteger(e.page)&&e.page!>=(section.startPage??1)&&e.page!<=(section.endPage??section.startPage??1));
      const values=(keys:string[])=>unique(parsed.flatMap(s=>keys.flatMap(k=>evidence(s,k)?[clean(s.data[k])]:[])));
      const pages=(record.packagePages??[]).filter(p=>p.page>=(section.startPage??1)&&p.page<=(section.endPage??section.startPage??1)&&p.extractionStatus==="COMPLETE");
      const text=pages.map(p=>p.text??"").join("\n");
      const rawDates=unique([...values([nb?"effectiveDate":"requestedEffectiveDate"]),...labelled(text,kind==="CANC"?["Requested Cancellation Effective Date","Cancellation Effective Date"]:nb?["Effective Date"]:["Requested Effective Date","Change Effective Date"])]);
      const issues:string[]=[];
      const dateUnverified=rawDates.some(d=>!isoDay(d))||parsed.some(s=>s.warnings?.some(w=>/CONFLICT/.test(w.code)&&(!w.field||["effectiveDate","requestedEffectiveDate"].includes(w.field))));
      if(rawDates.some(d=>!isoDay(d)))issues.push("Invalid or ambiguous transaction date in "+record.fileName+"; enter the actual requested date manually.");
      if(parsed.some(s=>s.warnings?.some(w=>/CONFLICT/.test(w.code)&&(!w.field||["effectiveDate","requestedEffectiveDate","policyNumber","insurer"].includes(w.field)))))issues.push("Parsed source reports conflicting subject fields; review the original.");
      const lines=unique([...values(["lineOfBusiness"]),...labelled(text,["Line of Business","Cancellation Line","Lines to Cancel"])]).map(lineName);
      if(lines.some(v=>!v))issues.push("Cancellation line is not an explicit supported Auto/Home value.");
      // The generic PCH parser also accepts the bare label "Policy"; a heading or broker reference is not a formal policy number.
      const policyLabels=["Policy Number","Auto Policy Number","Home Policy Number"];
      const policyConflict=policyLabels.some(label=>unique(labelled(text,[label])).length>1);
      const explicitPolicies=unique(labelled(text,policyLabels));
      if(policyConflict)issues.push("Formal policy number conflict within this source; enter the confirmed number(s) manually.");
      if(values(["policyNumber"]).some(v=>!explicitPolicies.some(p=>key(p)===key(v))))issues.push("Parsed policy-number candidate has no explicit formal policy label here; not adopted. Check the original, not Broker or Quote references.");
      const sourceLines=unique(lines),sourceLine=sourceLines.length===1?sourceLines[0]:"";
      const policyScopes=policyConflict?[]:policyLabels.flatMap(label=>labelled(text,[label]).map(policy=>({policy,line:label==="Auto Policy Number"?"Auto Only":label==="Home Policy Number"?"Home Only":sourceLine||(nb?(section.documentType==="AUTO_APPLICATION"?"Auto Only":"Home Only"):"")})));
      forms.push({type:section.documentType,signed,source:record.fileName+" / "+section.id+" p."+(section.startPage??1)+"-"+(section.endPage??section.startPage??1)+"; "+(signed?"current manual signing/authorization binding":"signing not confirmed for this section"),dates:unique(rawDates.map(isoDay).filter((d):d is string=>Boolean(d))),
        policies:policyConflict?[]:explicitPolicies,policyScopes,
        insurers:unique([...values(["insurer"]),...labelled(text,["Insurer","Carrier","Insurance Company"])]),
        clients:unique([...values(["clientCode"]),...labelled(text,["Client Code"])]),
        details:unique([...values(["requestedAction"]),...labelled(text,["Requested Action","Change Requested"])]),lines:unique(lines),issues,dateUnverified});
    }
  }
  const issues:string[]=[];
  if(ambiguous)issues.push("Cancellation and other changes coexist. Select the actual subject template; do not combine transaction intents automatically.");
  if(!forms.length)issues.push("No readable current application/change/cancellation section. Manually enter subject fields after checking the signed original; this does not verify signing.");
  if(forms.some(f=>!f.signed))issues.push("Some current forms have no current signing/authorization binding. Check them manually; this export does not waive existing signature requirements.");
  const allDates=unique(forms.flatMap(f=>f.dates));
  if(allDates.length>1)issues.push("Current forms have different transaction effective dates. Separate subjects are shown per date; do not silently combine them.");
  const dateGroups=allDates.length>1?allDates:[allDates[0]??""];
  const caseDate=nb?item.policy.effective_date:item.policy_change?.change_effective_date||item.policy_change?.requested_effective_date||"";
  const quoteNumbers=knownNewAppsQuoteNumbers(item,records);
  function field(values:string[],fallback:string,label:string,rowIssues:string[]){const distinct=unique(values);if(distinct.length>1){rowIssues.push(label+" source disagreement: "+distinct.join(" / "));return "";}if(distinct[0]&&fallback&&key(distinct[0])!==key(fallback))rowIssues.push(label+" disagrees with the current Case: "+distinct[0]+" / "+fallback);if(!distinct.length&&fallback)rowIssues.push(label+" is a current Case candidate only; check the signed original/correct it before confirming.");return distinct[0]??fallback;}
  const rows=dateGroups.map((date,index):SubjectRow=>{
    const group=forms.filter(f=>!date||!f.dates.length||f.dates.includes(date)),signed=group.filter(f=>f.signed&&(allDates.length<=1||f.dates.includes(date))),rowIssues=[...group.flatMap(f=>f.issues)];
    const ambiguousDate=group.some(f=>f.dates.length>1||f.dateUnverified);
    if(date&&caseDate&&date!==caseDate)rowIssues.push("Transaction date differs from current Case: "+date+" / "+caseDate+". Signing date is never used.");
    let effectiveDate=!ambiguousDate&&signed.some(f=>f.dates.includes(date))?date:"";
    if(!date&&!forms.length)effectiveDate=isoDay(caseDate)??""; // Explicitly marked Case-only candidate below.
    if(!effectiveDate)rowIssues.push("Transaction effective date is missing/unverified; enter it from the signed transaction form.");
    const insurer=field(signed.flatMap(f=>f.insurers),clean(item.policy.company),"Insurer",rowIssues);
    const clientCode=field(signed.flatMap(f=>f.clients),clean(item.policy.client_code),"Client Code",rowIssues);
    const overlappingPolicies=overlappingPolicyCandidates(signed);
    if(overlappingPolicies)rowIssues.push("Formal policy source disagreement for overlapping or unverified lines. Check the individual signed sources, then explicitly enter and confirm the intended formal policy number(s); candidates are not combined automatically.");
    const policyConflict=overlappingPolicies||signed.some(f=>f.issues.some(i=>i.startsWith("Formal policy number conflict")));
    let policies=policyConflict?[]:unique(signed.flatMap(f=>f.policies));
    if(!policyConflict&&!policies.length&&item.policy.policy_number&&(signed.length>0||!forms.length)&&allDates.length<=1){policies=[clean(item.policy.policy_number)];rowIssues.push("Formal policy number is a current Case candidate only; confirm it in the actual policy/change form, not a Quote.");}
    if(policies.some(p=>quoteNumbers.some(q=>key(p)===key(q)))){rowIssues.push("A policy candidate equals a Quote number; no Quote is substituted for a formal policy number.");policies=[];}
    if(signed.some(f=>f.policies.length)&&item.policy.policy_number&&!policies.some(p=>key(p)===key(item.policy.policy_number!)))rowIssues.push("Formal policy number differs from current Case; check the signed form.");
    if(!signed.length)rowIssues.push("Case-only/manual candidates: not automatically verified against a signed source.");
    const lineValues=unique(signed.flatMap(f=>f.lines));const line=lineValues.length===1?lineValues[0]:lineValues.length===2&&lineValues.includes("Auto Only")&&lineValues.includes("Home Only")?"Home & Auto":"";
    const details=unique(signed.flatMap(f=>f.details));
    const detail=nb?(unique(group.map(f=>f.type)).length>1?"Home & Auto":group[0]?.type==="AUTO_APPLICATION"?"Auto":group[0]?.type==="HAB_APPLICATION"?({new_home:"Homeowner",new_condo:"Condo",new_tenant:"Tenant"}[item.case_type as "new_home"|"new_condo"|"new_tenant"]||item.habitational_risk?.policy_type||"Home"):""):details.length===1?details[0]:"";
    if(details.length>1)rowIssues.push("Change descriptions disagree; enter a short confirmed English description.");
    if(kind==="CANC"&&!line)rowIssues.push("Cancellation line is unverified; policy-number formatting does not establish Auto/Home.");
    if(!nb&&!policies.length)rowIssues.push("Formal policy number is required; Quote numbers are not a substitute.");
    // Quotes only cross-check current NB application dates/carrier. Never feed policy numbers.
    if(nb)for(const record of records)for(const source of activeParsedSources(record).filter(s=>["AUTO_QUOTE","HAB_QUOTE"].includes(s.documentType))){
      if(source.data.effectiveDate&&isoDay(source.data.effectiveDate)!==date)rowIssues.push("Quote effective date differs or is unverified: "+record.fileName+"; cross-check only.");
      if(source.data.insurer&&key(clean(source.data.insurer))!==key(insurer))rowIssues.push("Quote insurer differs: "+record.fileName+"; cross-check only.");
    }
    return{id:"subject-"+index,draft:{kind,insurer,effectiveDate,clientCode,policyNumbers:policies.join(" / "),detail,line,confirmed:false},sources:group.map(f=>f.source+"; formal policy candidates: "+(f.policyScopes.map(p=>p.policy+" ("+(p.line||"line unverified")+")").join(" / ")||"unverified")),issues:unique(rowIssues)};
  });
  return {rows,issues,knownQuoteNumbers:quoteNumbers};
}
export function newAppsSubject(draft:SubjectDraft,urgent=false,knownQuoteNumbers:readonly string[]=[]):{subject:string;errors:string[]} {
  const errors:string[]=[];
  if(!["NB","PCH","CANC"].includes(draft.kind))errors.push("Select NB, PCH or CANC.");
  for(const [label,value] of [["Insurer",draft.insurer],["Client Code",draft.clientCode]])if(!clean(value))errors.push(label+" is required.");
  const day=calendarDate(draft.effectiveDate);if(!day)errors.push("A valid transaction effective date is required.");
  if(draft.kind!=="NB"&&!clean(draft.policyNumbers))errors.push("Confirmed formal policy number(s) required; never a Quote number.");
  // A slash surrounded by spaces (or comma/semicolon) separates formal identifiers; do not split an internal slash in a single identifier.
  const enteredPolicies=unique([clean(draft.policyNumbers),...clean(draft.policyNumbers).split(/\s+\/\s+|[,;]/).map(clean)]);
  if(enteredPolicies.some(p=>knownQuoteNumbers.some(q=>key(p)===key(q))))errors.push("A known Quote number cannot be used as a formal policy number; correct it before copying.");
  if(draft.kind==="CANC"&&!['Auto Only','Home Only','Home & Auto'].includes(draft.line))errors.push("Confirm cancellation line(s).");
  if(draft.kind!=="CANC"&&!clean(draft.detail))errors.push("Enter a short confirmed English transaction detail.");
  if(!draft.confirmed)errors.push("Check the current signed source/corrections and confirm this subject.");
  const parts=[draft.insurer,draft.clientCode,draft.policyNumbers,draft.kind==="CANC"?draft.line:draft.detail];
  if(parts.some(p=>/[\r\n]/.test(p)||p.length>180||/[\p{Script=Han}]/u.test(p)))errors.push("Subject fields must be concise English single-line text.");
  const formatted=day?day.slice(5,7)+"/"+day.slice(8,10)+"/"+day.slice(0,4):"";
  return{subject:errors.length?"":(urgent?"URGENT ":"")+"["+draft.kind+"] "+clean(draft.insurer)+" "+formatted+" "+clean(draft.clientCode)+(clean(draft.policyNumbers)?" / "+clean(draft.policyNumbers):"")+" "+clean(draft.kind==="CANC"?draft.line:draft.detail),errors};
}
