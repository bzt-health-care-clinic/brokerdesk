import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../local-server/database.mjs";
import { resolveDataPaths } from "../local-server/paths.mjs";
import { LocalRepositories } from "../local-server/repositories.mjs";
import { SubmissionPilotService } from "../local-server/submission-service.mjs";
import { createBlankHabCase } from "../lib/case-factories.ts";

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),"brokerdesk-m12-"));
  const paths=resolveDataPaths({...process.env,BROKERDESK_DATA_DIR:root});
  const db=openDatabase(paths.database), repo=new LocalRepositories(db,paths);
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  const pilot=new SubmissionPilotService(db,paths,repo);
  const item=createBlankHabCase();
  item.policy.client_code="SYNH01";item.policy.company="Pembridge";item.policy.effective_date="2026-10-16";
  item.insured.name="SYNTHETIC HOME PERSON";item.habitational_risk.risk_address="1 Fake Sample Road";
  repo.upsertCase({case:item},"CREATE_CASE");
  for(const [id,type] of [["APP","HAB_APPLICATION"],["QUOTE","HAB_QUOTE"]]) {
    const bytes=Buffer.from("Synthetic fixture "+id);
    repo.saveDocument(item.case_id,{id,fileName:id+".pdf",mimeType:"application/pdf",size:bytes.length,
      documentType:type,classification:{documentType:type,confidence:1,reason:"Synthetic"},state:"PARSED",
      logicalDocuments:[{id:id+"S",physicalFileId:id,documentType:type,title:"Synthetic",
        presenceStatus:"FOUND",parseStatus:"PARSED",validationStatus:"VALID",classificationSource:"MANUAL",startPage:1,endPage:1}]
    },bytes,id+".pdf");
  }
  repo.saveSignedCase(item.case_id,{...repo.getCase(item.case_id),signed_document_id:"APP",signed_logical_document_id:"APPS"},"SIGNED_VERIFIED");
  repo.saveNamedInsuredComparison(item.case_id,{verified:true,applicationDocumentId:"APP",applicationLogicalDocumentId:"APPS",
    quoteDocumentId:"QUOTE",quoteLogicalDocumentId:"QUOTES",applicationNames:["SYNTHETIC HOME PERSON"],quoteNames:["SYNTHETIC HOME PERSON"]});
  const pkg=pilot.exportCase(item.case_id,{id:"PILOT-BROKER-1",name:"Synthetic Broker"});
  const validated=pilot.validateArchive(pkg.archive);
  const recovery=()=>db.prepare("SELECT * FROM import_recovery WHERE package_id=?").get(pkg.manifest.package_id);
  const counts=()=>["cases","documents","imported_packages","inbox_tasks"].map(table=>db.prepare("SELECT count(*) n FROM "+table).get().n);
  const reserve=(sha=validated.manifestHash,status="pending")=>db.prepare("INSERT INTO import_recovery VALUES(?,?,?,?,?,?)")
    .run(pkg.manifest.package_id,sha,"AUDreserved",status,"s","s");
  return {db,repo,pilot,pkg,paths,recovery,counts,reserve};
}
test("normal import commits pending before Case and completes atomically; duplicate is read-only",t=>{
  const f=fixture(t), original=f.repo.upsertCase.bind(f.repo);
  f.repo.upsertCase=(...args)=>{
    const observer=openDatabase(f.paths.database);
    try {
      const r=observer.prepare("SELECT * FROM import_recovery").get();
      assert.equal(r.import_status,"pending");
      assert.equal(observer.prepare("SELECT count(*) n FROM cases WHERE id=?").get(r.reserved_case_id).n,0);
    } finally {observer.close();}
    return original(...args);
  };
  const result=f.pilot.importArchive(f.pkg.archive);
  assert.equal(result.imported,true);
  assert.equal(f.recovery().import_status,"complete");
  assert.equal(f.recovery().reserved_case_id,result.case_id);
  assert.equal(f.db.prepare("SELECT imported_case_id FROM imported_packages").get().imported_case_id,result.case_id);
  assert.equal(f.db.prepare("SELECT package_id FROM inbox_tasks").get().package_id,result.package_id);
  assert(f.repo.getCase(result.case_id));
  const before=f.counts();
  assert.equal(f.pilot.importArchive(f.pkg.archive).duplicate,true);
  assert.deepEqual(f.counts(),before);
});
test("committed pending with no Case blocks writes",t=>{
  const f=fixture(t);f.reserve();const before=f.counts();
  assert.throws(()=>f.pilot.importArchive(f.pkg.archive),{status:409});
  assert.deepEqual(f.counts(),before);assert.equal(f.recovery().import_status,"pending");
});
test("different manifest hash conflicts for pending and completed imports",t=>{
  const f=fixture(t);f.reserve("different");const before=f.counts();
  assert.throws(()=>f.pilot.importArchive(f.pkg.archive),{status:409});assert.deepEqual(f.counts(),before);
  f.db.exec("DELETE FROM import_recovery");
  f.pilot.importArchive(f.pkg.archive);
  f.db.exec("UPDATE imported_packages SET manifest_sha256='different'");
  assert.throws(()=>f.pilot.importArchive(f.pkg.archive),{status:409});
});
for(const failure of ["audit","transition","cleanup"]) test("final transaction rollback: "+failure,t=>{
  const f=fixture(t);
  if(failure==="transition")
    f.db.exec("CREATE TRIGGER reject_transition BEFORE UPDATE ON import_recovery BEGIN SELECT RAISE(IGNORE); END");
  else f.db.exec("CREATE TRIGGER reject_audit BEFORE INSERT ON audit_events WHEN NEW.action='PACKAGE_IMPORTED' BEGIN SELECT RAISE(ABORT,'synthetic final failure'); END");
  if(failure==="cleanup") f.repo.deleteCase=()=>{throw new Error("synthetic cleanup failure");};
  assert.throws(()=>f.pilot.importArchive(f.pkg.archive),(error)=>{assert.match(error.cause?.message || error.message,failure==="transition"?/reservation changed/:/synthetic final failure/);return true;});
  assert.equal(f.recovery().import_status,"pending");
  for(const table of ["imported_packages","inbox_tasks","imported_reviewed_keyin"])
    assert.equal(f.db.prepare("SELECT count(*) n FROM "+table).get().n,0);
  assert.equal(f.db.prepare("SELECT count(*) n FROM audit_events WHERE action='PACKAGE_IMPORTED'").get().n,0);
  assert.equal(existsSync(join(f.paths.base,"packages",f.pkg.manifest.package_id+".bdzip")),true);
  const pendingId=f.recovery().reserved_case_id;
  assert(f.db.prepare("SELECT 1 FROM cases WHERE id=?").get(pendingId),"Recovery evidence Case is retained");
  assert.equal(f.repo.getCase(pendingId),null,"Incomplete imports stay outside ordinary opening");
  assert(!f.repo.listCases().some(row=>row.id===pendingId));
  assert.throws(()=>f.pilot.importArchive(f.pkg.archive),{status:409});
});
test("legacy success without recovery remains duplicate without backfill",t=>{
  const f=fixture(t);f.pilot.importArchive(f.pkg.archive);f.db.exec("DELETE FROM import_recovery");
  const before=f.counts();assert.equal(f.pilot.importArchive(f.pkg.archive).duplicate,true);
  assert.deepEqual(f.counts(),before);assert.equal(f.recovery(),undefined);
});
test("orphan complete and mismatched completed Case are rejected",t=>{
  const f=fixture(t);f.reserve(undefined,"complete");
  assert.throws(()=>f.pilot.importArchive(f.pkg.archive),{status:409});
  f.db.exec("DELETE FROM import_recovery");f.pilot.importArchive(f.pkg.archive);
  f.db.exec("UPDATE import_recovery SET reserved_case_id='AUDwrong'");
  assert.throws(()=>f.pilot.importArchive(f.pkg.archive),{status:409});
});
