import {currentOpcf43Vehicle,opcf43SourceMatchesVehicle,opcf43BillOfSaleValid,opcf43UsedVehicleStops} from "../lib/intake-support-evidence.ts";
import {autoMvrContext,reviewKeyInDates, sameDaySignatureContext, businessDate, isDateReviewedNewBusiness, keyInDateTypes, dateDriverKey, dateDriverIdentity, datePolicyIdentity, signerNameKey, mvrDriverEvidenceAgrees} from "../lib/keyin-date-review.ts";
import {keyInCompletionBlockers} from "../lib/case-completion.ts";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join, relative, resolve } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { audit, hasLegacyExtraction } from "./database.mjs";
import { inside, safeId, safeRelativePath } from "./paths.mjs";

const now = () => new Date().toISOString();
const authorizationKey = "transaction_authorization";
const namesKey = "named_insured_comparison";
const proofKeyName = "intake_support_evidence";
const discountKeyName = "intake_discount_review";
const warningsKeyName = "intake_warning_facts";
const opcf43KeyName = "intake_opcf43_vehicle_target";
const supportDocs = {
  OPCF43:{ "43":["BILL_OF_SALE"] },
  SIGNED_OPCF:{ "28A":["OPCF_FORM","POLICY_CHANGE"],"49":["OPCF_FORM","POLICY_CHANGE"],
    "19":["OPCF_FORM","POLICY_CHANGE"],"13C":["OPCF_FORM","POLICY_CHANGE"] },
  OLD_VEHICLE:{ "PHYSICAL_DAMAGE":["VEHICLE_PHOTO","SAFETY_INSPECTION"] },
  DISCOUNT:{ "DRIVER_TRAINING":["DRIVER_TRAINING_CERTIFICATE"],STUDENT:["STUDENT_PROOF"],
    WINTER_TIRES:["WINTER_TIRE_PROOF"],ANTI_THEFT:["ANTI_THEFT_PROOF"],RETIREE:["RETIREMENT_PROOF"] }
};
const discountSubjects={DRIVER_TRAINING:"DRIVER",STUDENT:"DRIVER",WINTER_TIRES:"VEHICLE",ANTI_THEFT:"VEHICLE",RETIREE:"DRIVER"};
const supportedPeople=item=>(item.drivers??[]).map(d=>String(d.id||d.name||"").trim());
const supportedVehicles=item=>(item.vehicles??[]).map(v=>String(v.id||v.vin||"").trim());
const validSubjects=list=>list.every(Boolean)&&new Set(list.map(x=>x.toUpperCase())).size===list.length;
const isValidDay=text=>typeof text==="string" && /^\d{4}-\d{2}-\d{2}$/.test(text) &&
  Number.isFinite(Date.parse(text+"T00:00:00Z")) && new Date(text+"T00:00:00Z").toISOString().slice(0,10)===text;
const supportIdentity=proof=>[proof.purpose,proof.code,String(proof.subject_key??"").toUpperCase()].join("|");
const selectedPolicyOpcf43=item=>{
  const marker=/(?:^|[^A-Z0-9])(?:OPCF[\s-]*)?43(?![A-Z0-9])/i;
  if((item.coverage?.endorsements??[]).some(v=>typeof v==="string"&&marker.test(v))) return true;
  return (item.policy_change?.endorsement_changes??[]).some(v=>
    v.action!=="REMOVE" && !["DECLINED","NOT_ELIGIBLE","REMOVED"].includes(v.new_status) &&
    !v.vehicle && typeof v.endorsement==="string" && marker.test(v.endorsement));
};
const normPerson = name => typeof name === "string" ? name.normalize("NFKC").replace(/\s+/g," ").trim().toUpperCase() : "";
const people = item => {
  if (!item.insured || (item.insured.co_insured !== undefined &&
      !Array.isArray(item.insured.co_insured))) return [];
  return [item.insured.name,...(item.insured.co_insured??[]).map(p=>p?.name)].map(normPerson);
};
const personTokens = name => typeof name === "string" ?
  name.normalize("NFKC").toUpperCase()
    .replace(/[.,'’\x60\-_/\\()[\]{}:;!?"“”‘]/g," ")
    .split(/\s+/).filter(Boolean).sort() : [];
const matchPeople = (first,second) => {
  if (!Array.isArray(first)||!Array.isArray(second)||!first.length||
      first.length!==second.length||first.length>8) return false;
  const left=first.map(personTokens),right=second.map(personTokens);
  const key=tokens=>tokens.join(" ");
  if(left.some(tokens=>!tokens.length||key(tokens).length>120)||
     right.some(tokens=>!tokens.length||key(tokens).length>120)) return false;
  if(new Set(left.map(key)).size!==left.length||
     new Set(right.map(key)).size!==right.length) return false;
  const l=left.map(key).sort(),r=right.map(key).sort();
  return l.every((value,index)=>value===r[index]);
};
const transactionTypes = item => {const names=item.policy_change?.transaction_types??[];const action=String(item.policy_change?.requested_action??"");return {cancel:names.includes("CANCELLATION")||/cancell?/i.test(action),name:names.includes("NAME_CHANGE")||/name.change/i.test(action),payment:names.includes("PAYMENT_CHANGE")||/payment.change/i.test(action)}};
const signatureKeys = [
  "signed", "signed_verified_at", "signed_document_id", "signed_logical_document_id",
  "signed_evidence_document_type", "signed_evidence_start_page", "signed_evidence_end_page",
];
const isSignedNewBusiness = item => ["new_auto","new_home","new_condo","new_tenant"].includes(item.case_type);
const clearSignature = (item) => {
  const next = { ...item, signed: false };
  for (const key of signatureKeys) if (key !== "signed") delete next[key];
  if (isSignedNewBusiness(next) && next.status === "keyed") next.status = "incomplete";
  return next;
};
const signatureError = (message, status = 409) => Object.assign(new Error(message), { status });
const json = (value) => JSON.stringify(value);
const parse = (value) => JSON.parse(value);
const cleanName = (value) => basename(value || "document").replace(/[^A-Za-z0-9._-]/g, "_").slice(-120);
const safeDisplayName = (value) => basename(String(value || "Document")).replace(/[<>:"/\\|?*\x00-\x1F]/g, "-").replace(/\s+/g, " ").replace(/[. ]+$/g, "").trim().slice(0, 180) || "Document";

export function compactPackageRecord(record) {
  if (!record.packagePages?.length || !record.raw || (!record.raw.text && !record.raw.rawText && !record.raw.normalizedText && !record.raw.pages?.length)) return { record, changed: false };
  const charactersExtracted = record.packagePages.reduce((total, page) => total + (page.text?.length ?? 0), 0);
  return { record: { ...record, raw: { metadata: { ...record.raw.metadata, provider: record.raw.metadata?.provider ?? "page_package_pipeline", pageLevel: true, charactersExtracted, pageCount: record.packagePages.length } } }, changed: true };
}

// Cache of file content hashes keyed by path; invalidated when mtime/size changes,
// so listDocuments no longer re-hashes every file on every read.
const sourceHashCache = new Map();
function cachedSourceHash(filePath) {
  const stat = statSync(filePath);
  const cached = sourceHashCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.hash;
  const hash = createHash("sha256").update(readFileSync(filePath)).digest("hex");
  sourceHashCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, hash });
  return hash;
}

export class LocalRepositories {
  constructor(db, paths) { this.db = db; this.paths = paths; this.includeIncompleteImports=false; }
  // Synchronous importer lifecycle only. Restore access before any request can run.
  withIncompleteImportAccess(action) {
    const previous=this.includeIncompleteImports;
    this.includeIncompleteImports=true;
    try { return action(); } finally { this.includeIncompleteImports=previous; }
  }
  assertCaseAvailable(id) {
    if(!this.includeIncompleteImports && this.db.prepare("SELECT 1 FROM cases WHERE id=? AND EXISTS (SELECT 1 FROM import_recovery r WHERE r.reserved_case_id=cases.id AND (r.import_status<>'complete' OR NOT EXISTS (SELECT 1 FROM imported_packages p WHERE p.package_id=r.package_id AND p.imported_case_id=cases.id)))").get(safeId(id)))
      throw Object.assign(new Error("Import is incomplete. Open import recovery for review."),{status:409});
  }

  caseSummary(row) { return { id: row.id, label: row.label, insuredName: row.insured_name, caseType: row.case_type, carrier: row.carrier, policyNumber: row.policy_number, quoteNumber: row.quote_number, status: row.status, archived: Boolean(row.archived), createdAt: row.created_at, updatedAt: row.updated_at }; }
  listCases(search = "", archived = false) {
    const needle = `%${search.trim()}%`;
    return this.db.prepare(`SELECT id,label,insured_name,case_type,carrier,policy_number,quote_number,status,archived,created_at,updated_at FROM cases WHERE deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM import_recovery r WHERE r.reserved_case_id=cases.id AND (r.import_status<>'complete' OR NOT EXISTS (SELECT 1 FROM imported_packages p WHERE p.package_id=r.package_id AND p.imported_case_id=cases.id))) AND archived=? AND (?='' OR insured_name LIKE ? OR policy_number LIKE ? OR quote_number LIKE ? OR vin LIKE ? OR client_code LIKE ?) ORDER BY created_at DESC, id DESC`)
      .all(archived ? 1 : 0, search.trim(), needle, needle, needle, needle, needle).map((row) => this.caseSummary(row));
  }
  getCase(id) { if(!this.includeIncompleteImports && this.db.prepare("SELECT 1 FROM cases WHERE id=? AND EXISTS (SELECT 1 FROM import_recovery r WHERE r.reserved_case_id=cases.id AND (r.import_status<>'complete' OR NOT EXISTS (SELECT 1 FROM imported_packages p WHERE p.package_id=r.package_id AND p.imported_case_id=cases.id)))").get(safeId(id)))return null; const row = this.db.prepare("SELECT * FROM cases WHERE id=? AND deleted_at IS NULL").get(safeId(id)); return row ? { ...parse(row.case_json), label: row.label, status: row.status } : null; }
  upsertCase(data, action = "UPDATE_CASE", { trustedSignature = false } = {}) {
    let item = { ...data.case }; const id = safeId(item.case_id); const stamp = now(); const vehicle = item.vehicles?.[0]; this.assertCaseAvailable(id);
    // Signed confirmation is server-owned. Ordinary PUT/autosave/JSON imports
    // cannot set or replace a verified signature reference.
    if (!trustedSignature) {
      const stored = this.getCase(id);
      if (stored) {
        for (const key of signatureKeys) {
          if (stored[key] === undefined) delete item[key];
          else item[key] = stored[key];
        }
        if (item.signed && !this.signedEvidenceStillValid(item)) {
          item = clearSignature(item);
          audit(this.db, "SIGNED_EVIDENCE_INVALID", { caseId: id, details: { reason: "invalid-on-save" } });
        }
        if (stored[namesKey] === undefined) delete item[namesKey];
        else item[namesKey] = stored[namesKey];
        if (item[namesKey] && !this.namedInsuredComparisonStillValid(item)) {
          delete item[namesKey];
          audit(this.db,"INSURED_NAMES_EVIDENCE_INVALID",{caseId:id});
        }
        if(stored[opcf43KeyName]===undefined)delete item[opcf43KeyName];
        else item[opcf43KeyName]=stored[opcf43KeyName];
        if(item[opcf43KeyName]&&!this.intakeOpcf43TargetStillValid(item)){
          delete item[opcf43KeyName];
          audit(this.db,"OPCF43_TARGET_INVALID",{caseId:id,details:{reason:"vehicle-or-selection-changed"}});
        }
        for (const prop of [proofKeyName,discountKeyName,warningsKeyName,"keyin_date_evidence"]) {
          if (stored[prop] === undefined) delete item[prop]; else item[prop] = stored[prop];
        }
        item.same_day_signature_override=stored.same_day_signature_override;
        if ((item[proofKeyName]??[]).some(proof=>!this.intakeProofStillValid(item,proof))) {
          item[proofKeyName]=(item[proofKeyName]??[]).filter(proof=>this.intakeProofStillValid(item,proof));
          audit(this.db,"INTAKE_PROOF_REVOKED",{caseId:id,details:{reason:"case-fields-or-evidence-changed"}});
        }
        // Authorization is server-owned: JSON import/autosave cannot fabricate it.
        if (stored[authorizationKey] === undefined) delete item[authorizationKey];
        else item[authorizationKey] = stored[authorizationKey];
        if (item[authorizationKey] && !this.transactionAuthorizationStillValid(item)) {
          delete item[authorizationKey];
          if (item.status === "keyed") item.status = "incomplete";
          audit(this.db, "TRANSACTION_AUTH_INVALID", { caseId: id, details: { reason: "invalid-on-save" } });
        }
      } else {
        item = clearSignature(item);
        delete item[authorizationKey];
        delete item[namesKey];
        delete item[proofKeyName];
        delete item[discountKeyName];
        delete item[warningsKeyName];
        delete item[opcf43KeyName];
        delete item.keyin_date_evidence;
        delete item.same_day_signature_override;
      }
      if (isSignedNewBusiness(item) && item.status === "keyed" && !item.signed) {
        throw signatureError("Signed application verification is required before marking this case KEYED.");
      }
    }
    if(action==="IMPORT_CASE"||item.same_day_signature_override?.context!==sameDaySignatureContext(item))
      delete item.same_day_signature_override;
    // Date policy constrains new readiness actions, never draft/import/history writes.
    const previousDateCase=this.getCase(id);
    if(action!=="IMPORT_CASE"&&["ready_to_key_in","keyed"].includes(item.status)){
      const stops=opcf43UsedVehicleStops(item);
      if(stops.length){if(previousDateCase?.status!==item.status)throw signatureError(stops.map(issue=>issue.message).join(" | "),409);if(item.status==="ready_to_key_in")item.status="needs_confirmation";}
    }
    if(isDateReviewedNewBusiness(item) && action!=="IMPORT_CASE" &&
      ["ready_to_key_in","keyed"].includes(item.status)) {
      const dates=reviewKeyInDates(item,this.listDocuments(id));
      if(!dates.can_continue) {
        if(previousDateCase?.status!==item.status)throw signatureError("Key-in date review: "+dates.findings.filter(row=>row.same_day_acknowledgment_required||!["PASS","REVIEW"].includes(row.status)).map(row=>row.message).join(" | "),409);
        if(item.status==="ready_to_key_in")item.status="needs_confirmation";
      }
    }
    if(action!=="IMPORT_CASE"&&(item.status==="ready_to_key_in"||(item.status==="keyed"&&previousDateCase?.status!==item.status))){
      const blockers=keyInCompletionBlockers(item,this.listDocuments(id));
      if(blockers.length){
        if(previousDateCase?.status!==item.status)throw signatureError(blockers.join(" | "),409);
        item.status="needs_confirmation";
      }
    }
    this.db.prepare(`INSERT INTO cases(id,label,insured_name,case_type,carrier,policy_number,quote_number,vin,client_code,status,case_json,archived,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET label=excluded.label,insured_name=excluded.insured_name,case_type=excluded.case_type,carrier=excluded.carrier,policy_number=excluded.policy_number,quote_number=excluded.quote_number,vin=excluded.vin,client_code=excluded.client_code,status=excluded.status,case_json=excluded.case_json,updated_at=excluded.updated_at`)
      .run(id, item.label, item.insured?.name || "", item.case_type || "", item.policy?.company || "", item.policy?.policy_number || "", item.policy?.auto_quote_number || item.policy?.hab_quote_number || item.policy?.quote_number || "", vehicle?.vin || item.ownership?.vin || "", item.policy?.client_code || "", item.status || "new", json(item), 0, stamp, stamp);
    audit(this.db, action, { caseId: id }); return this.getCase(id);
  }
  renameCase(id, label) { const item = this.getCase(id); if (!item) return null; item.label = String(label).trim(); return this.upsertCase({ case: item }, "RENAME_CASE"); }
  archiveCase(id) { this.db.prepare("UPDATE cases SET archived=1,updated_at=? WHERE id=? AND deleted_at IS NULL").run(now(), safeId(id)); audit(this.db, "ARCHIVE_CASE", { caseId: id }); }
  deleteCase(id) {
    id = safeId(id); const folder = resolve(this.paths.documents, id); if (!inside(this.paths.documents, folder)) throw new Error("Unsafe case path");
    this.db.exec("BEGIN IMMEDIATE"); try { this.db.prepare("DELETE FROM cases WHERE id=?").run(id); audit(this.db, "DELETE_CASE", { caseId: id, details: { tombstone: true } }); this.db.exec("COMMIT"); } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    if (existsSync(folder)) rmSync(folder, { recursive: true, force: true });
  }

  logicalDocuments(physicalFileId) { return this.db.prepare("SELECT * FROM logical_documents WHERE physical_file_id=? ORDER BY created_at,id").all(physicalFileId).map((row) => ({ id: row.id, caseId: row.case_id, physicalFileId: row.physical_file_id, documentType: row.document_type, title: row.title, startPage: row.start_page ?? undefined, endPage: row.end_page ?? undefined, subjectName: row.subject_name ?? undefined, subjectType: row.subject_type ?? undefined, subjectId: row.subject_id ?? undefined, documentSubtype: row.document_subtype ?? undefined, presenceStatus: row.presence_status, parseStatus: row.parse_status, validationStatus: row.validation_status, classificationSource: row.classification_source, classificationConfidence: row.classification_confidence ?? undefined, createdAt: row.created_at, updatedAt: row.updated_at })); }
  syncLogicalDocuments(caseId, physicalFileId, record, source = "AUTOMATIC") {
    const stamp = now(); let items = record.logicalDocuments;
    if (items === undefined) items = [{ id: randomUUID(), physicalFileId, documentType: record.documentType, title: record.fileName, startPage: 1, endPage: record.pageCount, presenceStatus: "FOUND", parseStatus: record.state === "PARSED" ? "PARSED" : record.state === "FAILED" ? "FAILED" : "NOT_EVALUATED", validationStatus: record.validation?.validationStatus === "COMPLETE" ? "VALID" : "NOT_EVALUATED", classificationSource: source, classificationConfidence: record.classification?.confidence, createdAt: stamp, updatedAt: stamp }];
    this.db.prepare("DELETE FROM logical_documents WHERE physical_file_id=?").run(physicalFileId);
    const insert = this.db.prepare("INSERT INTO logical_documents(id,case_id,physical_file_id,document_type,title,start_page,end_page,subject_name,subject_type,subject_id,document_subtype,presence_status,parse_status,validation_status,classification_source,classification_confidence,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    for (const item of items) insert.run(safeId(item.id, "logical document id"), caseId, physicalFileId, item.documentType, item.title || item.documentType, item.startPage ?? null, item.endPage ?? item.startPage ?? null, item.subjectName ?? null, item.subjectType ?? null, item.subjectId ?? null, item.documentSubtype ?? null, item.presenceStatus || "FOUND", item.parseStatus || "NOT_EVALUATED", item.validationStatus || "NOT_EVALUATED", item.classificationSource || source, item.classificationConfidence ?? null, item.createdAt || stamp, stamp);
    return this.logicalDocuments(physicalFileId);
  }
  listDocuments(caseId) { return this.db.prepare("SELECT id,original_filename,stored_filename,record_json FROM documents WHERE case_id=? AND deleted_at IS NULL ORDER BY uploaded_at").all(safeId(caseId)).map((row) => { const compacted = compactPackageRecord(parse(row.record_json)); const record = compacted.record; const file = this.documentPath(row.id); const currentSourceHash = file ? cachedSourceHash(file.path) : "MISSING";
    // A current checksum authenticates only today's file, not any old extraction.
    // Keep the stored record unchanged and surface the original for review.
    if (!record.sourceHash && hasLegacyExtraction(record)) {
      record.state = "NEEDS_REVIEW";
      record.staleExtraction = true;
      record.error = "Original source was not verified for older extracted data. Replace with the current original and extract again before use.";
    } else if (!record.sourceHash && currentSourceHash !== "MISSING") record.sourceHash = currentSourceHash;
    // Read path must not write: missing logical documents are backfilled by the
    // one-time migrateLogicalDocuments() at server startup. Return whatever the
    // table has (possibly empty) instead of synthesizing rows on read.
    const logicalDocuments = this.logicalDocuments(row.id); return { ...record, currentSourceHash, originalFileName: row.original_filename, currentFileName: row.stored_filename, logicalDocuments }; }); }
  getDocument(id) { return this.db.prepare("SELECT * FROM documents WHERE id=? AND deleted_at IS NULL").get(safeId(id, "document id")); }

  // Resolve an actual saved application, not a checklist id. A segmented file
  // requires a concrete active application section. The saved source SHA-256 must
  // match the bytes on disk, including after a restart or external modification.
  signatureReference(caseItem, documentId, logicalDocumentId) {
    if (!documentId) return null;
    const expected = caseItem.case_type === "new_auto" ? "AUTO_APPLICATION" : isSignedNewBusiness(caseItem) ? "HAB_APPLICATION" : null;
    if (!expected) return null;
    const row = this.db.prepare("SELECT * FROM documents WHERE id=? AND case_id=? AND deleted_at IS NULL").get(safeId(documentId, "document id"), caseItem.case_id);
    if (!row) return null;
    const file = this.documentPath(row.id);
    if (!file) return null;
    const record = parse(row.record_json);
    // A security-sensitive verification must hash actual bytes, not trust the mtime/size cache.
    const actualHash = createHash("sha256").update(readFileSync(file.path)).digest("hex");
    if (!record.sourceHash || record.staleExtraction || actualHash !== record.sourceHash) return null;
    const sections = this.logicalDocuments(row.id);
    if (logicalDocumentId) {
      const section = sections.find((candidate) => candidate.id === logicalDocumentId && candidate.documentType === expected && candidate.presenceStatus === "FOUND");
      if (!section) return null;
      const start = section.startPage ?? 1, end = section.endPage ?? start;
      if ((record.withdrawnSectionRanges ?? []).some(range => start <= range.endPage && end >= range.startPage)) return null;
      return { documentId: row.id, logicalDocumentId, documentType: expected, startPage: section.startPage, endPage: section.endPage };
    }
    if (sections.length || record.documentType !== expected || (record.withdrawnSectionRanges ?? []).length) return null;
    return { documentId: row.id, documentType: expected };
  }
  signedEvidenceStillValid(item) {
    if (!item?.signed) return true;
    if (!item.signed_document_id || !item.signed_verified_at) return false;
    const ref = this.signatureReference(item, item.signed_document_id, item.signed_logical_document_id);
    if (!ref) return false;
    if (item.signed_evidence_document_type && item.signed_evidence_document_type !== ref.documentType) return false;
    if (item.signed_logical_document_id && (
      item.signed_evidence_start_page !== undefined && item.signed_evidence_start_page !== ref.startPage ||
      item.signed_evidence_end_page !== undefined && item.signed_evidence_end_page !== ref.endPage
    )) return false;
    return true;
  }
  evidenceReference(item, documentId, logicalDocumentId, allowed) {
    if (!documentId) return null;
    const row=this.getDocument(documentId);
    if (!row || row.case_id!==item.case_id) return null;
    const file=this.documentPath(documentId);
    if (!file) return null;
    const record=parse(row.record_json);
    const checksum=createHash("sha256").update(readFileSync(file.path)).digest("hex");
    if (!record.sourceHash || record.staleExtraction || record.sourceHash!==checksum) return null;
    const sections=this.logicalDocuments(documentId);
    if (logicalDocumentId) {
      const sec=sections.find(x=>x.id===logicalDocumentId&&x.presenceStatus==="FOUND"&&allowed.includes(x.documentType));
      if (!sec || (record.withdrawnSectionRanges??[]).some(r=>(sec.startPage??1)<=r.endPage&&(sec.endPage??sec.startPage??1)>=r.startPage)) return null;
      return {documentId,logicalDocumentId,type:sec.documentType,hash:checksum,startPage:sec.startPage,endPage:sec.endPage};
    }
    if (sections.length || !allowed.includes(record.documentType) || record.withdrawnSectionRanges?.length) return null;
    return {documentId,type:record.documentType,hash:checksum};
  }
  namedInsuredComparisonStillValid(item) {
    const data=item.named_insured_comparison;
    if (!data || !data.confirmed_at || !data.confirmed_by || !item.signed || !this.signedEvidenceStillValid(item)) return false;
    const app=this.evidenceReference(item,data.application?.document_id,data.application?.logical_document_id,[item.case_type==="new_auto"?"AUTO_APPLICATION":"HAB_APPLICATION"]);
    const quote=this.evidenceReference(item,data.quote?.document_id,data.quote?.logical_document_id,[item.case_type==="new_auto"?"AUTO_QUOTE":"HAB_QUOTE"]);
    const matched=(saved,live)=>Boolean(saved&&live&&saved.source_sha256===live.hash&&saved.document_type===live.type&&saved.start_page===live.startPage&&saved.end_page===live.endPage&&saved.logical_document_id===live.logicalDocumentId);
    const a=(data.application_names??[]).map(normPerson),b=(data.quote_names??[]).map(normPerson);
    return matched(data.application,app)&&matched(data.quote,quote)&&app.documentId===item.signed_document_id&&app.logicalDocumentId===item.signed_logical_document_id&&matchPeople(a,a)&&matchPeople(b,b);
  }
  saveNamedInsuredComparison(caseId,request,actor="Local Broker") {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const item=this.getCase(safeId(caseId));if(!item)throw signatureError("Case not found.",404);
      if (!isSignedNewBusiness(item))throw signatureError("New Business only.",400);
      const next={...item};
      if(request.verified===false) delete next.named_insured_comparison;
      else {
        if(!item.signed||!this.signedEvidenceStillValid(item))throw signatureError("Verify signed application first.");
        const app=this.evidenceReference(item,request.applicationDocumentId,request.applicationLogicalDocumentId,[item.case_type==="new_auto"?"AUTO_APPLICATION":"HAB_APPLICATION"]);
        const quote=this.evidenceReference(item,request.quoteDocumentId,request.quoteLogicalDocumentId,[item.case_type==="new_auto"?"AUTO_QUOTE":"HAB_QUOTE"]);
        if(!app||!quote||app.documentId!==item.signed_document_id||app.logicalDocumentId!==item.signed_logical_document_id)throw signatureError("Choose the verified Application and an active Quote.");
        const a=request.applicationNames,b=request.quoteNames;
        if(!Array.isArray(a)||!Array.isArray(b)||!matchPeople(a.map(normPerson),a.map(normPerson))||!matchPeople(b.map(normPerson),b.map(normPerson))||a.length>8||b.length>8)throw signatureError("Provide unique document-specific named insured names.",400);
        const binding=x=>({document_id:x.documentId,logical_document_id:x.logicalDocumentId,document_type:x.type,source_sha256:x.hash,start_page:x.startPage,end_page:x.endPage});
        next.named_insured_comparison={application:binding(app),quote:binding(quote),application_names:a.map(x=>x.trim()),quote_names:b.map(x=>x.trim()),confirmed_at:now(),confirmed_by:actor};
      }
      this.upsertCase({case:next},"UPDATE_CASE",{trustedSignature:true});
      audit(this.db,request.verified===false?"INSURED_NAMES_REVOKED":"INSURED_NAMES_COMPARED",{caseId,details:{actor}});
      this.db.exec("COMMIT");return this.getCase(caseId);
    }catch(e){this.db.exec("ROLLBACK");throw e}
  }
  intakeOpcf43TargetStillValid(item) {
    const saved=item.intake_opcf43_vehicle_target;
    const vehicles=item.vehicles??[];
    if(!saved || !saved.verified_at || !saved.verified_by ||
      !saved.vehicle_key || !saved.vehicle_vin ||
      vehicles.length<2 || !selectedPolicyOpcf43(item) ||
      !validSubjects(supportedVehicles(item)))return false;
    return vehicles.filter(vehicle=>
      String(vehicle.id||vehicle.vin||"").trim().toUpperCase()===saved.vehicle_key.toUpperCase() &&
      String(vehicle.vin||"").trim().toUpperCase()===saved.vehicle_vin.toUpperCase()).length===1;
  }
  intakeOpcf43ProofTargetMatches(item, subject) {
    if (supportedVehicles(item).length < 2 || !selectedPolicyOpcf43(item)) return true;
    return this.intakeOpcf43TargetStillValid(item) &&
      item.intake_opcf43_vehicle_target.vehicle_key.toUpperCase() === String(subject).toUpperCase();
  }
  saveIntakeOpcf43Target(caseId,request,actor="Local Broker") {
    this.db.exec("BEGIN IMMEDIATE");
    try{
      const item=this.getCase(safeId(caseId));
      if(!item)throw signatureError("Case not found.",404);
      const next={...item};
      if(request?.verified===false){
        delete next.intake_opcf43_vehicle_target;
      }else{
        const key=String(request?.vehicleKey??"").trim();
        const vehicles=item.vehicles??[],keys=supportedVehicles(item);
        if(!selectedPolicyOpcf43(item) || vehicles.length<2 ||
          !validSubjects(keys))throw signatureError("Select policy-level OPCF 43 on a valid multi-vehicle case first.",409);
        const matching=vehicles.filter(vehicle=>
          String(vehicle.id||vehicle.vin||"").trim().toUpperCase()===key.toUpperCase());
        if(matching.length!==1 || !String(matching[0].vin||"").trim())
          throw signatureError("OPCF 43 requires one specific rated vehicle with a VIN.",409);
        next.intake_opcf43_vehicle_target={
          vehicle_key:String(matching[0].id||matching[0].vin).trim(),
          vehicle_vin:String(matching[0].vin).trim().toUpperCase(),
          verified_at:now(),verified_by:actor
        };
      }
      const proofs=next[proofKeyName]??[];
      const live=proofs.filter(proof=>proof.purpose!=="OPCF43" || this.intakeProofStillValid(next,proof));
      if (live.length!==proofs.length) {
        next[proofKeyName]=live;
        audit(this.db,"INTAKE_PROOF_REVOKED",{caseId,details:{reason:"opcf43-target-changed"}});
      }
      this.upsertCase({case:next},"UPDATE_CASE",{trustedSignature:true});
      audit(this.db,request?.verified===false?"OPCF43_TARGET_REVOKED":"OPCF43_TARGET_ASSIGNED",{
        caseId,details:{actor,vehicle:next.intake_opcf43_vehicle_target?.vehicle_key??null}});
      this.db.exec("COMMIT");return this.getCase(caseId);
    }catch(e){this.db.exec("ROLLBACK");throw e}
  }
  intakeProofStillValid(item,proof) {
    const types=supportDocs[proof?.purpose]?.[proof?.code];
    if (!types || !proof?.verified_at || !proof?.verified_by || !proof.subject_key) return false;
    const vehicleKeys=supportedVehicles(item),driverKeys=supportedPeople(item);
    const targets=proof.purpose==="DISCOUNT" && discountSubjects[proof.code]==="DRIVER"?driverKeys:vehicleKeys;
    if (!validSubjects(targets) || !targets.some(value=>value.toUpperCase()===String(proof.subject_key).toUpperCase())) return false;
    if (proof.purpose==="OPCF43" && !this.intakeOpcf43ProofTargetMatches(item,proof.subject_key)) return false;
    const ref=this.evidenceReference(item,proof.document_id,proof.logical_document_id,types);
    if (!ref || ref.hash!==proof.source_sha256 || ref.type!==proof.document_type ||
      ref.logicalDocumentId!==proof.logical_document_id ||
      ref.startPage!==proof.start_page || ref.endPage!==proof.end_page) return false;
    if(proof.purpose==="OPCF43")return opcf43BillOfSaleValid(item,proof,this.listDocuments(item.case_id));
    if (proof.purpose!=="SIGNED_OPCF") return true;
    const people= [item.insured?.name,...(item.insured?.co_insured??[]).map(p=>p?.name)].map(normPerson);
    return Boolean(ref.logicalDocumentId && Number.isInteger(proof.signature_page) &&
      Number.isInteger(ref.startPage)&&Number.isInteger(ref.endPage) &&
      proof.signature_page>=ref.startPage && proof.signature_page<=ref.endPage &&
      people.some(person=>matchPeople([person],[proof.signer_name])));
  }
  saveIntakeProof(caseId,request,actor="Local Broker") {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const item=this.getCase(safeId(caseId)); if(!item)throw signatureError("Case not found.",404);
      const purpose=String(request?.purpose??""),code=String(request?.code??"").toUpperCase(),
        requestedSubject=String(request?.subjectKey??"").trim(),types=supportDocs[purpose]?.[code];
      const targetType=purpose==="DISCOUNT"&&discountSubjects[code]==="DRIVER"?"DRIVER":"VEHICLE";
      const possibleTargets=targetType==="DRIVER"?supportedPeople(item):supportedVehicles(item);
      if(!types||!requestedSubject||!validSubjects(possibleTargets))
        throw signatureError("Invalid evidence purpose or ambiguous current evidence subject.",400);
      const opcfVehicle=purpose==="OPCF43"?currentOpcf43Vehicle(item,requestedSubject):undefined;
      const subject=opcfVehicle?String(opcfVehicle.id||opcfVehicle.vin).trim():possibleTargets.find(x=>x.toUpperCase()===requestedSubject.toUpperCase())??requestedSubject;
      const identity=purpose+"|"+code+"|"+subject.toUpperCase();
      const before=item.intake_support_evidence??[];
      const next={...item,intake_support_evidence:before.filter(p=>supportIdentity(p)!==identity)};
      if(request.action==="verify") {
        const target=purpose==="DISCOUNT"&&discountSubjects[code]==="DRIVER"?
          supportedPeople(item):supportedVehicles(item);
        if(!target.some(value=>value.toUpperCase()===subject.toUpperCase()))
          throw signatureError("Evidence must match an active vehicle or driver.",400);
        if(purpose==="OPCF43" && !this.intakeOpcf43ProofTargetMatches(item,subject))
          throw signatureError(this.intakeOpcf43TargetStillValid(item) ?
            "OPCF 43 supporting evidence must match the saved target vehicle." :
            "Save the selected OPCF 43 vehicle before verifying its supporting document.",409);
        if(request.confirmed!==true)throw signatureError("Broker must explicitly verify the supporting document.",400);
        const ref=this.evidenceReference(item,request.documentId,request.logicalDocumentId,types);
        if(!ref || !ref.logicalDocumentId)throw signatureError("Select an active, hashed and classified document section.",409);
        if (next.intake_support_evidence.some(p=>p.purpose===purpose&&p.code===code&&
          p.document_id===ref.documentId&&p.logical_document_id===ref.logicalDocumentId&&
          String(p.subject_key).toUpperCase()!==subject.toUpperCase()))
          throw signatureError("One document section cannot prove the same endorsement or discount for different subjects.",409);
        let vehicleVin;
        if(purpose==="OPCF43"){
          const vehicle=currentOpcf43Vehicle(item,subject);
          if(!vehicle||!opcf43SourceMatchesVehicle(item,subject,this.listDocuments(caseId),ref.documentId,ref.logicalDocumentId))throw signatureError("Bill of Sale must be explicitly associated with this unique current vehicle and VIN; unassigned or another vehicle's evidence is not verified.",409);
          vehicleVin=String(vehicle.vin).trim().toUpperCase();
        }
        const proof={
          purpose,code,subject_key:subject,...(vehicleVin?{vehicle_vin:vehicleVin}:{}),document_id:ref.documentId,
          logical_document_id:ref.logicalDocumentId,document_type:ref.type,source_sha256:ref.hash,
          start_page:ref.startPage,end_page:ref.endPage,verified_at:now(),verified_by:actor
        };
        if(purpose==="SIGNED_OPCF"){
          const name=String(request.signerName??"").trim(),page=request.signaturePage;
          const allowed=people(item);
          if(!allowed.some(person=>matchPeople([person],[name]))||!name||!Number.isInteger(page)||
            !Number.isInteger(ref.startPage)||!Number.isInteger(ref.endPage)||
            page<ref.startPage||page>ref.endPage)
            throw signatureError("Signed OPCF needs the named policyholder's manually confirmed signature page.",409);
          proof.signer_name=name;proof.signature_page=page;
        }
        next.intake_support_evidence.push(proof);
      } else if(request.action!=="revoke")throw signatureError("Unknown evidence action.",400);
      this.upsertCase({case:next},"UPDATE_CASE",{trustedSignature:true});
      audit(this.db,request.action==="verify"?"INTAKE_PROOF_VERIFIED":"INTAKE_PROOF_REVOKED",{
        caseId,documentId:request.documentId??null,details:{purpose,code,subject,actor}});
      this.db.exec("COMMIT");return this.getCase(caseId);
    }catch(e){this.db.exec("ROLLBACK");throw e}
  }
  saveIntakeDiscountReview(caseId,request,actor="Local Broker") {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const item=this.getCase(safeId(caseId));if(!item)throw signatureError("Case not found.",404);
      if(!["new_auto","auto_policy_change"].includes(item.case_type))
        throw signatureError("Discount review is for Auto submissions.",400);
      const input=request?.selections;
      if(!Array.isArray(input)||input.length>60)throw signatureError("Discount selections must be an array.",400);
      const selections=[],seen=new Set();
      for(const entry of input){
        const kind=String(entry?.kind??""),key=String(entry?.subject_key??"").trim();
        const targetType=discountSubjects[kind];
        if(!targetType)throw signatureError("Unknown discount category.",400);
        const available=targetType==="DRIVER"?supportedPeople(item):supportedVehicles(item);
        const canonical=available.find(value=>value.toUpperCase()===key.toUpperCase());
        if(!validSubjects(available)||!canonical||seen.has(kind+"|"+canonical.toUpperCase()))
          throw signatureError("Discount must refer to one distinct current driver or vehicle.",409);
        seen.add(kind+"|"+canonical.toUpperCase());selections.push({kind,subject_key:canonical});
      }
      const next={...item,intake_discount_review:{reviewed_at:now(),reviewed_by:actor,selections}};
      this.upsertCase({case:next},"UPDATE_CASE",{trustedSignature:true});
      audit(this.db,"INTAKE_DISCOUNTS_REVIEWED",{caseId,details:{actor,selections}});
      this.db.exec("COMMIT");return this.getCase(caseId);
    }catch(e){this.db.exec("ROLLBACK");throw e}
  }
  saveKeyInDateEvidence(caseId,request,actor="Local Broker") {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const item=this.getCase(safeId(caseId));
      if(!item||!isDateReviewedNewBusiness(item))throw signatureError("Date review requires an existing Auto/Home/Condo/Tenant new-business Case.",400);
      const next={...item,keyin_date_evidence:[...(item.keyin_date_evidence??[])]};
      if(request.action==="override_same_day") {
        const findings=reviewKeyInDates(item,this.listDocuments(caseId)).findings;
        const hardStop=findings.find(row=>row.kind==="signature"&&row.days===0&&row.status==="STOP");
        if(hardStop)throw signatureError(hardStop.message,409);
        const finding=findings.find(row=>row.same_day_acknowledgment_required);
        const reason=typeof request.reason==="string"?request.reason.trim():"";
        const context=sameDaySignatureContext(item);
        if(!finding||request.context!==context||!reason||reason.length>500)
          throw signatureError("Confirm the current same-day warning and enter a reason (1–500 characters).",409);
        next.same_day_signature_override={context,reason,verified_at:now(),verified_by:actor};
        audit(this.db,"KEYIN_SAME_DAY_OVERRIDE",{caseId,details:{reason,date:finding.actual_date,effectiveDate:finding.effective_date}});
      } else if(request.action==="revoke") {
        if(!next.keyin_date_evidence.some(row=>row.id===request.id))throw signatureError("Date evidence record not found.",409);
        next.keyin_date_evidence=next.keyin_date_evidence.filter(row=>row.id!==request.id);
      } else {
        const kind=request.kind,signerMode=kind==="signature"&&request.required_signers!==undefined;
        if(request.required_signers!==undefined&&!signerMode)throw signatureError("Required signer dates apply only to application signing.",400);
        if(request.action!=="verify"||!["signature","quote","mvr"].includes(kind)||request.same_policy!==true||
          (!signerMode&&!businessDate(request.date,kind)))throw signatureError("Verify the actual date and that the original belongs to this policy; use YYYY-MM-DD or an offset-qualified completed-signature timestamp.",400);
        if(kind==="mvr"&&!autoMvrContext(item,this.listDocuments(caseId)).applicable)throw signatureError("MVR date review does not apply to Home.",400);
        const ref=this.evidenceReference(item,request.documentId,request.logicalDocumentId,keyInDateTypes(item,kind));
        if(!ref||!ref.logicalDocumentId)throw signatureError("Select this Case's active, hashed source section.",409);
        const page=request.evidence_page;
        if(!Number.isInteger(page)||page<(ref.startPage??1)||page>(ref.endPage??ref.startPage??1))throw signatureError("Evidence page must be inside the selected section.",400);
        let signatureApplication,requiredSigners;
        if(signerMode) {
          const expected=item.case_type==="new_auto"?"AUTO_APPLICATION":"HAB_APPLICATION";
          if(ref.type!==expected||(item.signed&&(item.signed_document_id!==ref.documentId||item.signed_logical_document_id!==ref.logicalDocumentId||!this.signedEvidenceStillValid(item))))throw signatureError("Choose the current application itself as the required-signer roster source.",409);
          signatureApplication={document_id:ref.documentId,logical_document_id:ref.logicalDocumentId,document_type:ref.type,source_sha256:ref.hash,start_page:ref.startPage,end_page:ref.endPage};
          const input=request.required_signers;
          if(!input||input.roster_confirmed!==true||!Array.isArray(input.names)||!input.names.length||input.names.length>16||
            input.names.some(name=>typeof name!=="string"||!name.trim()||name.length>200)||
            new Set(input.names.map(signerNameKey)).size!==input.names.length||!Array.isArray(input.entries)||input.entries.length>64)throw signatureError("Confirm the complete, unique required-signer list from this application; do not infer it from optional signatures or Case names.",400);
          const names=input.names.map(name=>name.trim()),entries=[],optionalNames=[];
          for(const entry of input.entries){
            if(!entry||typeof entry.name!=="string"||!entry.name.trim()||entry.name.length>200||typeof entry.completed!=="boolean")throw signatureError("Identify each signer and whether actual signing is complete.",400);
            const name=entry.name.trim(),required=names.some(value=>signerNameKey(value)===signerNameKey(name));
            if(!required){if(entry.required!==false)throw signatureError("Identify an extra signature as optional or include it in the checked required-signer list.",409);optionalNames.push(name);continue;}
            if(entry.required===false)throw signatureError("A required signer cannot also be marked optional.",409);
            const date=entry.completed?String(entry.date??""):"";
            if(date&&!businessDate(date,"signature"))throw signatureError("Use an actual completed signature date or offset-qualified timestamp; leave an unknown date blank.",400);
            let evidence={};
            if(entry.completed&&date){
              const proof=this.evidenceReference(item,entry.documentId,entry.logicalDocumentId,keyInDateTypes(item,"signature"));
              if(entry.same_application!==true||!proof||!proof.logicalDocumentId||
                (proof.type!=="OTHER"&&(proof.documentId!==ref.documentId||proof.logicalDocumentId!==ref.logicalDocumentId)))throw signatureError("Confirm this signer date from the same current application or its explicitly linked signing audit.",409);
              if(!Number.isInteger(entry.evidence_page)||entry.evidence_page<(proof.startPage??1)||entry.evidence_page>(proof.endPage??proof.startPage??1))throw signatureError("Signer date page must be inside its source section.",400);
              evidence={document_id:proof.documentId,logical_document_id:proof.logicalDocumentId,document_type:proof.type,source_sha256:proof.hash,start_page:proof.startPage,end_page:proof.endPage,evidence_page:entry.evidence_page,same_application:true};
            }
            entries.push({name,completed:entry.completed,date,...evidence});
          }
          requiredSigners={names,roster_confirmed:true,entries,...(optionalNames.length?{optional_names:[...new Set(optionalNames)]}:{})};
        } else if(kind==="signature") {
          if(item.signed!==true||!this.signedEvidenceStillValid(item)||request.completed_signature!==true)throw signatureError("Verify the actual completed signature in this Case's current signed application, not a draft, planned date or verification timestamp.",409);
          if(ref.type==="OTHER"?request.signature_audit_confirmed!==true:
            item.signed_document_id!==ref.documentId||item.signed_logical_document_id!==ref.logicalDocumentId)throw signatureError("Confirm this signing audit belongs to the current verified signed application; an audit date never verifies signing by itself.",409);
          const app=this.evidenceReference(item,item.signed_document_id,item.signed_logical_document_id,[item.case_type==="new_auto"?"AUTO_APPLICATION":"HAB_APPLICATION"]);
          if(!app)throw signatureError("Current signed application evidence is unavailable.",409);
          signatureApplication={document_id:app.documentId,logical_document_id:app.logicalDocumentId,document_type:app.type,source_sha256:app.hash,start_page:app.startPage,end_page:app.endPage};
        }
        let driver;
        if(kind==="mvr") {
          const matching=(item.drivers??[]).filter(d=>dateDriverKey(d)===request.driver_key);
          if(matching.length!==1||request.driver_confirmed!==true)throw signatureError("Confirm the actual pulled date for one uniquely identified applicable driver.",409);
          driver=matching[0];
          const record=this.listDocuments(caseId).find(r=>r.id===ref.documentId);
          if(!mvrDriverEvidenceAgrees(record,ref.logicalDocumentId,driver))throw signatureError("MVR section belongs to a different driver or contains a conflicting licence number. Review the original.",409);
        }
        const row={id:randomUUID(),kind,date:signerMode?"":request.date,evidence_page:page,same_policy:true,policy_identity:datePolicyIdentity(item),
          ...(kind==="mvr"&&item.case_type!=="new_auto"?{auto_policy_context:autoMvrContext(item,this.listDocuments(caseId)).identity}:{}),
          document_id:ref.documentId,logical_document_id:ref.logicalDocumentId,document_type:ref.type,
          source_sha256:ref.hash,start_page:ref.startPage,end_page:ref.endPage,
          ...(driver?{driver_key:dateDriverKey(driver),driver_identity:dateDriverIdentity(driver)}:{}),
          ...(kind==="signature"?{...(requiredSigners?{required_signers:requiredSigners}:{completed_signature:true}),signature_audit:ref.type==="OTHER",signature_application:signatureApplication}:{}),verified_at:now(),verified_by:actor};
        const same=old=>old.kind===kind&&old.driver_key===row.driver_key&&old.document_id===row.document_id&&old.logical_document_id===row.logical_document_id&&old.evidence_page===page&&Boolean(old.required_signers)===signerMode;
        const previous=next.keyin_date_evidence.filter(same);
        if(next.keyin_date_evidence.length>=128&&!previous.length)throw signatureError("Review existing date sources before adding more.",409);
        next.keyin_date_evidence=[...next.keyin_date_evidence.filter(old=>!same(old)),row];
        audit(this.db,"KEYIN_DATE_CONFIRMED",{caseId,details:{kind,source:row.document_id,page,previousDates:previous.map(old=>old.date),date:row.date,...(requiredSigners?{requiredSigners,previousRequiredSigners:previous.map(old=>old.required_signers)}:{})}});
      }
      // Allow corrections even for historical completed Cases; no readiness action here.
      this.upsertCase({case:next},"KEYIN_DATE_EVIDENCE",{trustedSignature:true});
      if(request.action==="revoke")audit(this.db,"KEYIN_DATE_REVOKED",{caseId,details:{id:request.id}});
      this.db.exec("COMMIT");return this.getCase(caseId);
    } catch(error){this.db.exec("ROLLBACK");throw error;}
  }

  saveIntakeWarningFacts(caseId,facts,actor="Local Broker") {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const item=this.getCase(safeId(caseId));if(!item)throw signatureError("Case not found.",404);
      const issue=String(facts?.quote_issued_date??""),planned=String(facts?.planned_bind_date??"");
      if((issue&&!isValidDay(issue))||(planned&&!isValidDay(planned))||
        ![true,false,undefined].includes(facts?.quote_bound))
        throw signatureError("Quote dates and bound status must be explicitly valid.",400);
      const damaged=facts?.vehicle_physical_damage??[];
      if(!Array.isArray(damaged)||damaged.length>50)throw signatureError("Vehicle coverages must be an array.",400);
      const vehicles=supportedVehicles(item),seen=new Set();
      for(const entry of damaged){
        if(!vehicles.includes(entry?.vehicle_key)||seen.has(entry.vehicle_key)||
          typeof entry.selected!=="boolean")throw signatureError("Physical Damage selection must match a unique vehicle.",400);
        seen.add(entry.vehicle_key);
      }
      const next={...item,intake_warning_facts:{
        ...(issue?{quote_issued_date:issue}:{}),...(planned?{planned_bind_date:planned}:{}),
        ...(facts.quote_bound===undefined?{}:{quote_bound:facts.quote_bound}),
        vehicle_physical_damage:damaged.map(p=>({vehicle_key:p.vehicle_key,selected:p.selected}))
      }};
      this.upsertCase({case:next},"UPDATE_CASE",{trustedSignature:true});
      audit(this.db,"INTAKE_WARNING_FACTS_CONFIRMED",{caseId,details:{actor,vehicle_count:damaged.length}});
      this.db.exec("COMMIT");return this.getCase(caseId);
    }catch(e){this.db.exec("ROLLBACK");throw e}
  }
  transactionAuthorizationReference(item, documentId, logicalDocumentId) {
    if (!["auto_policy_change", "home_policy_change"].includes(item.case_type)) return null;
    if (!documentId) return null;
    const row = this.getDocument(documentId);
    if (!row || row.case_id !== item.case_id) return null;
    const file = this.documentPath(row.id);
    if (!file) return null;
    const record = parse(row.record_json);
    const fingerprint = createHash("sha256").update(readFileSync(file.path)).digest("hex");
    if (!record.sourceHash || record.sourceHash !== fingerprint || record.staleExtraction) return null;
    const types = transactionTypes(item);
    const allowed = types.cancel ? ["CANCELLATION_REQUEST"] :
      types.name ? ["POLICY_CHANGE", "OPCF_FORM"] :
      types.payment ? ["PAYMENT_AUTHORIZATION", "POLICY_CHANGE"] :
      ["POLICY_CHANGE", "OPCF_FORM"];
    const sections = this.logicalDocuments(row.id);
    if (logicalDocumentId) {
      const section = sections.find(s => s.id === logicalDocumentId && s.presenceStatus === "FOUND" && allowed.includes(s.documentType));
      if (!section) return null;
      if ((record.withdrawnSectionRanges ?? []).some(r =>
        (section.startPage ?? 1) <= r.endPage && (section.endPage ?? section.startPage ?? 1) >= r.startPage)) return null;
      return { documentId, logicalDocumentId, type: section.documentType, hash: fingerprint,
        startPage: section.startPage, endPage: section.endPage };
    }
    if (sections.length && (sections.length > 1 || sections[0].presenceStatus !== "FOUND" || !allowed.includes(sections[0].documentType)))
      return null;
    if (!sections.length && !allowed.includes(record.documentType)) return null;
    if (record.withdrawnSectionRanges?.length) return null;
    return { documentId, type: sections[0]?.documentType ?? record.documentType, hash: fingerprint };
  }
  transactionAuthorizationStillValid(item) {
    const auth = item.transaction_authorization;
    if (!auth?.verified) return false;
    const ref = this.transactionAuthorizationReference(item, auth.document_id, auth.logical_document_id);
    if(!ref||ref.hash!==auth.source_sha256||ref.type!==auth.document_type||(auth.logical_document_id!==undefined&&(ref.startPage!==auth.start_page||ref.endPage!==auth.end_page)))return false;
    const types=transactionTypes(item),expected=people(item),required=expected.length>1||types.cancel;
    if(!matchPeople(expected,expected))return false;
    if(types.cancel&&(auth.authorization_type!=="CANCELLATION_REQUEST"||auth.document_type!=="CANCELLATION_REQUEST"))return false;
    if(!required&&!auth.signers?.length)return true;
    if(!matchPeople(expected,expected)||!Array.isArray(auth.signers)||!matchPeople(auth.signers.map(s=>normPerson(s.name)),expected))return false;
    const allowed=types.cancel?["CANCELLATION_REQUEST"]:types.name?["POLICY_CHANGE","OPCF_FORM"]:types.payment?["PAYMENT_AUTHORIZATION","POLICY_CHANGE"]:["POLICY_CHANGE","OPCF_FORM"];
    return auth.signers.every(s=>{const v=this.evidenceReference(item,s.document_id,s.logical_document_id,allowed);return Boolean(s.verified_at&&s.verified_by&&v&&v.logicalDocumentId&&v.hash===s.source_sha256&&v.type===s.document_type&&v.startPage===s.start_page&&v.endPage===s.end_page&&Number.isInteger(s.signature_page)&&Number.isInteger(v.startPage)&&Number.isInteger(v.endPage)&&s.signature_page>=v.startPage&&s.signature_page<=v.endPage)});

  }
  localAuditorVersion(item) {
    const auth = item.transaction_authorization;
    if (auth?.verified_by !== "Local Auditor" || !this.transactionAuthorizationStillValid(item)) return null;
    // The local audit sequence changes even on same-millisecond reconfirmation.
    const event = this.db.prepare(`SELECT id, document_id, action, json_extract(details_json,'$.actor') AS role
      FROM audit_events WHERE case_id=? AND action IN
      ('TRANSACTION_AUTH_VERIFIED','TRANSACTION_AUTH_REVOKED','TRANSACTION_AUTH_WITHDRAWN')
      ORDER BY id DESC LIMIT 1`).get(item.case_id);
    return event?.action === "TRANSACTION_AUTH_VERIFIED" && event.role === "Local Auditor" &&
      event.document_id === auth.document_id ? event.id : null;
  }
  saveTransactionAuthorization(caseId, requested, actor = "Local Broker") {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const item = this.getCase(safeId(caseId)); if (!item) throw signatureError("Case not found.",404);
      if (!["auto_policy_change","home_policy_change"].includes(item.case_type))
        throw signatureError("Authorization is only for policy-change cases.",400);
      let next = { ...item };
      if (requested.verified) {
        const ref = this.transactionAuthorizationReference(item, requested.documentId, requested.logicalDocumentId);
        if (!ref) throw signatureError("Signed change authorization source is missing, mismatched, stale or withdrawn.");
        const types=transactionTypes(item),expected=people(item),required=expected.length>1||types.cancel;
        if(!matchPeople(expected,expected))throw signatureError("Named policyholders must be unique and non-empty.",409);
        const incoming=requested.signers;
        if(incoming!==undefined&&!Array.isArray(incoming))throw signatureError("Signer list must be an array.",400);
        if(required&&(!Array.isArray(incoming)||!matchPeople(incoming.map(s=>normPerson(s.name)),expected)))throw signatureError("Each named policyholder must have a distinct verified signature.",409);
        const allowed=types.cancel?["CANCELLATION_REQUEST"]:types.name?["POLICY_CHANGE","OPCF_FORM"]:types.payment?["PAYMENT_AUTHORIZATION","POLICY_CHANGE"]:["POLICY_CHANGE","OPCF_FORM"];
        const signers=(incoming??[]).map(s=>{
          const live=this.evidenceReference(item,s.documentId,s.logicalDocumentId,allowed);
          if(s.verified!==true||!expected.some(person=>matchPeople([person],[s.name]))||!live?.logicalDocumentId||!Number.isInteger(s.signaturePage)||!Number.isInteger(live.startPage)||!Number.isInteger(live.endPage)||s.signaturePage<live.startPage||s.signaturePage>live.endPage)throw signatureError("Signatures need manual confirmation, correct name, active document section and valid page.",409);
          return {name:s.name.trim(),document_id:live.documentId,logical_document_id:live.logicalDocumentId,document_type:live.type,source_sha256:live.hash,start_page:live.startPage,end_page:live.endPage,signature_page:s.signaturePage,verified_at:now(),verified_by:actor};
        });
        if(signers.length&&!matchPeople(signers.map(s=>normPerson(s.name)),expected))throw signatureError("Signer list does not match policyholders.",409);
        next.transaction_authorization={
          verified:true,authorization_type:types.cancel?"CANCELLATION_REQUEST":types.name?"NAME_CHANGE_REQUEST":"SIGNED_CHANGE_FORM",
          document_id:ref.documentId,logical_document_id:ref.logicalDocumentId,document_type:ref.type,source_sha256:ref.hash,verified_at:now(),verified_by:actor,start_page:ref.startPage,end_page:ref.endPage,...(signers.length?{signers}:{})
        };
      } else {
        if (actor === "Local Auditor") {
          const version = item.status === "in_review" ? this.localAuditorVersion(item) : null;
          const auth = item.transaction_authorization;
          if (requested.verified !== false || item.status !== "in_review" || !version ||
              requested.undoVersion !== version || requested.documentId !== auth.document_id ||
              requested.logicalDocumentId !== auth.logical_document_id || requested.sourceHash !== auth.source_sha256)
            throw signatureError("This review is no longer available to undo. Reload the case.", 409);
        }
        delete next.transaction_authorization;
        if (next.status === "keyed") next.status = "incomplete";
      }
      this.upsertCase({case:next}, "UPDATE_CASE", {trustedSignature:true});
      audit(this.db, requested.verified ? "TRANSACTION_AUTH_VERIFIED" : "TRANSACTION_AUTH_REVOKED", {
        caseId, documentId: requested.documentId ?? item.transaction_authorization?.document_id ?? null,
        details: { actor, ...(!requested.verified && actor === "Local Auditor" ? { undoneEventId: requested.undoVersion } : {}),
          authorizationType: next.transaction_authorization?.authorization_type ?? null } });
      this.db.exec("COMMIT");
      return this.getCase(caseId);
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }
  // Must be called inside the caller's transaction, AFTER modifying a document.
  // Prevents direct API calls, section edits and file replacement from leaving a
  // completed case with a signature that no longer has valid source evidence.
  revokeInvalidSignature(caseId, reason) {
    let item = this.getCase(caseId);
    let revokedAuthorization = false;
    if (item?.transaction_authorization && !this.transactionAuthorizationStillValid(item)) {
      const modified = { ...item };
      delete modified.transaction_authorization;
      if (modified.status === "keyed") modified.status = "incomplete";
      this.upsertCase({ case: modified }, "UPDATE_CASE", { trustedSignature: true });
      audit(this.db, "TRANSACTION_AUTH_WITHDRAWN", { caseId,
        documentId: item.transaction_authorization.document_id,
        details: {reason, logicalDocumentId: item.transaction_authorization.logical_document_id ?? null} });
      revokedAuthorization = true;
      item = this.getCase(caseId); // do not re-save a withdrawn authorization
    }
    if(item?.named_insured_comparison&&!this.namedInsuredComparisonStillValid(item)){const next={...item};delete next.named_insured_comparison;this.upsertCase({case:next},"UPDATE_CASE",{trustedSignature:true});audit(this.db,"INSURED_NAMES_EVIDENCE_WITHDRAWN",{caseId,details:{reason}});item=this.getCase(caseId)}
    if(item?.intake_support_evidence?.length){
      const live=item.intake_support_evidence.filter(proof=>this.intakeProofStillValid(item,proof));
      if(live.length!==item.intake_support_evidence.length){
        const next={...item,intake_support_evidence:live};
        this.upsertCase({case:next},"UPDATE_CASE",{trustedSignature:true});
        audit(this.db,"INTAKE_PROOF_WITHDRAWN",{caseId,details:{reason,removed:item.intake_support_evidence.length-live.length}});
        item=this.getCase(caseId);
      }
    }
    if (!item?.signed || this.signedEvidenceStillValid(item)) return revokedAuthorization;
    const cleared = clearSignature(item);
    this.upsertCase({ case: cleared }, "UPDATE_CASE", { trustedSignature: true });
    audit(this.db, "SIGNED_EVIDENCE_WITHDRAWN", { caseId, documentId: item.signed_document_id ?? null,
      details: { reason, logicalDocumentId: item.signed_logical_document_id ?? null,
        statusChanged: item.status === "keyed" ? "keyed->incomplete" : null } });
    return true;
  }
  // An atomic, audited signature transition. No other route can edit signed
  // fields, and the server checks the selected physical file and section itself.
  saveSignedCase(caseId, submitted, action, details = {}) {
    caseId = safeId(caseId);
    if (!["SIGNED_VERIFIED", "SIGNED_UNVERIFIED", "SIGNED_EVIDENCE_WITHDRAWN", "SIGNED_EVIDENCE_INVALID"].includes(action)) {
      throw signatureError("Unsupported signature action.", 400);
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.getCase(caseId);
      if (!existing) throw signatureError("Case not found.", 404);
      if (submitted?.case_id !== caseId || !isSignedNewBusiness(existing) || submitted.case_type !== existing.case_type) {
        throw signatureError("Signature transition is not valid for this case.", 400);
      }
      // A stale browser request must never move completion status or rewrite case identity.
      // Physical document edits already auto-revoke signed state inside their own transaction;
      // a subsequent browser notification is intentionally idempotent.
      if ((action === "SIGNED_EVIDENCE_WITHDRAWN" || action === "SIGNED_EVIDENCE_INVALID") && !existing.signed) {
        this.db.exec("COMMIT");
        return existing;
      }
      if ((action === "SIGNED_EVIDENCE_WITHDRAWN" || action === "SIGNED_EVIDENCE_INVALID") && this.signedEvidenceStillValid(existing)) {
        throw signatureError("The signed evidence is still valid; use manual unverify to revoke.");
      }
      let next = { ...submitted, case_id: existing.case_id, case_type: existing.case_type, status: existing.status };
      if (action === "SIGNED_VERIFIED") {
        const ref = this.signatureReference(existing, submitted.signed_document_id, submitted.signed_logical_document_id);
        if (!ref) throw signatureError("Signed application evidence is missing, changed, or not a current application section.");
        next = { ...next, signed: true, signed_verified_at: now(), signed_document_id: ref.documentId,
          signed_logical_document_id: ref.logicalDocumentId, signed_evidence_document_type: ref.documentType,
          signed_evidence_start_page: ref.startPage, signed_evidence_end_page: ref.endPage };
        details = { ...details, documentId: ref.documentId, logicalDocumentId: ref.logicalDocumentId ?? null, verifiedAt: next.signed_verified_at };
      } else {
        next = clearSignature(next);
        delete next.named_insured_comparison;
        details = { ...details, documentId: existing.signed_document_id ?? null, logicalDocumentId: existing.signed_logical_document_id ?? null,
          statusChanged: existing.status === "keyed" ? "keyed->incomplete" : null };
      }
      this.upsertCase({ case: next }, "UPDATE_CASE", { trustedSignature: true });
      audit(this.db, action, { caseId, documentId: next.signed_document_id ?? existing.signed_document_id ?? null, details });
      this.db.exec("COMMIT");
      return this.getCase(caseId);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  saveDocument(caseId, record, bytes, originalFilename, action = "UPLOAD_DOCUMENT", replacedDocumentId = null, options = {}) {
    record = { ...record, sourceHash: createHash("sha256").update(bytes).digest("hex") };
    caseId = safeId(caseId); const id = safeId(record.id, "document id"); const extension = extname(originalFilename).toLowerCase().replace(/[^.a-z0-9]/g, "").slice(0, 12);
    const preserveOnError = options.preserveOnError === true;
    let absolute, transactionStarted = false, commitAttempted = false;
    const state = () => {
      try { return !this.db.isOpen ? "UNAVAILABLE" : this.db.isTransaction === false ? "IDLE" :
        this.db.isTransaction === true ? "ACTIVE" : "UNKNOWN"; } catch { return "UNKNOWN"; }
    };
    try {
      const folder = resolve(this.paths.documents, caseId); if (!inside(this.paths.documents, folder)) throw new Error("Unsafe document directory"); mkdirSync(folder, { recursive: true });
      // Never overwrite an existing file: the stored name embeds the document id, so a
      // repeated upload of the same id would clobber the original bytes; the INSERT below
      // would then fail on the duplicate id and the rollback would delete the original
      // evidence file. Give this upload a unique name instead; the rollback below then only
      // ever removes the file this call created.
      let storedFilename = `${id}-${cleanName(record.documentType).toLowerCase()}${extension}`; absolute = resolve(folder, storedFilename); let suffix = 2;
      while (existsSync(absolute)) { storedFilename = `${id}-${cleanName(record.documentType).toLowerCase()} (${suffix})${extension}`; absolute = resolve(folder, storedFilename); suffix += 1; }
      if (!inside(folder, absolute)) throw new Error("Unsafe document path");
      const temporary = resolve(this.paths.temp, `${randomUUID()}.upload`); writeFileSync(temporary, bytes); renameSync(temporary, absolute);
      const relativePath = relative(this.paths.base, absolute).replaceAll("\\", "/"); const stamp = now();
      this.db.exec("BEGIN IMMEDIATE");
      transactionStarted = true;
      this.db.prepare(`INSERT INTO documents(id,case_id,original_filename,stored_filename,relative_path,mime_type,size,document_type,parse_status,validation_status,record_json,uploaded_at,updated_at,replaced_by)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`).run(id, caseId, originalFilename, storedFilename, relativePath, record.mimeType || "application/octet-stream", bytes.length, record.documentType, record.state, record.validation?.validationStatus || "NOT_EVALUATED", json(record), stamp, stamp);
      if (replacedDocumentId) {
        this.db.prepare("UPDATE documents SET replaced_by=?,deleted_at=?,updated_at=? WHERE id=? AND case_id=?").run(id, stamp, stamp, safeId(replacedDocumentId), caseId);
        this.revokeInvalidSignature(caseId, "file-replaced");
      }
      this.syncLogicalDocuments(caseId, id, record, "AUTOMATIC");
      audit(this.db, action, { caseId, documentId: id, details: replacedDocumentId ? { replacedDocumentId } : {} });
      commitAttempted = true;
      this.db.exec("COMMIT");
      return { ...record, originalFileName: originalFilename, currentFileName: storedFilename, logicalDocuments: this.logicalDocuments(id) };
    } catch (original) {
      let rollback = "NOT_EXECUTED", rollbackError;
      if (transactionStarted && state() === "ACTIVE") {
        try { this.db.exec("ROLLBACK"); rollback = state() === "IDLE" ? "SUCCESS" : "FAILED"; }
        catch (error) { rollback = "FAILED"; rollbackError = error; }
      }
      let cleanup = "NOT_EXECUTED";
      // Never delete on an uncertain COMMIT. Import callers retain all evidence.
      if (!preserveOnError && !commitAttempted && rollback === "SUCCESS" && state() === "IDLE") {
        try { rmSync(absolute, { force: true }); cleanup = "SUCCESS"; }
        catch { cleanup = "FAILED"; }
      }
      const error = Object.assign(new Error("Document save failed; inspect the recovery diagnostic.", { cause: original }),
        { status: original.status || 500, code: "DOCUMENT_SAVE_FAILED" });
      Object.defineProperty(error, "documentFailure", { value: {
        code: "DOCUMENT_SAVE_FAILED", phase: commitAttempted ? "DOCUMENT_COMMIT" : "DOCUMENT_WRITE",
        preserve_on_error: preserveOnError, rollback, connection: state(), cleanup, diagnostic_persisted: false,
        commit_outcome: commitAttempted ? "UNKNOWN" : "NOT_ATTEMPTED"
      } });
      if (rollbackError) Object.defineProperty(error, "rollbackError", { value: rollbackError });
      throw error;
    }
  }
  updateDocument(id, record) {
    const existing = this.getDocument(id); if (!existing) return null;
    if (record.id && record.id !== id) throw signatureError("Document id does not match.", 400);
    const baseline = parse(existing.record_json);
    const stored = { ...record, id, sourceHash: baseline.sourceHash, logicalDocuments: record.logicalDocuments };
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const logicalDocuments = this.syncLogicalDocuments(existing.case_id, id, stored, "MANUAL");
      const complete = { ...stored, logicalDocuments };
      this.db.prepare("UPDATE documents SET document_type=?,parse_status=?,validation_status=?,record_json=?,updated_at=? WHERE id=?")
        .run(complete.documentType, complete.state, complete.validation?.validationStatus || "NOT_EVALUATED", json(complete), now(), id);
      audit(this.db, "UPDATE_DOCUMENT_SECTIONS", { caseId: existing.case_id, documentId: id });
      this.revokeInvalidSignature(existing.case_id, "section-or-document-changed");
      this.db.exec("COMMIT");
      return complete;
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  renameDocument(id, requestedFilename) {
    const row = this.getDocument(id); if (!row) return null; const current = resolve(this.paths.base, safeRelativePath(row.relative_path)); if (!inside(this.paths.documents, current) || !existsSync(current)) throw new Error("Saved document is unavailable");
    const extension = extname(row.stored_filename) || extname(row.original_filename); let base = safeDisplayName(requestedFilename); const requestedExtension = extname(base); if (requestedExtension) base = base.slice(0, -requestedExtension.length); base = base.replace(/[. ]+$/g, "") || "Document";
    const folder = resolve(this.paths.documents, row.case_id); let filename = `${base}${extension}`; let target = resolve(folder, filename); let suffix = 2;
    while (target !== current && existsSync(target)) { filename = `${base} (${suffix})${extension}`; target = resolve(folder, filename); suffix += 1; }
    if (!inside(folder, target)) throw new Error("Unsafe rename target"); if (target !== current) renameSync(current, target);
    const relativePath = relative(this.paths.base, target).replaceAll("\\", "/"); const record = { ...parse(row.record_json), originalFileName: row.original_filename, currentFileName: filename };
    this.db.prepare("UPDATE documents SET stored_filename=?,relative_path=?,record_json=?,updated_at=? WHERE id=?").run(filename, relativePath, json(record), now(), id);
    audit(this.db, "DOCUMENT_RENAMED", { caseId: row.case_id, documentId: id, details: { oldFilename: row.stored_filename, newFilename: filename } }); return { ...record, logicalDocuments: this.logicalDocuments(id) };
  }
  deleteDocument(id) {
    const row = this.getDocument(id); if (!row) return;
    const path = resolve(this.paths.base, safeRelativePath(row.relative_path));
    if (!inside(this.paths.documents, path)) throw new Error("Unsafe saved document path");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM documents WHERE id=?").run(id);
      audit(this.db, "DELETE_DOCUMENT", { caseId: row.case_id, documentId: id, details: { originalFilename: row.original_filename } });
      this.revokeInvalidSignature(row.case_id, "file-deleted");
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    if (existsSync(path)) rmSync(path, { force: true });
  }
  documentPath(id) { const row = this.getDocument(id); if (!row) return null; const path = resolve(this.paths.base, safeRelativePath(row.relative_path)); return inside(this.paths.documents, path) && existsSync(path) ? { path, row } : null; }

  saveNote(caseId, type, text) { const existing = this.db.prepare("SELECT id FROM notes WHERE case_id=? AND note_type=?").get(caseId, type); const stamp = now(); if (existing) this.db.prepare("UPDATE notes SET text=?,updated_at=? WHERE id=?").run(text, stamp, existing.id); else this.db.prepare("INSERT INTO notes(id,case_id,note_type,text,created_at,updated_at) VALUES(?,?,?,?,?,?)").run(randomUUID(), caseId, type, text, stamp, stamp); audit(this.db, "SAVE_NOTE", { caseId }); }
  getNotes(caseId) { return Object.fromEntries(this.db.prepare("SELECT note_type,text FROM notes WHERE case_id=?").all(caseId).map((row) => [row.note_type, row.text])); }
  recordAction(action, caseId, documentId = null, details = {}) { audit(this.db, action, { caseId, documentId, details }); }

  stats() { const cases = this.db.prepare("SELECT COUNT(*) count FROM cases WHERE deleted_at IS NULL").get().count; const documents = this.db.prepare("SELECT COUNT(*) count,COALESCE(SUM(size),0) bytes FROM documents WHERE deleted_at IS NULL").get(); const backupRows = this.db.prepare("SELECT details_json,created_at FROM audit_events WHERE action='EXPORT_BACKUP' ORDER BY created_at DESC LIMIT 1").get(); return { dataLocation: this.paths.base, database: this.paths.database, documentsPath: this.paths.documents, backupsPath: this.paths.backups, caseCount: cases, documentCount: documents.count, documentBytes: documents.bytes, lastBackupAt: backupRows?.created_at || null }; }
  exportBackup() {
    const stamp = now().replace(/[:.]/g, "-"); const staging = resolve(this.paths.temp, `backup-${stamp}`); mkdirSync(staging, { recursive: true }); const snapshot = join(staging, "brokerdesk.db");
    this.db.exec(`VACUUM INTO '${snapshot.replaceAll("'", "''")}'`); const documentTarget = join(staging, "documents"); if (existsSync(this.paths.documents)) copyFileTree(this.paths.documents, documentTarget);
    if (existsSync(this.paths.packages)) copyFileTree(this.paths.packages, join(staging, "packages"));
    const stats = this.stats(); writeFileSync(join(staging, "manifest.json"), json({ backupTimestamp: now(), brokerDeskVersion: "0.1.0-local", databaseFilename: "brokerdesk.db", documentCount: stats.documentCount, caseCount: stats.caseCount }), "utf8");
    const destination = join(this.paths.backups, `brokerdesk-backup-${stamp}.zip`); writeZip(staging, destination); rmSync(staging, { recursive: true, force: true }); audit(this.db, "EXPORT_BACKUP", { details: { filename: basename(destination) } }); return { path: destination, filename: basename(destination) };
  }
  cleanTemp() {
    // Temp may hold unfinished-import originals or files still in use. There is
    // no reliable disposable-cache ownership/lifecycle registry yet.
    throw Object.assign(new Error("Temporary cleanup is paused to preserve unfinished imports. No files were removed."),
      {status:409,code:"TEMP_CLEANUP_PAUSED"});
  }
}

function copyFileTree(source, destination) { mkdirSync(destination, { recursive: true }); for (const entry of readdirSync(source, { withFileTypes: true })) { const from = join(source, entry.name); const to = join(destination, entry.name); if (entry.isDirectory()) copyFileTree(from, to); else copyFileSync(from, to); } }

const crcTable = Array.from({ length: 256 }, (_, index) => { let value = index; for (let bit = 0; bit < 8; bit += 1) value = (value & 1) ? (0xEDB88320 ^ (value >>> 1)) : (value >>> 1); return value >>> 0; });
function crc32(buffer) { let value = 0xFFFFFFFF; for (const byte of buffer) value = crcTable[(value ^ byte) & 0xFF] ^ (value >>> 8); return (value ^ 0xFFFFFFFF) >>> 0; }
function zipFiles(root, current = root) { return readdirSync(current, { withFileTypes: true }).flatMap((entry) => { const absolute = join(current, entry.name); return entry.isDirectory() ? zipFiles(root, absolute) : [{ absolute, name: relative(root, absolute).replaceAll("\\", "/") }]; }); }
function dosDateTime(date = new Date()) { const year = Math.max(1980, date.getFullYear()); return { time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2), date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate() }; }
function writeZip(root, destination) {
  const locals = []; const centrals = []; let offset = 0; const stamp = dosDateTime();
  for (const file of zipFiles(root)) {
    const name = Buffer.from(file.name, "utf8"); const source = readFileSync(file.absolute); const compressed = deflateRawSync(source); const crc = crc32(source);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x800, 6); local.writeUInt16LE(8, 8); local.writeUInt16LE(stamp.time, 10); local.writeUInt16LE(stamp.date, 12); local.writeUInt32LE(crc, 14); local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(source.length, 22); local.writeUInt16LE(name.length, 26); locals.push(local, name, compressed);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x800, 8); central.writeUInt16LE(8, 10); central.writeUInt16LE(stamp.time, 12); central.writeUInt16LE(stamp.date, 14); central.writeUInt32LE(crc, 16); central.writeUInt32LE(compressed.length, 20); central.writeUInt32LE(source.length, 24); central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42); centrals.push(central, name); offset += local.length + name.length + compressed.length;
  }
  const centralSize = centrals.reduce((total, part) => total + part.length, 0); const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(centrals.length / 2, 8); end.writeUInt16LE(centrals.length / 2, 10); end.writeUInt32LE(centralSize, 12); end.writeUInt32LE(offset, 16); writeFileSync(destination, Buffer.concat([...locals, ...centrals, end]));
}
