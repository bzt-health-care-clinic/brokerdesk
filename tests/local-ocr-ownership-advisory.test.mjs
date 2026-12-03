import test from "node:test";
import assert from "node:assert/strict";
import { createBlankAutoCase } from "../lib/case-factories.ts";
import { reconcileDocumentsIntoCase } from "../lib/reconciliation.ts";
import { evaluateIntakeProfile } from "../lib/intake-profile.ts";
import { hasOwnershipSectionForVehicle } from "../lib/broker-file-intake.ts";

const A = "1TESTAB12CD000001";
const B = "1TESTAB12CD000002";
const C = "1TESTAB12CD000003";
function fixture() {
  const item = createBlankAutoCase();
  item.vehicles = [{id:"V-A",vin:A}, {id:"V-B",vin:B}];
  return item;
}
function permit(id, vin, {subjectId, provider = "local_tesseract"} = {}) {
  const section = {id:"S-"+id,physicalFileId:id,documentType:"OWNERSHIP",presenceStatus:"FOUND",startPage:1,endPage:1,
    ...(subjectId ? {subjectId,subjectType:"VEHICLE"} : {})};
  return {id,fileName:id+".pdf",documentType:"OWNERSHIP",sourceHash:"a".repeat(64),currentSourceHash:"a".repeat(64),logicalDocuments:[section],
    packagePages:[{page:1,extractionStatus:"COMPLETE",extractionProvider:provider}],
    parsedSources:[{documentId:id,logicalDocumentId:section.id,documentType:"OWNERSHIP",data:{vin,lienholder:"SYNTHETIC LENDER "+id},
      fieldEvidence:{vin:[{page:1,provider}],lienholder:[{page:1,provider}]}}]};
}
function blocked(item, records) {
  return evaluateIntakeProfile(item,records).blockers.filter(x=>x.code==="INTAKE_VEHICLE_OWNERSHIP").map(x=>x.vehicle_id).sort();
}

test("two one-character-different OCR VINs remain advisory and never satisfy Ownership even with matching pre-existing fields", () => {
  const item=fixture(), records=[permit("A",A),permit("B",B)];
  const result=reconcileDocumentsIntoCase(item,records);
  assert.deepEqual(result.vehicles.map(x=>x.ownership),[undefined,undefined]);
  const fields=result.field_sources.filter(x=>x.canonicalField==="vin");
  assert.deepEqual(fields.map(f=>[f.subjectId,f.evidenceReview,f.appliedTargets.length]),[["V-A",true,0],["V-B",true,0]]);
  for(const v of result.vehicles)v.ownership={vin:v.vin,received:true};
  assert.deepEqual(blocked(result,records),["V-A","V-B"]);
  assert(result.vehicles.every(v=>!hasOwnershipSectionForVehicle(v,records)));
});

test("contradictory explicit, unknown, missing and duplicate Ownership evidence do not become vehicle facts", () => {
  const item=fixture();
  for(const records of [[permit("wrong",B,{subjectId:"V-A"})],[permit("third",C)],[]]) {
    const result=reconcileDocumentsIntoCase(item,records);
    assert.deepEqual(result.vehicles.map(x=>x.ownership),[undefined,undefined]);
    assert(result.field_sources.every(f=>f.associationReview && !f.subjectId && !f.appliedTargets.length));
    assert.deepEqual(blocked(result,records),["V-A","V-B"]);
  }
  item.vehicles[1].vin=A;
  const result=reconcileDocumentsIntoCase(item,[permit("duplicate",A,{subjectId:"V-A"})]);
  assert.deepEqual(result.vehicles.map(x=>x.ownership),[undefined,undefined]);
  assert.deepEqual(blocked(result,[permit("duplicate",A,{subjectId:"V-A"})]),["V-A","V-B"]);
});

test("matching searchable Ownership remains usable, but not for a different explicit subject", () => {
  const item=fixture(), good=permit("correct",A,{subjectId:"V-A",provider:"embedded_pdf_text"});
  const result=reconcileDocumentsIntoCase(item,[good]);
  assert.equal(result.vehicles[0].ownership.vin,A);
  assert.equal(result.vehicles[0].ownership.received,true);
  assert.equal(result.vehicles[1].ownership,undefined);
  assert.deepEqual(blocked(result,[good]),["V-B"]);
  const wrong=permit("wrong",A,{subjectId:"V-B",provider:"embedded_pdf_text"});
  assert.deepEqual(blocked(result,[wrong]),["V-A","V-B"]);
});
