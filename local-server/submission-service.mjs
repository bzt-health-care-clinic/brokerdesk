import { acquirePackageOperationLock, releasePackageOperationLock } from "./package-operation-locks.mjs";
import { recoveryRegistrationVersion } from "./recovery-registration-version.mjs";
import { normalizePolicyChangeTransactions } from "../lib/policy-change-transactions.mjs";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { authoritativeIntake } from "./intake-bridge.mjs";
import { createBdzip, readBdzip } from "./bdzip.mjs";
import { BrokerReviewService } from "./broker-review-integration.mjs"; // STEP3_V04_IMPORT
import { projectBrokerReviewedCase } from "./reviewed-case-projection-stage3b.mjs"; // STEP3B_CASE_PROJECTION
import {
  REVIEWED_V04, prepareReviewedExport, validateArchiveReviewedSnapshot,
  freezeReviewedExportInTransaction, ensureAuditorReviewedSchema, prepareAuditorReviewedRecord,
  saveAuditorReviewedRecord, loadAuditorReviewedRecord
} from "./reviewed-keyin-stage3.mjs";
import { inside, safeId } from "./paths.mjs";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const now = () => new Date().toISOString();
const bad = (message, status = 400, blockers) => Object.assign(new Error(message), {
  status, ...(blockers ? { blockers } : {}),
});
// Never log raw exception messages, customer data or filesystem paths.
function connectionState(db) {
  try { return !db.isOpen ? "UNAVAILABLE" : db.isTransaction === false ? "IDLE" :
    db.isTransaction === true ? "ACTIVE" : "UNKNOWN"; } catch { return "UNKNOWN"; }
}
function rollbackImport(db) {
  const before = connectionState(db);
  if (before !== "ACTIVE") return { status: "NOT_EXECUTED", connection: before };
  try {
    db.exec("ROLLBACK");
    const connection = connectionState(db);
    return { status: connection === "IDLE" ? "SUCCESS" : "FAILED", connection };
  } catch {
    return { status: "FAILED", code: "ROLLBACK_FAILED", connection: connectionState(db) };
  }
}
function reportImportFailure(original, report, manual = false) {
  // Server log only: deliberately not claimed to be persisted in SQLite.
  try { console.error("IMPORT_FAILURE", JSON.stringify(report)); } catch {}
  const error = Object.assign(new Error(manual ? "Import state requires manual inspection." :
    "Import failed; inspect the recovery diagnostic.", { cause: original }),
    { status: manual ? 409 : original.status || 500, code: report.code });
  Object.defineProperty(error, "importFailure", { value: report, configurable: true });
  return error;
}
function diskState(root, leaf, directory = false) {
  try {
    const parent = lstatSync(root);
    if (parent.isSymbolicLink() || !parent.isDirectory()) return "UNKNOWN";
    const stat = lstatSync(resolve(root, leaf));
    return stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile()) ? "UNKNOWN" : "PRESENT";
  } catch (error) { return error.code === "ENOENT" ? "ABSENT" : "UNKNOWN"; }
}
// Shared by duplicate handling and diagnostics. No writes; legacy rows without
// recovery retain their separate compatibility path in importArchive.
function completeImportMatches(recovery, formal, inboxId, caseRow, incoming = null) {
  try {
    if (!recovery || recovery.import_status !== "complete" || !formal ||
        recovery.package_id !== formal.package_id || recovery.manifest_sha256 !== formal.manifest_sha256 ||
        recovery.reserved_case_id !== formal.imported_case_id || inboxId !== formal.package_id ||
        !caseRow || caseRow.id !== formal.imported_case_id || caseRow.deleted_at) return false;
    const origin = JSON.parse(caseRow.case_json).submission_origin;
    const stored = JSON.parse(formal.manifest_json);
    const matchesManifest = manifest => manifest.package_id === formal.package_id &&
      manifest.source_case_id === formal.source_case_id && manifest.revision === formal.revision &&
      manifest.system === formal.system && manifest.broker?.id === formal.broker_id &&
      manifest.broker?.name === formal.broker_name && manifest.submitted_at === formal.submitted_at;
    return Boolean(origin && origin.package_id === formal.package_id &&
      ["source_case_id","revision","broker_id","broker_name","submitted_at"].every(key => origin[key] === formal[key]) &&
      matchesManifest(stored) && (!incoming || matchesManifest(incoming)));
  } catch { return false; }
}
const safePart = value => String(value ?? "").trim().replace(/[^a-zA-Z0-9_-]+/g, "").slice(0, 55);
const isChange = item => ["auto_policy_change", "home_policy_change"].includes(item?.case_type);
const freshId = prefix => prefix + randomUUID().replaceAll("-", "");
// Must stay byte-for-byte equivalent to lib/active-evidence.ts sectionRevision.
// Remapped import section IDs change the identity hash: only rewrite matching,
// previously active source revisions, never revive stale extraction references.
const sourceSectionRevision = section => JSON.stringify([
  section.physicalFileId, section.id, section.documentType, section.startPage ?? 1,
  section.endPage ?? section.startPage ?? 1, section.subjectType ?? "",
  section.subjectId ?? "", section.subjectName ?? ""
]);
const normalizeTypes = item => normalizePolicyChangeTransactions(
  String(item.policy_change?.requested_action ?? ""), item.policy_change?.transaction_types ?? []
);
const json = value => Buffer.from(JSON.stringify(value, null, 2), "utf8");
const maxPreview = source => source.length > 120 ? source.slice(0, 117) + "..." : source;
/** Filename is advisory, never the authority for queue routing. */
function filenameRoutingWarning(manifest,item,filename) {
  const matched=basename(String(filename||"")).toLowerCase().match(/-([a-z0-9_]+)\.bdzip$/);
  if(!matched)return null;
  const indicated=matched[1];
  const permitted=new Set(["auto","home","cancellation","add_vehicle","delete_vehicle",
    "vehicle_substitution","add_driver","delete_driver","driver_reassignment","name_change",
    "address_change","vehicle_use_change","annual_km_change","commute_change",
    "coverage_change","deductible_change","lessor_change","lienholder_change",
    "payment_change","endorsement_change","opcf16_add","opcf16_remove","opcf16_reinstate",
    "opcf17_add","opcf17_remove","opcf17_reinstate","other_policy_change"]);
  if(!permitted.has(indicated))return null;
  const expected=manifest.system==="new-business"?
    item.case_type==="new_auto"?"auto":"home":
    String(manifest.primary_transaction_type||"").toLowerCase();
  if(!expected||indicated===expected)return null;
  return {code:"INTAKE_FILENAME_ROUTE_MISMATCH",
    message:"Attachment filename suggests "+indicated+" but verified Manifest/Case type is "+
      expected+"; routed by Manifest. Confirm Broker's intended transaction.",
    field:"filename"};
}

/**
 * This is a loopback pilot. Broker identities are self-reported and must be
 * allow-listed at import; that is not a cryptographic identity signature.
 * Never expose this class through a raw unauthenticated LAN HTTP listener.
 */
export class SubmissionPilotService {
  constructor(db, paths, repositories, options = {}) {
    this.db = db; this.paths = paths; this.repo = repositories;
    this.allowlist = new Set((options.allowedBrokerIds ?? process.env.BROKERDESK_PILOT_BROKER_IDS ??
      "PILOT-BROKER-1,PILOT-BROKER-2").split(",").map(value => value.trim()).filter(Boolean));
    this.pilotAuditor = options.pilotAuditor ?? "AUDITOR-1";
    this.reviewedV04 = options.reviewedV04 === true ||
      (options.reviewedV04 ?? process.env.BROKERDESK_REVIEWED_KEYIN_V04) === "1";
    this.brokerReview = new BrokerReviewService(db, repositories);
    ensureAuditorReviewedSchema(db);
  }
  preflight(caseId) {
    const item = this.repo.getCase(safeId(caseId));
    if (!item) throw bad("Case not found.", 404);
    if (!this.reviewedV04)
      return authoritativeIntake(item, this.repo.listDocuments(item.case_id));
    const reviewStatus = this.brokerReview.read(item.case_id);
    const projection = reviewStatus.review && reviewStatus.ready &&
      reviewStatus.sourceIssues.length===0 && reviewStatus.fieldIssues.length===0
      ? projectBrokerReviewedCase(item,reviewStatus.review) : null;
    const intake = authoritativeIntake(projection?.item??item,
      this.repo.listDocuments(item.case_id));
    if (projection?.issues.length)
      return {...intake,passed:false,blockers:[...(intake.blockers??[]),
        ...projection.issues.map(message=>({code:"BROKER_CASE_PROJECTION",message}))]};
    if (!intake.passed) return intake;
    if (reviewStatus.review && reviewStatus.ready &&
        reviewStatus.sourceIssues.length===0 && reviewStatus.fieldIssues.length===0)
      return intake;
    const reasons = [...reviewStatus.sourceIssues,
      ...reviewStatus.fieldIssues.map(x=>x.message),
      ...(reviewStatus.review?.sections??[])
        .filter(section=>section.status!=="CONFIRMED")
        .map(section=>section.id+": Broker has not confirmed this page."),
      ...(reviewStatus.review?[]:["Broker Review has not been created."])];
    if(!reasons.length)
      reasons.push("Broker Review confirmation is stale or incomplete; reopen the Review pages.");
    return {...intake,passed:false,blockers:[...intake.blockers,
      ...reasons.slice(0,30).map(message=>({code:"BROKER_KEYIN_REVIEW",message}))]};
  
  }
  exportCase(caseId, broker = {}) {
    let item = this.repo.getCase(safeId(caseId));
    if (!item) throw bad("Case not found.", 404);
    const brokerId = String(broker.id ?? "").trim(), brokerName = String(broker.name ?? "").trim();
    if (!/^[A-Za-z0-9_-]{3,60}$/.test(brokerId) || !brokerName || brokerName.length > 120)
      throw bad("Broker ID and name are required for the submission.");
    const clientCode = safePart(item.policy?.client_code);
    const company = safePart(item.policy?.company);
    if (!clientCode || !company) throw bad("Client code and insurance company are required before packaging.");
    if (!/^(new_auto|new_home|new_condo|new_tenant|auto_policy_change|home_policy_change)$/.test(item.case_type))
      throw bad("Case type is not supported by the pilot.");
    const originals = this.repo.listDocuments(item.case_id);
    const files = [], sourceRecords = [];
    for (const record of originals) {
      const stored = this.repo.documentPath(record.id);
      if (!stored || stored.row.case_id !== item.case_id) throw bad("An uploaded source file is missing or belongs to a different Case.", 409);
      const bytes = readFileSync(stored.path), checksum = hash(bytes);
      if (!record.sourceHash && record.staleExtraction)
        throw bad("Re-extract the current original before packaging: " + safeId(record.id), 409);
      if (!record.sourceHash || record.sourceHash !== checksum || record.staleExtraction)
        throw bad("Source file integrity changed: " + safeId(record.id), 409);
      const entryName = safePart(record.id) + "_" + safePart(basename(record.originalFileName || record.fileName).replace(/\./g, "_"));
      // Retain the original filename's extension separately, but never permit
      // Windows separators or path traversal inside a ZIP entry.
      const ext = String(basename(record.originalFileName || record.fileName).match(/\.[A-Za-z0-9]{1,7}$/)?.[0] ?? ".bin");
      const path = `documents/${entryName.slice(0, 150)}${ext}`;
      files.push({ path, bytes, document_id: record.id });
      sourceRecords.push({ ...record, package_file_path: path });
    }
    if (this.reviewedV04) {
      const currentReview = this.brokerReview.read(item.case_id);
      if (currentReview.review && currentReview.ready &&
          currentReview.sourceIssues.length===0 && currentReview.fieldIssues.length===0) {
        const projection = projectBrokerReviewedCase(item,currentReview.review);
        if (projection.issues.length) throw bad("Broker-reviewed corrections cannot safely be mapped to the Case.",422,
          projection.issues.map(message=>({code:"BROKER_CASE_PROJECTION",message})));
        item = projection.item;
      }
    }
    // Same-day acknowledgement is a local decision, not evidence for the receiver.
    item = { ...item };
    delete item.same_day_signature_override;
    const preflight = authoritativeIntake(item, originals);
    if (!preflight.passed) throw bad("Intake has unresolved hard blockers; package was not generated.", 422, preflight.blockers);
    const submittedAt = now();
    let reviewedExport = null;
    if (this.reviewedV04) {
      const reviewStatus = this.brokerReview.read(item.case_id);
      if (!reviewStatus.review || !reviewStatus.ready ||
          reviewStatus.sourceIssues.length || reviewStatus.fieldIssues.length)
        throw bad("Broker must confirm every Key-in Review section before export.",422,
          [...reviewStatus.sourceIssues,...reviewStatus.fieldIssues.map(x=>x.message),
            ...(reviewStatus.review ? [] : ["Broker Review is missing."])].map(message=>({
              code:"REVIEWED_KEYIN",message
            })));
      reviewedExport = prepareReviewedExport(reviewStatus.review,
        item, sourceRecords, brokerId, submittedAt);
    }
    const system = isChange(item) ? "policy-change" : "new-business";
    const transactions = system === "policy-change" ? normalizeTypes(item) : [];
    const businessType = system === "policy-change" ? transactions[0].toLowerCase() :
      item.case_type === "new_auto" ? "auto" : "home";
    const date = now().slice(0, 10).replaceAll("-", "");
    const filename = `${clientCode}-${date}-${company}-${businessType}.bdzip`;
    const revision = this.db.prepare("SELECT COALESCE(MAX(revision),0)+1 AS next FROM outbound_submissions WHERE case_id=?").get(item.case_id).next;
    const packageId = randomUUID(), payloads = [
      { path: "case.json", bytes: json(item) },
      { path: "document-records.json", bytes: json(sourceRecords) },
      ...files,
      ...(reviewedExport ? [reviewedExport.entry] : []),
    ];
    const manifest = {
      package_version: reviewedExport ? REVIEWED_V04 : "0.3-pilot",
      package_id: packageId, source_case_id: item.case_id, revision,
      client_code: clientCode, company: item.policy.company, filename,
      broker: { id: brokerId, name: brokerName },
      submitted_at: submittedAt, app_version: "0.1.0", rule_engine_version: preflight.rule_engine_version,
      intake_profile_version: preflight.profile_version, system,
      primary_transaction_type: transactions[0] ?? null,
      transaction_types: transactions,
      files: payloads.map(file => ({ path: file.path, sha256: hash(file.bytes), bytes: file.bytes.length,
        ...(file.document_id ? { document_id: file.document_id } : {}) })),
      ...(reviewedExport ? { reviewed_keyin: reviewedExport.manifestReview } : {}),
      preflight: { passed: true, blockers: [], warnings: preflight.warnings, keyin_dates: preflight.keyin_dates },
      signed: { verified: Boolean(item.signed), verified_at: item.signed_verified_at ?? null,
        document_id: item.signed_document_id ?? null, logical_document_id: item.signed_logical_document_id ?? null },
      transaction_authorization: item.transaction_authorization ?? null,
      named_insured_comparison: item.named_insured_comparison ?? null,
      intake_support_evidence: item.intake_support_evidence ?? [],
      intake_opcf43_vehicle_target: item.intake_opcf43_vehicle_target ?? null,
      intake_discount_review: item.intake_discount_review ?? null,
      intake_warning_facts: item.intake_warning_facts ?? null,
    };
    const archive = createBdzip([...payloads, { path: "manifest.json", bytes: json(manifest) }]);
    // Review freeze, outbound record and audit are one atomic SQLite write.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (reviewedExport?.requiresFinalize)
        freezeReviewedExportInTransaction(this.db,reviewedExport,item.case_id,brokerId);
      this.db.prepare("INSERT INTO outbound_submissions(package_id,case_id,revision,sha256,filename,created_at) VALUES(?,?,?,?,?,?)")
      .run(packageId, item.case_id, revision, hash(archive), filename, now());
      this.auditAs("BROKER_PACKAGE_EXPORTED", item.case_id, `BROKER:${brokerId}`,
      { packageId, revision, system, blockers: 0 });
      this.db.exec("COMMIT");
    } catch(error) { this.db.exec("ROLLBACK"); throw error; }
    return { filename, archive, manifest };
  }
  auditAs(action, caseId, actor, details = {}) {
    this.db.prepare("INSERT INTO audit_events(case_id,document_id,actor,action,details_json,created_at) VALUES(?,?,?,?,?,?)")
      .run(caseId, null, actor, action, JSON.stringify(details), now());
  }
  validateArchive(bytes) {
    const parts = readBdzip(bytes);
    if (!parts.has("manifest.json") || !parts.has("case.json") || !parts.has("document-records.json"))
      throw bad("Submission is missing manifest.json, case.json or document-records.json.");
    let manifest, item, records;
    try {
      manifest = JSON.parse(parts.get("manifest.json").toString("utf8"));
      item = JSON.parse(parts.get("case.json").toString("utf8"));
      records = JSON.parse(parts.get("document-records.json").toString("utf8"));
    } catch { throw bad("Malformed package JSON."); }
    if (!manifest || !item || !Array.isArray(records) ||
      !["0.3-pilot",REVIEWED_V04].includes(manifest.package_version) || !/^[A-Za-z0-9-]{15,60}$/.test(manifest.package_id ?? "") ||
      typeof manifest.source_case_id !== "string" || item.case_id !== manifest.source_case_id ||
      !["new-business", "policy-change"].includes(manifest.system) ||
      manifest.system !== (isChange(item) ? "policy-change" : "new-business") ||
      manifest.client_code !== safePart(item.policy?.client_code) || manifest.company !== item.policy?.company ||
      !Array.isArray(manifest.files) || manifest.files.length + 1 !== parts.size)
      throw bad("Manifest / Case fields or package contents do not agree.");
    if (typeof manifest.broker?.id !== "string" || !this.allowlist.has(manifest.broker.id))
      throw bad("Broker ID is not on the pilot allowlist; contact the Auditor.", 403);
    if (typeof manifest.broker.name !== "string" || !manifest.broker.name.trim())
      throw bad("Broker name is required.");
    if (manifest.system === "policy-change" && (
        JSON.stringify(manifest.transaction_types) !== JSON.stringify(normalizeTypes(item)) ||
        manifest.primary_transaction_type !== normalizeTypes(item)[0]))
      throw bad("Policy-change type does not match the Case.");
    if (manifest.signed?.verified !== Boolean(item.signed) ||
      (manifest.signed?.document_id ?? null) !== (item.signed_document_id ?? null))
      throw bad("Manifest signed state does not match the Case.");
    if (JSON.stringify(manifest.transaction_authorization ?? null) !== JSON.stringify(item.transaction_authorization ?? null))
      throw bad("Manifest authorization does not match the Case.");
    if(JSON.stringify(manifest.named_insured_comparison??null)!==JSON.stringify(item.named_insured_comparison??null))throw bad("Manifest insured names do not match the Case.");
    for (const field of ["intake_support_evidence","intake_opcf43_vehicle_target","intake_discount_review","intake_warning_facts"]) {
      const fallback = field==="intake_support_evidence" ? [] : null;
      if (JSON.stringify(manifest[field]??fallback)!==JSON.stringify(item[field]??fallback))
        throw bad("Manifest supporting evidence / discount / warning facts do not match the Case.");
    }
    const listed = new Set(); const byDoc = new Map();
    for (const file of manifest.files) {
      const path = String(file?.path ?? "");
      if (!parts.has(path) || path === "manifest.json" || listed.has(path) ||
        !Number.isSafeInteger(file.bytes) || file.bytes < 0 || file.bytes !== parts.get(path).length)
        throw bad("Package file list is incomplete or has a wrong byte count: " + maxPreview(path));
      if (typeof file.sha256 !== "string" || hash(parts.get(path)) !== file.sha256)
        throw bad("SHA-256 mismatch for " + maxPreview(path));
      listed.add(path);
      if (path.startsWith("documents/")) {
        if (!file.document_id || byDoc.has(file.document_id)) throw bad("Document ID missing or repeated in manifest.");
        byDoc.set(file.document_id, path);
      }
    }
    if (listed.size !== parts.size - 1 || !listed.has("case.json") || !listed.has("document-records.json") ||
      byDoc.size !== records.length) throw bad("Package includes undeclared or missing files.");
    for (const record of records) {
      if (!record?.id || record.package_file_path !== byDoc.get(record.id) ||
        record.sourceHash !== hash(parts.get(record.package_file_path)))
        throw bad("Source document metadata or hash is inconsistent: " + safePart(record?.id));
      if (record.staleExtraction) throw bad("Stale extraction cannot be imported as current evidence.");
      record.currentSourceHash = record.sourceHash;
    }
    const reviewedSnapshot = validateArchiveReviewedSnapshot(parts,manifest,item,records);
    const profile = authoritativeIntake(item, records);
    if (!profile.passed) throw bad("Auditor-side intake found new or unresolved blockers; package rejected.", 422, profile.blockers);
    return { manifest, item, records, parts, profile, reviewedSnapshot, manifestHash: hash(parts.get("manifest.json")) };
  }
  /**
   * Import is synchronous on the loopback service: all source data and SHA-256
   * checks complete BEFORE any Case is written. Failed imports retain their
   * reservation and resources; automatic destructive cleanup is disabled.
   */
  importArchive(archive, originalFilename = "submission.bdzip") {
    return this.#runLockedImport(archive, originalFilename, "IMPORT");
  }
  retryInterruptedImport(archive, originalFilename = "submission.bdzip") {
    return this.#runLockedImport(archive, originalFilename, "RETRY");
  }
  // Private: all business writes below are reachable only after confirmed acquisition.
  #runLockedImport(archive, originalFilename, operation) {
    const { manifest, item, records, parts, profile, reviewedSnapshot, manifestHash } = this.validateArchive(archive);
    const lock = acquirePackageOperationLock(this.db, manifest.package_id, operation);
    let result, businessError;
    try { result = (() => {
    const filenameWarning=filenameRoutingWarning(manifest,item,originalFilename);
    if(filenameWarning)profile.warnings=[...profile.warnings,filenameWarning];
    // Serialize duplicate checks and the durable reservation before any Case write.
    let caseId;
    if (operation === "RETRY") {
      // Fresh snapshot under the RETRY lock, never trust a prior preview.
      const recovery = this.recoverySnapshot(manifest.package_id)[0];
      if (!recovery || recovery.status !== "PENDING_EMPTY" || recovery.import_status !== "pending" ||
          recovery.manifest_sha256 !== manifestHash || recovery.formal_present || recovery.inbox_present ||
          recovery.case_present || recovery.document_count !== 0 || recovery.other_imports ||
          recovery.document_directory !== "ABSENT" || recovery.archive !== "ABSENT")
        throw bad("Retry requires a matching empty pending import; manual inspection required.", 409);
      // Directory access failures must not be interpreted as absence.
      try { readdirSync(this.paths.documents); readdirSync(resolve(this.paths.base, "packages")); }
      catch (cause) { throw Object.assign(new Error("Retry disk state is unknown.", { cause }), { status: 409 }); }
      caseId = safeId(recovery.reserved_case_id);
    } else {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db.prepare("SELECT * FROM imported_packages WHERE package_id=?").get(manifest.package_id);
      const recovery = this.db.prepare("SELECT * FROM import_recovery WHERE package_id=?").get(manifest.package_id);
      if ((existing && existing.manifest_sha256 !== manifestHash) ||
          (recovery && recovery.manifest_sha256 !== manifestHash))
        throw bad("Package ID was reused with different contents.", 409);
      if (recovery?.import_status === "pending")
        throw Object.assign(bad("This package has an interrupted import. Open the matching row in Interrupted imports. If Retry import is available, choose the original BDZIP there; otherwise follow the manual-inspection guidance.", 409), {code:"IMPORT_PENDING_REVIEW_REQUIRED"});
      if (recovery && !completeImportMatches(recovery, existing,
          this.db.prepare("SELECT package_id FROM inbox_tasks WHERE package_id=?").get(manifest.package_id)?.package_id,
          this.db.prepare("SELECT id,case_json,deleted_at FROM cases WHERE id=?").get(recovery.reserved_case_id), manifest))
        throw bad("Package recovery completion is inconsistent with the successful import record.", 409);
      if (existing) {
        this.db.exec("COMMIT");
        return { imported: false, duplicate: true, package_id: manifest.package_id,
          case_id: existing.imported_case_id, system: existing.system };
      }
      do { caseId = freshId("AUD"); } while (
        this.db.prepare("SELECT 1 FROM cases WHERE id=?").get(caseId) ||
        this.db.prepare("SELECT 1 FROM import_recovery WHERE reserved_case_id=?").get(caseId));
      const stamp = now();
      this.db.prepare("INSERT INTO import_recovery(package_id,manifest_sha256,reserved_case_id,import_status,created_at,updated_at) VALUES(?,?,?,'pending',?,?)")
        .run(manifest.package_id, manifestHash, caseId, stamp, stamp);
      this.db.exec("COMMIT");
    } catch (error) {
      const rollback = rollbackImport(this.db);
      const manual = rollback.status === "FAILED" || rollback.connection !== "IDLE";
      const failure = reportImportFailure(error, { code: "RESERVATION_FAILED", rollback, persisted: false }, manual);
      // Preserve the diagnostic and refusal. Only a confirmed pending-package
      // rollback gets the actionable UI explanation; uncertain state stays manual.
      if (!manual && rollback.status === "SUCCESS" && error.code === "IMPORT_PENDING_REVIEW_REQUIRED")
        failure.message = error.message;
      throw failure;
    }
    }
    const context = { packageId: manifest.package_id, caseId, manifestHash,
      staging: null, target: null, archiveStored: false, commitAttempted: false };
    try {
      const mapping = new Map([[item.case_id, caseId]]);
      for (const record of records) {
        mapping.set(record.id, freshId("DOC"));
        for (const section of record.logicalDocuments ?? []) mapping.set(section.id, freshId("SEC"));
      }
      const reviewedRecord = reviewedSnapshot ? prepareAuditorReviewedRecord(reviewedSnapshot,mapping,caseId) : null;
      const mapReferences = value => {
        if (typeof value === "string") return mapping.get(value) ?? value;
        if (Array.isArray(value)) return value.map(mapReferences);
        if (value && typeof value === "object")
          return Object.fromEntries(Object.entries(value).map(([k,v]) => [k, mapReferences(v)]));
        return value;
      };
      const importedCase = mapReferences(item);
      importedCase.case_id = caseId;
      importedCase.status = "in_review";
      importedCase.submission_origin = {
        package_id: manifest.package_id, source_case_id: item.case_id, revision: manifest.revision,
        broker_id: manifest.broker.id, broker_name: manifest.broker.name, submitted_at: manifest.submitted_at,
      };
      const mappedRevisions = new Map();
      const storedRecords = records.map(record => {
        const mapped = mapReferences(record);
        delete mapped.package_file_path;
        const originalSections = new Map((record.logicalDocuments ?? []).map(section=>[section.id,section]));
        const newSections = new Map((mapped.logicalDocuments ?? []).map(section=>[section.id,section]));
        const remapParsedSource = (source, before) => {
          if (!before?.logicalDocumentId || !source?.logicalDocumentId) return source;
          const original=originalSections.get(before.logicalDocumentId);
          const translated=newSections.get(source.logicalDocumentId);
          if (!original || !translated) return source;
          const previous=sourceSectionRevision(original);
          if (before.sourceRevision && before.sourceRevision !== previous)
            return source; // Stale prior extraction stays stale, not revalidated.
          if (!before.sourceRevision) return source; // Legacy fallback still observes section timestamps.
          const current=sourceSectionRevision(translated);
          mappedRevisions.set(source.logicalDocumentId,current);
          return {...source,sourceRevision:current};
        };
        mapped.parsedSources=(mapped.parsedSources??[]).map((source,index)=>
          remapParsedSource(source,(record.parsedSources??[])[index]));
        if(mapped.parsed) mapped.parsed=remapParsedSource(mapped.parsed,record.parsed);
        return { mapped, originalPath: record.package_file_path };
      });
      for (const field of importedCase.field_sources ?? []) {
        for (const value of field.values ?? []) {
          if (value.logicalDocumentId && value.sourceRevision &&
              mappedRevisions.has(value.logicalDocumentId))
            value.sourceRevision=mappedRevisions.get(value.logicalDocumentId);
        }
      }
      const packagesDir = resolve(this.paths.base, "packages");
      mkdirSync(packagesDir, { recursive: true });
      const target = resolve(packagesDir, safeId(manifest.package_id) + ".bdzip");
      if (!inside(packagesDir, target)) throw bad("Unsafe package location.");
      const staging = join(this.paths.temp, freshId("TMP") + ".bdzip");
      if (existsSync(target)) throw bad("Package ID already has a stored archive but no completed import. Manual review required.", 409);
      context.staging = staging; context.target = target;
      writeFileSync(staging, archive);
      this.repo.withIncompleteImportAccess(()=>{
      this.repo.upsertCase({ case: importedCase }, "IMPORT_CASE", { trustedSignature: true });
      for (const {mapped, originalPath} of storedRecords) {
        this.repo.saveDocument(caseId, mapped, parts.get(originalPath),
          mapped.originalFileName || mapped.fileName || mapped.id + ".pdf", "UPLOAD_DOCUMENT", null, { preserveOnError: true });
      }
      const loaded = this.repo.getCase(caseId);
      if (loaded.signed && !this.repo.signedEvidenceStillValid(loaded)) throw bad("Imported signed application evidence could not be verified.");
      if (loaded.transaction_authorization && !this.repo.transactionAuthorizationStillValid(loaded))
        throw bad("Imported transaction authorization evidence could not be verified.");
      if(loaded.named_insured_comparison&&!this.repo.namedInsuredComparisonStillValid(loaded))throw bad("Imported insured-name comparison evidence could not be verified.");
      if (loaded.intake_opcf43_vehicle_target && !this.repo.intakeOpcf43TargetStillValid(loaded))
        throw bad("Imported OPCF 43 vehicle assignment could not be verified.");
      if ((loaded.intake_support_evidence??[]).some(proof=>!this.repo.intakeProofStillValid(loaded,proof)))
        throw bad("Imported supporting evidence reference failed SHA-256 / page validation.");
      });
      renameSync(staging, target);
      context.archiveStored = true;
      this.db.exec("BEGIN IMMEDIATE");
      this.db.prepare(`INSERT INTO imported_packages(package_id,manifest_sha256,source_case_id,imported_case_id,revision,system,broker_id,broker_name,submitted_at,imported_at,manifest_json,original_filename)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(manifest.package_id,manifestHash,item.case_id,caseId,manifest.revision,
        manifest.system,manifest.broker.id,manifest.broker.name,manifest.submitted_at,now(),
        JSON.stringify(manifest),basename(originalFilename).slice(0,180));
      if (reviewedRecord) saveAuditorReviewedRecord(this.db,manifest.package_id,caseId,reviewedRecord);
      this.db.prepare("INSERT INTO inbox_tasks(package_id,status,effective_date,warnings_json,updated_at) VALUES(?,?,?,?,?)")
        .run(manifest.package_id,"pending",String(item.policy_change?.change_effective_date ||
          item.policy_change?.requested_effective_date || item.policy?.effective_date || ""),
          JSON.stringify(profile.warnings),now());
      const completion = this.db.prepare(`UPDATE import_recovery SET import_status='complete',updated_at=?
        WHERE package_id=? AND reserved_case_id=? AND manifest_sha256=? AND import_status='pending'`)
        .run(now(),manifest.package_id,caseId,manifestHash);
      if (completion.changes !== 1)
        throw bad("Pending import reservation changed; completion rejected.", 409);
      this.auditAs("PACKAGE_IMPORTED",caseId,`AUDITOR:${this.pilotAuditor}`,
        { package_id: manifest.package_id, broker_id: manifest.broker.id,
          submitted_at: manifest.submitted_at, profile: profile.profile_version, blockers: 0, warnings: profile.warnings });
      context.commitAttempted = true;
      this.db.exec("COMMIT");
      return { imported:true, duplicate:false, package_id:manifest.package_id,
        case_id:caseId, system:manifest.system, preflight:profile };
    } catch(error) {
      throw this.handleImportFailure(error, context);
    }
    })(); } catch (error) { businessError = error; }
    let releaseError;
    const rollbackFailed = businessError?.importFailure?.rollback?.status === "FAILED" ||
      businessError?.importFailure?.document_save?.rollback === "FAILED";
    if (connectionState(this.db) === "IDLE" && !rollbackFailed) {
      try { releasePackageOperationLock(this.db, lock.package_id, lock.owner_token, businessError); }
      catch (error) { releaseError = error; }
    } else {
      releaseError = Object.assign(new Error("Package lock retained; database state requires manual inspection."),
        { code: "PACKAGE_LOCK_RETAINED", status: 409 });
    }
    if (businessError) {
      Object.defineProperty(businessError, "lockRelease", { value: {
        status: releaseError ? "UNCONFIRMED" : "RELEASED", code: releaseError?.code
      } });
      if (releaseError) Object.defineProperty(businessError, "lockReleaseError", { value: releaseError });
      throw businessError;
    }
    if (releaseError) throw releaseError;
    return result;
  }
  discardEmptyInterruptedImport(packageId, manifestHash, confirmation) {
    packageId = safeId(packageId);
    if (!/^[a-f0-9]{64}$/.test(manifestHash) || confirmation?.confirmed !== true ||
        confirmation?.acknowledge_untracked_files !== true || confirmation?.actor !== this.pilotAuditor)
      throw bad("Explicit empty-import discard confirmation is required.", 409);
    this.assertAuditor(confirmation.actor);
    // Optional for existing internal callers; the formal Inbox requires it.
    const expectedVersion = confirmation.expected_registration_version;
    const staleConfirmation = () => Object.assign(new Error("The recovery registration changed. Reopen discard confirmation."),
      {status:409,code:"DISCARD_CONFIRMATION_STALE"});
    if (expectedVersion !== undefined && (typeof expectedVersion !== "string" || !/^[a-f0-9]{64}$/.test(expectedVersion)))
      throw staleConfirmation();
    const lock = acquirePackageOperationLock(this.db, packageId, "DISCARD");
    let result, businessError, rollback, begun = false, commitAttempted = false;
    try {
      const snapshot = this.recoverySnapshot(packageId)[0];
      if (expectedVersion !== undefined && recoveryRegistrationVersion(snapshot) !== expectedVersion) throw staleConfirmation();
      if (!snapshot || snapshot.status !== "PENDING_EMPTY" || snapshot.import_status !== "pending" ||
          snapshot.manifest_sha256 !== manifestHash || snapshot.formal_present || snapshot.inbox_present ||
          snapshot.case_present || snapshot.document_count || snapshot.other_imports)
        throw bad("Discard requires a matching empty pending import.", 409);
      this.db.exec("BEGIN IMMEDIATE"); begun = true;
      const current = this.db.prepare("SELECT * FROM import_recovery WHERE package_id=?").get(packageId);
      if (expectedVersion !== undefined && recoveryRegistrationVersion(current) !== expectedVersion) throw staleConfirmation();
      // Recheck disk under the write transaction. No file is ever deleted.
      const directory = diskState(this.paths.documents, safeId(snapshot.reserved_case_id), true);
      const archive = diskState(resolve(this.paths.base, "packages"), packageId + ".bdzip");
      readdirSync(this.paths.documents); readdirSync(resolve(this.paths.base, "packages"));
      if (directory !== "ABSENT" || archive !== "ABSENT") throw bad("Discard disk state is not empty.", 409);
      // The conditional DELETE is the atomic database recheck, including ownership.
      const deleted = this.db.prepare(`DELETE FROM import_recovery
        WHERE package_id=? AND manifest_sha256=? AND reserved_case_id=? AND import_status='pending'
        AND created_at=? AND updated_at=?
        AND NOT EXISTS(SELECT 1 FROM imported_packages WHERE package_id=? OR imported_case_id=?)
        AND NOT EXISTS(SELECT 1 FROM inbox_tasks WHERE package_id=?)
        AND NOT EXISTS(SELECT 1 FROM cases WHERE id=?)
        AND NOT EXISTS(SELECT 1 FROM documents WHERE case_id=?)`).run(
          packageId, manifestHash, snapshot.reserved_case_id, snapshot.created_at, snapshot.updated_at,
          packageId, snapshot.reserved_case_id, packageId, snapshot.reserved_case_id, snapshot.reserved_case_id);
      if (deleted.changes !== 1) throw bad("Discard state changed; registration preserved.", 409);
      // audit_events.case_id has no FK: this audit survives removal of the reservation.
      this.auditAs("PACKAGE_EMPTY_IMPORT_DISCARDED", null, `AUDITOR:${confirmation.actor}`, {
        package_id: packageId, manifest_sha256: manifestHash, reserved_case_id: snapshot.reserved_case_id,
        operation: "DISCARD", confirmation: { confirmed: true, acknowledge_untracked_files: true }
      });
      commitAttempted = true; this.db.exec("COMMIT");
      if (connectionState(this.db) !== "IDLE") throw new Error("DISCARD_COMMIT_UNCONFIRMED");
      result = { discarded: true, package_id: packageId, untracked_files: "PRESERVED" };
    } catch (cause) {
      rollback = begun ? rollbackImport(this.db) : { status: "NOT_EXECUTED", connection: connectionState(this.db) };
      const stale = cause.code === "DISCARD_CONFIRMATION_STALE";
      businessError = Object.assign(new Error(stale ? "The recovery registration changed. Reopen discard confirmation." :
        "Discard was not confirmed; manual inspection may be required.", { cause }), {
        status: 409, code: stale ? "DISCARD_CONFIRMATION_STALE" : "DISCARD_UNCONFIRMED",
        diagnostic: { commit_outcome: commitAttempted ? "UNKNOWN" : "NOT_ATTEMPTED", rollback }
      });
    }
    let releaseError;
    if (connectionState(this.db) === "IDLE" && rollback?.status !== "FAILED") {
      try { releasePackageOperationLock(this.db, packageId, lock.owner_token); } catch (error) { releaseError = error; }
    } else releaseError = Object.assign(new Error("Discard lock retained; manual inspection required."), { code: "PACKAGE_LOCK_RETAINED", status: 409 });
    if (businessError) {
      if (releaseError) Object.defineProperty(businessError, "lockReleaseError", { value: releaseError });
      throw businessError;
    }
    if (releaseError) throw releaseError;
    return result;
  }
  // One SELECT gives one read snapshot; no migrations, data writes or file writes.
  recoverySnapshot(packageId = null) {
    if (connectionState(this.db) !== "IDLE") throw new Error("DATABASE_UNAVAILABLE");
    return this.db.prepare(`SELECT r.*,
      p.package_id AS formal_id,p.manifest_sha256 AS formal_hash,p.imported_case_id AS formal_case,
      p.source_case_id,p.revision,p.system,p.broker_id,p.broker_name,p.submitted_at,p.manifest_json,
      t.package_id AS inbox_id,c.id AS case_id,c.case_json,c.deleted_at,
      (SELECT count(*) FROM documents d WHERE d.case_id=r.reserved_case_id) AS document_count,
      (SELECT count(*) FROM imported_packages x WHERE x.imported_case_id=r.reserved_case_id
        AND x.package_id<>r.package_id) AS other_imports
      FROM import_recovery r
      LEFT JOIN imported_packages p ON p.package_id=r.package_id
      LEFT JOIN inbox_tasks t ON t.package_id=r.package_id
      LEFT JOIN cases c ON c.id=r.reserved_case_id
      WHERE (? IS NULL OR r.package_id=?) ORDER BY r.package_id`).all(packageId,packageId).map(row => {
      let ownerMatches = !row.case_id;
      try { if (row.case_id) ownerMatches = JSON.parse(row.case_json).submission_origin?.package_id === row.package_id; }
      catch { ownerMatches = false; }
      let directory = "UNKNOWN", archive = "UNKNOWN";
      try {
        directory = diskState(this.paths.documents,safeId(row.reserved_case_id),true);
        archive = diskState(resolve(this.paths.base,"packages"),safeId(row.package_id)+".bdzip");
      } catch {}
      const matches = completeImportMatches(row, row.formal_id ? {
        package_id: row.formal_id, manifest_sha256: row.formal_hash, imported_case_id: row.formal_case,
        source_case_id: row.source_case_id, revision: row.revision, system: row.system,
        broker_id: row.broker_id, broker_name: row.broker_name, submitted_at: row.submitted_at,
        manifest_json: row.manifest_json
      } : null, row.inbox_id, row.case_id ? { id: row.case_id, case_json: row.case_json, deleted_at: row.deleted_at } : null);
      let status;
      if (!ownerMatches || row.other_imports || directory === "UNKNOWN" || archive === "UNKNOWN" ||
          (!row.case_id && (row.document_count || directory === "PRESENT"))) status = "UNSAFE_TO_CLEAN";
      else if (row.import_status === "complete") status = !matches ? "INCONSISTENT_COMPLETE" :
        archive !== "PRESENT" || (row.document_count > 0 && directory !== "PRESENT") ? "UNSAFE_TO_CLEAN" : "COMPLETE";
      else if (row.import_status !== "pending" || row.formal_id || row.inbox_id) status = "UNSAFE_TO_CLEAN";
      else status = row.case_id || row.document_count || directory === "PRESENT" || archive === "PRESENT" ?
        "PENDING_PARTIAL" : "PENDING_EMPTY";
      return { package_id: row.package_id, reserved_case_id: row.reserved_case_id,
        manifest_sha256: row.manifest_sha256, import_status: row.import_status,
        created_at: row.created_at, updated_at: row.updated_at, status,
        formal_present: Boolean(row.formal_id), formal_matches: matches,
        inbox_present: Boolean(row.inbox_id), case_present: Boolean(row.case_id),
        owner_matches: ownerMatches, case_deleted: Boolean(row.deleted_at),
        other_imports: Boolean(row.other_imports), document_count: row.document_count,
        document_directory: directory, archive, temporary_files: "UNTRACKED" };
    });
  }
  // Evidence only: observations can change concurrently and never authorize mutation.
  inspectPackageRecovery(packageId) {
    const unknown = { lock_present: "UNKNOWN", operation: null, acquired_at: null,
      recovery_status: "UNKNOWN", formal_import_present: "UNKNOWN",
      recommended_handling: "MANUAL_REVIEW", evidence_status: "DATABASE_UNKNOWN",
      execution_authorized: false, temporary_files: "UNTRACKED", process_state: "UNKNOWN" };
    try {
      packageId = safeId(packageId);
      if (connectionState(this.db) !== "IDLE") return unknown;
      // Explicit projection: owner_token is never selected or logged.
      const row = this.db.prepare(`SELECT l.operation,l.acquired_at,r.import_status,r.reserved_case_id,
        p.imported_case_id,p.package_id AS formal_id,t.package_id AS inbox_id,
        c.id AS case_id,c.case_json,c.deleted_at
        FROM (SELECT ? AS package_id) q
        LEFT JOIN package_operation_locks l ON l.package_id=q.package_id
        LEFT JOIN import_recovery r ON r.package_id=q.package_id
        LEFT JOIN imported_packages p ON p.package_id=q.package_id
        LEFT JOIN inbox_tasks t ON t.package_id=q.package_id
        LEFT JOIN cases c ON c.id=COALESCE(r.reserved_case_id,p.imported_case_id)`).get(packageId);
      const recovery = this.recoverySnapshot(packageId)[0];
      let owner = row.case_id ? "MISMATCH" : "NOT_APPLICABLE";
      try { if (row.case_id && JSON.parse(row.case_json).submission_origin?.package_id === packageId) owner = "MATCH"; } catch {}
      const caseId = row.reserved_case_id || row.imported_case_id;
      let directory = "ABSENT";
      if (caseId) { try { directory = diskState(this.paths.documents,safeId(caseId),true);
        if (directory === "PRESENT") readdirSync(resolve(this.paths.documents,caseId));
      } catch { directory = "UNKNOWN"; } }
      const archive = diskState(resolve(this.paths.base,"packages"),packageId+".bdzip");
      const docs = caseId ? this.db.prepare("SELECT id,relative_path FROM documents WHERE case_id=? ORDER BY id").all(caseId) : [];
      // No file contents/hashes/customer filenames are returned. Only registered paths
      // directly inside the reserved Case directory are inspected; no ownership inferred.
      const files = docs.map(doc => {
        let file = "UNKNOWN";
        try {
          const folder = resolve(this.paths.documents,safeId(caseId));
          const absolute = resolve(this.paths.base,doc.relative_path);
          if (absolute === resolve(folder,basename(absolute)) && inside(folder,absolute) && absolute !== folder) {
            if (directory === "ABSENT") file = "ABSENT";
            else if (directory === "PRESENT") file = diskState(folder,basename(absolute));
          }
        } catch {}
        return { document_id: doc.id, file };
      });
      const conflict = owner === "MISMATCH" || Boolean(row.deleted_at) || Boolean(recovery?.other_imports) ||
        (Boolean(row.formal_id) && (!row.inbox_id || !row.case_id ||
          Boolean(row.reserved_case_id && row.reserved_case_id !== row.imported_case_id))) ||
        (Boolean(row.inbox_id) && !row.formal_id) ||
        (row.import_status === "pending" && Boolean(row.formal_id || row.inbox_id));
      const risk = conflict ? "CONFLICT" : directory === "UNKNOWN" || archive === "UNKNOWN" || files.some(x=>x.file === "UNKNOWN") ?
        "DISK_UNKNOWN" : files.some(x=>x.file === "ABSENT") ? "REGISTERED_FILE_MISSING" : recovery?.status || (row.formal_id ? "HISTORICAL_SUCCESS_RECORD" : "NO_RECOVERY_RECORD");
      return { lock_present: Boolean(row.operation), operation: row.operation ?? null, acquired_at: row.acquired_at ?? null,
        lock_status: row.operation ? "LOCK_PRESENT" : "NO_LOCK_OBSERVED", process_state: "UNKNOWN",
        recovery_status: row.import_status ?? "ABSENT", formal_import_present: Boolean(row.formal_id),
        inbox_present: Boolean(row.inbox_id), formal_or_inbox_conflict: conflict,
        case_present: Boolean(row.case_id), case_origin: owner, document_count: docs.length,
        registered_files: files, document_directory: directory, archive, temporary_files: "UNTRACKED",
        evidence_status: risk, recommended_handling: row.operation || risk !== "COMPLETE" && risk !== "HISTORICAL_SUCCESS_RECORD" ? "MANUAL_REVIEW" : "NO_RECOVERY_ACTION",
        execution_authorized: false };
    } catch { return unknown; }
  }
  // PENDING_EMPTY means no tracked Case/Documents/formal archive found.
  // Random staging files are untracked; it never asserts all files are absent.
  listInterruptedImports() {
    try { return this.recoverySnapshot().filter(row => row.status !== "COMPLETE"); }
    catch { return [{ status: "UNSAFE_TO_CLEAN", code: "DATABASE_UNAVAILABLE" }]; }
  }
  // Advisory only: never an authorization or a durable token. A future executor
  // must recheck under cross-process exclusion shared with importArchive, use a
  // protected DB transaction, and independently establish filesystem ownership.
  // Without those protections destructive execution must be refused. Random
  // staging names must never be used to infer package ownership.
  previewRecoveryAction(packageId, action, archive) {
    const result = (status, code, snapshot = null) => ({
      action: ["RETRY", "DISCARD"].includes(action) ? action : null,
      status, code, snapshot, execution_authorized: false,
      revalidation_required: true, mutual_exclusion_required: true,
      transaction_protection_required: true, filesystem_ownership_required: true,
      temporary_files: "UNTRACKED", diagnostic_persisted: false
    });
    if (!["RETRY", "DISCARD"].includes(action)) return result("BLOCKED", "INVALID_ACTION");
    try { packageId = safeId(packageId); }
    catch { return result("BLOCKED", "INVALID_PACKAGE_ID"); }
    if (connectionState(this.db) !== "IDLE") return result("MANUAL_REVIEW", "DATABASE_UNCERTAIN");
    let snapshot;
    try {
      // Check independently of recovery so historical successful imports are blocked.
      if (this.db.prepare("SELECT 1 FROM imported_packages WHERE package_id=?").get(packageId))
        return result("BLOCKED", "FORMAL_IMPORT_EXISTS");
      snapshot = this.recoverySnapshot(packageId)[0];
    } catch { return result("MANUAL_REVIEW", "DATABASE_UNCERTAIN"); }
    if (!snapshot) return result("BLOCKED", "RECOVERY_NOT_FOUND");
    if (snapshot.formal_present) return result("BLOCKED", "FORMAL_IMPORT_EXISTS", snapshot);
    if (snapshot.import_status !== "pending") return result("BLOCKED", "RECOVERY_NOT_PENDING", snapshot);
    if (!snapshot.owner_matches || snapshot.other_imports || snapshot.case_deleted) return result("BLOCKED", "CASE_OWNERSHIP_CONFLICT", snapshot);
    if (snapshot.inbox_present) return result("BLOCKED", "INCONSISTENT_INBOX", snapshot);
    if (action === "RETRY") {
      if (!archive) return result("BLOCKED", "ARCHIVE_REQUIRED", snapshot);
      let validated;
      try { validated = this.validateArchive(archive); }
      catch { return result("BLOCKED", "ARCHIVE_VALIDATION_FAILED", snapshot); }
      if (validated.manifest.package_id !== packageId)
        return result("BLOCKED", "PACKAGE_ID_MISMATCH", snapshot);
      if (validated.manifestHash !== snapshot.manifest_sha256)
        return result("BLOCKED", "MANIFEST_SHA_MISMATCH", snapshot);
    }
    if (snapshot.status === "UNSAFE_TO_CLEAN") return result("MANUAL_REVIEW", "STATE_UNCERTAIN", snapshot);
    // lstat alone does not prove that the directory can be read.
    try {
      readdirSync(this.paths.documents);
      if (snapshot.document_directory === "PRESENT")
        readdirSync(resolve(this.paths.documents, safeId(snapshot.reserved_case_id)));
    } catch { return result("MANUAL_REVIEW", "DOCUMENT_DIRECTORY_UNKNOWN", { ...snapshot, document_directory: "UNKNOWN" }); }
    if (snapshot.status !== "PENDING_EMPTY") return result("MANUAL_REVIEW", "TRACKED_RESIDUE", snapshot);
    if (action === "DISCARD") return result("MANUAL_REVIEW", "UNTRACKED_TEMPORARY_FILES", snapshot);
    return result("CANDIDATE", "RETRY_REQUIRES_EXECUTION_RECHECK", snapshot);
  }
  handleImportFailure(error, context) {
    const rollback = rollbackImport(this.db);
    const cleanup = { case_documents: "NOT_EXECUTED", staging: "NOT_EXECUTED", archive: "NOT_EXECUTED" };
    let state;
    if (rollback.status !== "FAILED" && rollback.connection === "IDLE") {
      try { state = this.recoverySnapshot(context.packageId)[0]; } catch {}
    }
    const same = state && state.reserved_case_id === context.caseId && state.manifest_sha256 === context.manifestHash;
    const completed = same && state.status === "COMPLETE";
    const pending = same && ["PENDING_EMPTY","PENDING_PARTIAL"].includes(state.status);
    // A SQLite snapshot cannot protect the subsequent filesystem operations.
    // Preserve all resources: no deleteCase, rmSync, retry, or recovery mutation.
    return reportImportFailure(error, { code: completed ? "COMMIT_CONFIRMED_AFTER_ERROR" :
      pending ? "IMPORT_PENDING_PRESERVED" : "IMPORT_STATE_UNCERTAIN",
      phase: context.commitAttempted ? "FINAL_COMMIT" : "IMPORT",
      rollback, cleanup, ...(error.documentFailure ? { document_save: error.documentFailure } : {}),
      cleanup_policy: "PRESERVE_RESOURCES",
      connection: connectionState(this.db), persisted: false }, true);
  }

  readReviewedKeyin(caseId) { return loadAuditorReviewedRecord(this.db,safeId(caseId)); }
  listInbox(system) {
    if (system && !["new-business","policy-change"].includes(system)) throw bad("Unknown inbox channel.");
    return this.db.prepare(`SELECT p.package_id AS package_id,p.source_case_id,p.imported_case_id AS case_id,p.revision,
      p.system,p.broker_id,p.broker_name,p.submitted_at,p.imported_at,c.label,c.insured_name,c.carrier,c.case_type,
      t.status,t.assignee,t.lease_until,t.effective_date,t.warnings_json,t.updated_at
      FROM imported_packages p JOIN inbox_tasks t ON t.package_id=p.package_id
      JOIN cases c ON c.id=p.imported_case_id
      WHERE (? IS NULL OR p.system=?)
      ORDER BY CASE t.status WHEN 'pending' THEN 0 WHEN 'in_progress' THEN 1 ELSE 2 END,
        CASE WHEN t.effective_date<>'' AND date(t.effective_date)<=date('now','+3 days') THEN 0 ELSE 1 END,
        p.submitted_at ASC,p.package_id ASC`).all(system ?? null,system ?? null)
      .map(row=>({...row,warnings:JSON.parse(row.warnings_json||"[]"),warnings_json:undefined}));
  }
  assertAuditor(actor) {
    if (actor !== this.pilotAuditor) throw bad("Only the first local pilot Auditor is enabled.", 403);
    const row = this.db.prepare("SELECT enabled FROM pilot_auditors WHERE id=?").get(actor);
    if (!row?.enabled) throw bad("Auditor is not enabled.",403);
  }
  updateTask(packageId, actor, action) {
    packageId = safeId(packageId); this.assertAuditor(actor);
    if (!["claim","release","renew","complete"].includes(action)) throw bad("Unsupported task action.");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM inbox_tasks WHERE package_id=?").get(packageId);
      if (!row) throw bad("Inbox task not found.",404);
      const stamp=now(), expires=new Date(Date.now()+30*60*1000).toISOString();
      const active=row.assignee && row.lease_until && row.lease_until>stamp;
      if (action==="claim") {
        if (row.status==="completed") throw bad("This Case is already completed.",409);
        if (active && row.assignee!==actor) throw bad("Another Auditor has an active claim.",409);
        this.db.prepare("UPDATE inbox_tasks SET status='in_progress',assignee=?,lease_until=?,claim_version=claim_version+1,updated_at=? WHERE package_id=?")
          .run(actor,expires,stamp,packageId);
      } else {
        if (row.status!=="in_progress" || row.assignee!==actor || !active)
          throw bad("The active task lease is not held by this Auditor.",409);
        if (action==="renew") this.db.prepare("UPDATE inbox_tasks SET lease_until=?,updated_at=? WHERE package_id=?")
          .run(expires,stamp,packageId);
        if (action==="release") this.db.prepare("UPDATE inbox_tasks SET status='pending',assignee=NULL,lease_until=NULL,updated_at=? WHERE package_id=?")
          .run(stamp,packageId);
        if (action==="complete") this.db.prepare("UPDATE inbox_tasks SET status='completed',lease_until=NULL,updated_at=? WHERE package_id=?")
          .run(stamp,packageId);
      }
      const imported=this.db.prepare("SELECT imported_case_id FROM imported_packages WHERE package_id=?").get(packageId);
      this.auditAs("INBOX_"+action.toUpperCase(),imported.imported_case_id,`AUDITOR:${actor}`,{package_id:packageId});
      const result=this.db.prepare("SELECT * FROM inbox_tasks WHERE package_id=?").get(packageId);
      this.db.exec("COMMIT");
      return result;
    } catch(error) {this.db.exec("ROLLBACK");throw error;}
  }
}
