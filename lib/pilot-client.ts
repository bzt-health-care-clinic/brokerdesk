import type { IntakeResult, ChangeAuthorization } from "./intake-profile.ts";
import type { InsuranceCase } from "./insurance-types.ts";
import type { DiscountKind, IntakeWarningFacts, SupportPurpose, SelectedDiscount } from "./intake-support-evidence.ts";

export interface BrokerIdentity { id: string; name: string }
export interface InboxCase {
  package_id: string; source_case_id: string; case_id: string; revision: number;
  system: "new-business" | "policy-change"; broker_id: string; broker_name: string;
  submitted_at: string; imported_at: string; label: string; insured_name: string;
  case_type?: InsuranceCase["case_type"];
  carrier: string; status: "pending" | "in_progress" | "completed";
  assignee: string | null; lease_until: string | null; effective_date: string;
  warnings: Array<{code:string;message:string;field?:string;vehicle_id?:string}>;
}
const API = process.env.NEXT_PUBLIC_BROKERDESK_LOCAL_API_URL ?? "http://127.0.0.1:47831";
async function checked(response: Response) {
  if (response.ok) return response;
  const problem = await response.json().catch(() => ({error:"Local submission service unavailable."})) as {
    error?: string; blockers?: Array<{code:string;message:string}> };
  const explanation = problem.blockers?.length ? "\n" + problem.blockers.map(b => b.message).join("\n") : "";
  throw Error((problem.error ?? `Submission request failed (HTTP ${response.status}).`) + explanation);
}
export async function pilotPreflight(id: string): Promise<IntakeResult> {
  const response = await checked(await fetch(`${API}/cases/${encodeURIComponent(id)}/preflight`, {cache:"no-store"}));
  return response.json();
}
export async function pilotDownload(id: string, broker: BrokerIdentity): Promise<string> {
  const response = await checked(await fetch(`${API}/cases/${encodeURIComponent(id)}/bdzip`, {
    method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({broker}) }));
  const cd = response.headers.get("Content-Disposition");
  const filename = cd?.match(/filename="([^"]+\.bdzip)"/)?.[1] ?? "BrokerDesk-submission.bdzip";
  const url = URL.createObjectURL(await response.blob());
  try {
    const anchor = document.createElement("a");
    anchor.href = url; anchor.download = filename; anchor.style.display = "none";
    document.body.appendChild(anchor); anchor.click(); anchor.remove();
  } finally { window.setTimeout(() => URL.revokeObjectURL(url), 2000); }
  return filename;
}
export async function pilotCompareInsuredNames(id:string,request:{
  verified:boolean;applicationDocumentId?:string;applicationLogicalDocumentId?:string;
  quoteDocumentId?:string;quoteLogicalDocumentId?:string;
  applicationNames?:string[];quoteNames?:string[];
}):Promise<InsuranceCase>{
  const response=await checked(await fetch(API+"/cases/"+encodeURIComponent(id)+"/insured-name-comparison",{
    method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(request)}));
  return response.json();
}
type LocalReviewBinding = Pick<ChangeAuthorization,"document_id"|"logical_document_id"|"source_sha256"|"verified_at">;
export async function localChangeReview(id: string): Promise<{local: LocalReviewBinding | null; undoVersion: number | null}> {
  const response = await checked(await fetch(API+"/cases/"+encodeURIComponent(id)+"/change-authorization", {cache:"no-store"}));
  return response.json();
}
export async function pilotAuthorize(id: string,
  request: {verified: boolean; documentId?: string; logicalDocumentId?: string; undoVersion?: number; sourceHash?: string; signers?: Array<{
    name:string;documentId:string;logicalDocumentId?:string;signaturePage:number;verified:boolean;
  }>; }): Promise<InsuranceCase> {
  const response = await checked(await fetch(`${API}/cases/${encodeURIComponent(id)}/change-authorization`,{
    method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(request)}));
  return response.json();
}
export async function pilotSelectOpcf43Vehicle(id:string,vehicleKey:string,verified=true):Promise<InsuranceCase>{
  const response=await checked(await fetch(API+"/cases/"+encodeURIComponent(id)+"/opcf43-vehicle-target",{
    method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({vehicleKey,verified})}));
  return response.json();
}
export async function pilotSupportProof(id:string,request:{
  action:"verify"|"revoke";purpose:SupportPurpose;code:string;subjectKey:string;confirmed?:boolean;
  documentId?:string;logicalDocumentId?:string;signaturePage?:number;signerName?:string;
}):Promise<InsuranceCase>{
  const response=await checked(await fetch(API+"/cases/"+encodeURIComponent(id)+"/intake-proof",{
    method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(request)}));
  return response.json();
}
export async function pilotDiscountReview(id:string,selections:SelectedDiscount[]):Promise<InsuranceCase>{
  const response=await checked(await fetch(API+"/cases/"+encodeURIComponent(id)+"/discount-review",{
    method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({selections})}));
  return response.json();
}
export async function pilotWarningFacts(id:string,facts:IntakeWarningFacts):Promise<InsuranceCase>{
  const response=await checked(await fetch(API+"/cases/"+encodeURIComponent(id)+"/warning-facts",{
    method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(facts)}));
  return response.json();
}
export interface SubmissionImportResult {
  imported: boolean; duplicate: boolean; package_id: string; case_id: string; system: string;
}
export async function pilotImport(file: File) {
  const response = await checked(await fetch(`${API}/submissions/import?filename=${encodeURIComponent(file.name)}`, {
    method:"POST",headers:{"Content-Type":"application/zip"},body:file }));
  return response.json() as Promise<SubmissionImportResult>;
}
export async function pilotRetryInterruptedImport(packageId: string, file: File): Promise<SubmissionImportResult> {
  const response = await checked(await fetch(`${API}/inbox/interrupted-imports/${encodeURIComponent(packageId)}/retry?filename=${encodeURIComponent(file.name)}`, {
    method: "POST", headers: {"Content-Type": "application/zip"}, body: file
  }));
  return response.json();
}
export interface InterruptedDiscardPreview {
  package_id: string; manifest_sha256: string; registration_version: string; updated_at: string; execution_authorized: false;
}
export async function pilotPreviewInterruptedDiscard(packageId: string): Promise<InterruptedDiscardPreview> {
  const response=await checked(await fetch(`${API}/inbox/interrupted-imports/${encodeURIComponent(packageId)}/discard`,{cache:"no-store"}));
  return response.json();
}
export async function pilotDiscardInterruptedImport(preview: InterruptedDiscardPreview): Promise<{
  discarded: boolean; package_id: string; untracked_files: "PRESERVED";
}> {
  const response=await checked(await fetch(`${API}/inbox/interrupted-imports/${encodeURIComponent(preview.package_id)}/discard`,{
    method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({manifest_sha256:preview.manifest_sha256,
      expected_registration_version:preview.registration_version,confirmed:true,acknowledge_untracked_files:true})}));
  return response.json();
}
export async function pilotInbox(system: "new-business" | "policy-change"): Promise<InboxCase[]> {
  const response=await checked(await fetch(`${API}/inbox?system=${system}`,{cache:"no-store"}));
  return response.json();
}
export interface InterruptedImport {
  package_id: string | null;
  handling: "RETRY_CANDIDATE" | "MANUAL_REVIEW";
  reason: "EMPTY_PENDING" | "PARTIAL_IMPORT" | "LOCK_PRESENT"
    | "INCONSISTENT_STATE" | "STATE_UNCERTAIN" | "DATABASE_UNAVAILABLE";
  updated_at: string | null;
  execution_authorized: false;
}
export async function pilotInterruptedImports(): Promise<InterruptedImport[]> {
  const response = await checked(await fetch(`${API}/inbox/interrupted-imports`, {cache: "no-store"}));
  return response.json();
}
export async function pilotTaskAction(packageId:string,action:"claim"|"release"|"renew"|"complete") {
  const response=await checked(await fetch(`${API}/inbox/${encodeURIComponent(packageId)}/${action}`,{method:"POST"}));
  return response.json();
}

/** Explicit, original-linked date confirmation; never inferred from upload time. */
export async function pilotSaveKeyInDate(caseId:string,request:Record<string,unknown>):Promise<InsuranceCase> {
  return (await checked(await fetch(`${API}/cases/${encodeURIComponent(caseId)}/keyin-date-evidence`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(request)}))).json();
}

// Local preparation only: originals and subject confirmation never send email or change Case state.
export async function pilotNewAppsPreview(id:string):Promise<import("./newapps-export.ts").NewAppsPreview>{
 return (await checked(await fetch(API+"/cases/"+encodeURIComponent(id)+"/newapps-export",{cache:"no-store"}))).json();
}
export async function pilotNewAppsFresh(id:string,snapshot:string){
 const preview=await pilotNewAppsPreview(id);if(preview.snapshot!==snapshot)throw Error("Case or attachments changed. Reopen NewApps preview and confirm again.");
}
export const pilotNewAppsOriginal=(id:string)=>API+"/documents/"+encodeURIComponent(id)+"/file";
export async function pilotNewAppsDownload(id:string,snapshot:string,documentIds:string[]):Promise<string>{
 const response=await checked(await fetch(API+"/cases/"+encodeURIComponent(id)+"/newapps-export/zip",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({snapshot,documentIds})}));
 const filename=response.headers.get("Content-Disposition")?.match(/filename="([^"]+)"/)?.[1]??"NewApps-originals.zip";
 const url=URL.createObjectURL(await response.blob());try{const a=document.createElement("a");a.href=url;a.download=filename;document.body.appendChild(a);a.click();a.remove();}finally{setTimeout(()=>URL.revokeObjectURL(url),2000);}return filename;
}

export interface ImportLockRecoveryPreview {
  package_id: string; owner_state: "LIVE"|"TERMINATED"|"UNKNOWN"; reason: string;
  confirmation_version: string|null; execution_authorized: false;
}
export async function pilotInspectImportLock(id:string):Promise<ImportLockRecoveryPreview>{
  return (await checked(await fetch(API+"/inbox/interrupted-imports/"+encodeURIComponent(id)+"/lock-recovery",{cache:"no-store"}))).json();
}
export async function pilotRecoverImportLock(preview:ImportLockRecoveryPreview):Promise<{recovered:boolean;package_id:string}>{
  return (await checked(await fetch(API+"/inbox/interrupted-imports/"+encodeURIComponent(preview.package_id)+"/lock-recovery",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({confirmed:true,expected_confirmation_version:preview.confirmation_version})}))).json();
}
