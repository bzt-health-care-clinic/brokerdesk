import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openDatabase } from "../local-server/database.mjs";
import { resolveDataPaths } from "../local-server/paths.mjs";
import { LocalRepositories } from "../local-server/repositories.mjs";
import { SubmissionPilotService } from "../local-server/submission-service.mjs";
import { readBdzip } from "../local-server/bdzip.mjs";
import { createBlankCaseForType } from "../lib/new-case.ts";
import { caseEditorKind } from "../lib/case-selection.ts";
import { buildAuditorWorksheet } from "../lib/auditor-worksheet.ts";
import { evaluateIntakeProfile } from "../lib/intake-profile.ts";

const documentBytes = readFileSync(new URL("./fixtures/p0-v1/application.pdf", import.meta.url));
const person = "SYNTHETIC PROPERTY CLIENT";
const broker = { id: "PILOT-BROKER-1", name: "Synthetic Broker" };
const choices = [["HAB", "new_home", "Homeowner"], ["CONDO", "new_condo", "Condo"], ["TENANT", "new_tenant", "Tenant"], ["AUTO", "new_auto", "Auto"]];

for (const [choice, expectedType, policyType] of choices) {
  test(`${policyType}: real signature workflow and BDZIP routing preserve the case type`, t => {
    const root = mkdtempSync(join(tmpdir(), "brokerdesk-l3-home-"));
    const paths = resolveDataPaths({ BROKERDESK_DATA_DIR: root });
    const db = openDatabase(paths.database);
    const repo = new LocalRepositories(db, paths);
    const pilot = new SubmissionPilotService(db, paths, repo, { allowedBrokerIds: broker.id });
    t.after(() => {
      if (db.isOpen) db.close();
      assert.equal(resolve(paths.base), resolve(root));
      rmSync(root, { recursive: true, force: true });
    });
    const draft = createBlankCaseForType(choice);
    assert.equal(draft.case_type, expectedType);
    const auto=expectedType==="new_auto";
    assert.equal(caseEditorKind(draft), auto ? "new_auto" : "hab");
    draft.insured.name = person;
    Object.assign(draft.policy, { company: "Pembridge", client_code: "SYNL3", effective_date: "2026-12-15" });
    if (auto) {
      const vin="SYNTHETICVIN00001";
      draft.vehicles=[{id:"V-1",vin,year:2026,make:"SYNTHETIC",model:"TEST",owned:true,leased:false,
        ownership:{received:true,vin,year:2026,make:"SYNTHETIC",model:"TEST",registered_owner:person,address:"1 Synthetic Test Way",leased:false,lessor:null,lienholder:null}}];
    } else Object.assign(draft.habitational_risk, { risk_address: "1 Synthetic Test Way", policy_type: policyType });
    repo.upsertCase({ case: draft }, "CREATE_CASE");
    const id = draft.case_id;
    const addDocument = (docId, type) => {
      const fileName = docId + ".pdf";
      return repo.saveDocument(id, {
        id: docId, fileName, mimeType: "application/pdf", size: documentBytes.length,
        documentType: type, classification: { documentType: type, confidence: 1, reason: "Fixture" },
        state: "PARSED", logicalDocuments: [{
          id: docId + "-section", physicalFileId: docId, documentType: type, title: fileName,
          presenceStatus: "FOUND", parseStatus: "PARSED", validationStatus: "VALID",
          classificationSource: "MANUAL", startPage: 1, endPage: 1,
        }],
      }, documentBytes, fileName);
    };
    addDocument("APP", auto ? "AUTO_APPLICATION" : "HAB_APPLICATION");
    addDocument("QUOTE", auto ? "AUTO_QUOTE" : "HAB_QUOTE");
    addDocument("AUTO", auto ? "HAB_APPLICATION" : "AUTO_APPLICATION");
    if (auto) {
      addDocument("OWN", "OWNERSHIP");addDocument("MVR", "MVR");addDocument("DASH", "DASH");
      const own=repo.listDocuments(id).find(record=>record.id==="OWN");
      // Ordinary legacy parsed-source fixture, not F3B2 observation promotion.
      repo.updateDocument("OWN",{...own,parsedSources:[{documentId:"OWN",logicalDocumentId:"OWN-section",documentType:"OWNERSHIP",
        parsedAt:new Date().toISOString(),confidence:1,data:{vin:draft.vehicles[0].vin},warnings:[],fieldEvidence:{}}]});
    }
    const profile = () => evaluateIntakeProfile(repo.getCase(id), repo.listDocuments(id));
    assert.equal(profile().passed, false);
    assert.throws(() => pilot.exportCase(id, broker), /hard blockers/);
    assert.throws(() => repo.upsertCase({ case: { ...repo.getCase(id), status: "keyed" } }, "UPDATE_CASE"),
      /Signed application verification/);
    assert.throws(() => repo.saveSignedCase(id, {
      ...repo.getCase(id), signed_document_id: "AUTO", signed_logical_document_id: "AUTO-section",
    }, "SIGNED_VERIFIED"));
    assert.equal(Boolean(repo.getCase(id).signed), false);
    const signed = repo.saveSignedCase(id, {
      ...repo.getCase(id), signed_document_id: "APP", signed_logical_document_id: "APP-section",
    }, "SIGNED_VERIFIED");
    assert.equal(signed.signed, true);
    repo.saveNamedInsuredComparison(id, {
      verified: true, applicationDocumentId: "APP", applicationLogicalDocumentId: "APP-section",
      quoteDocumentId: "QUOTE", quoteLogicalDocumentId: "QUOTE-section",
      applicationNames: [person], quoteNames: [person],
    });
    assert.deepEqual(profile().blockers, []);
    const sent = pilot.exportCase(id, broker);
    assert.match(sent.filename, auto ? /-auto\.bdzip$/ : /-home\.bdzip$/);
    assert.equal(sent.manifest.system, "new-business");
    const packedCase = JSON.parse(readBdzip(sent.archive).get("case.json").toString("utf8"));
    assert.equal(packedCase.case_type, expectedType);
    const imported = pilot.importArchive(sent.archive, sent.filename);
    assert.equal(imported.imported, true);
    const saved = repo.getCase(imported.case_id);
    assert.equal(saved.case_type, expectedType);
    if (auto) assert.equal(saved.vehicles[0].vin,draft.vehicles[0].vin);
    else assert.equal(saved.habitational_risk.policy_type, policyType);
    assert.equal(repo.signedEvidenceStillValid(saved), true);
    const inbox = pilot.listInbox("new-business");
    assert.equal(inbox.find(row => row.case_id === imported.case_id)?.case_type, expectedType);
    assert.equal(buildAuditorWorksheet(saved, repo.listDocuments(saved.case_id)).kind, auto ? "new-auto" : "new-home");
  });
}
