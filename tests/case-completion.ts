import assert from "node:assert/strict";
import {prepareAutoCompletion} from "./helpers/completion-fixture.mjs";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { completionActionLabel, markCaseComplete, markCaseIncomplete } from "../lib/case-completion.ts";
import type { InsuranceCase } from "../lib/insurance-types.ts";
import { openDatabase } from "../local-server/database.mjs";
import { resolveDataPaths } from "../local-server/paths.mjs";
import { LocalRepositories } from "../local-server/repositories.mjs";

const root = mkdtempSync(join(tmpdir(), "brokerdesk-completion-test-"));
const paths = resolveDataPaths({ ...process.env, BROKERDESK_DATA_DIR: root });
const db = openDatabase(paths.database);
const repositories = new LocalRepositories(db, paths);

try {
  let original = {
    case_id: "COMPLETION-CASE", label: "Completion Test", case_type: "new_auto", status: "new",
    insured: { name: "Preserved Client" }, policy: { company: "Test", policy_number: "P1", quote_number: "Q1", effective_date: "2026-12-01" }, vehicles: [], drivers: [{id:"D-1",name:"SYNTHETIC DRIVER",licence_number:"SYN-D1"}],
    documents: [{ id: "CHECKLIST-1", name: "Application", received: true }], field_sources: [{ field: "vin", status: "resolved", resolution_note: "Preserve this" }],
    alerts: [], broker_overrides: [{ alert_code: "TEST", reason: "Preserve override" }],
  } as unknown as InsuranceCase;
  repositories.upsertCase({ case: original }, "CREATE_CASE");
  // A new-business storage roundtrip now needs actual source dates before
  // readiness. Preserve this test's original metadata assertions; do not bypass
  // the new date gate or manufacture signed=true in the Case JSON.
  const bytes=readFileSync(new URL("./fixtures/p0-v1/application.pdf",import.meta.url));
  for(const [id,type] of [["APP","AUTO_APPLICATION"],["QUOTE","AUTO_QUOTE"],["MVR","MVR"]]) {
    repositories.saveDocument(original.case_id,{id,fileName:id+".pdf",mimeType:"application/pdf",size:bytes.length,
      documentType:type,state:"PARSED",classification:{documentType:type,confidence:1,reason:"Synthetic completion fixture"},
      logicalDocuments:[{id:id+"S",physicalFileId:id,documentType:type,title:id,presenceStatus:"FOUND",parseStatus:"PARSED",
        validationStatus:"VALID",classificationSource:"MANUAL",startPage:1,endPage:1,...(type==="MVR"?{subjectType:"DRIVER",subjectId:"D-1"}:{})}]},bytes,id+".pdf");
  }
  repositories.saveSignedCase(original.case_id,{...repositories.getCase(original.case_id),signed_document_id:"APP",signed_logical_document_id:"APPS"},"SIGNED_VERIFIED");
  for(const [kind,id] of [["signature","APP"],["quote","QUOTE"],["mvr","MVR"]])repositories.saveKeyInDateEvidence(original.case_id,{
    action:"verify",kind,date:"2026-11-30",documentId:id,logicalDocumentId:id+"S",evidence_page:1,same_policy:true,
    completed_signature:kind==="signature",driver_confirmed:kind==="mvr",driver_key:kind==="mvr"?"D-1":undefined});
  prepareAutoCompletion(repositories,original.case_id,{applicationId:"APP",applicationSectionId:"APPS",quoteId:"QUOTE",mvrId:"MVR"});
  original=repositories.upsertCase({case:{...repositories.getCase(original.case_id),status:"ready_to_key_in"}});

  repositories.saveNote(original.case_id, "portal", "Preserved note");

  const keyed = markCaseComplete(original);
  repositories.upsertCase({ case: keyed }, "UPDATE_CASE");
  repositories.recordAction("MARK_COMPLETE", original.case_id, null, { previousStatus: original.status, newStatus: keyed.status });
  assert.equal(repositories.getCase(original.case_id).status, "keyed");
  assert.equal(completionActionLabel("keyed"), "Mark incomplete");

  const incomplete = markCaseIncomplete(repositories.getCase(original.case_id));
  repositories.upsertCase({ case: incomplete });
  repositories.recordAction("MARK_INCOMPLETE", original.case_id, null, { previousStatus: keyed.status, newStatus: incomplete.status });
  const reopened = repositories.getCase(original.case_id);
  assert.equal(reopened.status, "incomplete");
  assert.equal(completionActionLabel("incomplete"), "Mark complete");
  assert.deepEqual(reopened.documents, original.documents);
  assert.deepEqual(reopened.field_sources, original.field_sources);
  assert.deepEqual(reopened.broker_overrides, original.broker_overrides);
  assert.equal(repositories.getNotes(original.case_id).portal, "Preserved note");

  const keyedAgain = markCaseComplete(reopened);
  repositories.upsertCase({ case: keyedAgain }, "UPDATE_CASE");
  repositories.recordAction("MARK_COMPLETE", original.case_id, null, { previousStatus: reopened.status, newStatus: keyedAgain.status });
  assert.equal(repositories.getCase(original.case_id).status, "keyed");
  assert.deepEqual(db.prepare("SELECT action FROM audit_events WHERE case_id=? AND action IN ('MARK_COMPLETE','MARK_INCOMPLETE') ORDER BY id").all(original.case_id).map((row) => String(row.action)), ["MARK_COMPLETE", "MARK_INCOMPLETE", "MARK_COMPLETE"]);

  console.log("Case completion targeted: passed.");
} finally {
  db.close();
  rmSync(root, { recursive: true, force: true });
}
