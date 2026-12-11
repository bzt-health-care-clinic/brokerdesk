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
import fs from "node:fs";
import { createHash } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";

function capture(fn) { try { fn(); assert.fail("expected failure"); } catch(error) { return error; } }
function failAudit(f, error = new Error("synthetic private path C:/secret")) {
  const original=f.pilot.auditAs.bind(f.pilot);
  f.pilot.auditAs=(action,...args)=>{if(action==="PACKAGE_IMPORTED") throw error;return original(action,...args);};
  return error;
}
function patchFs(t,method,replacement) {
  const original=fs[method];
  fs[method]=replacement(original);syncBuiltinESMExports();
  t.after(()=>{fs[method]=original;syncBuiltinESMExports();});
}
function assertRetained(f,error) {
  assert.equal(f.recovery().import_status,"pending");
  const row=f.pilot.listInterruptedImports()[0];
  assert.equal(row.status,"PENDING_PARTIAL");
  assert.equal(row.document_directory,"PRESENT");
  assert(fs.readdirSync(join(f.paths.documents,f.recovery().reserved_case_id)).length>0);
  assert.equal(error.importFailure.document_save.cleanup,"NOT_EXECUTED");
  assert.equal(f.db.prepare("SELECT count(*) n FROM imported_packages").get().n,0);
}
function rejectDocument(f) {
  f.db.exec("CREATE TRIGGER fail_document BEFORE INSERT ON documents BEGIN SELECT RAISE(ABORT,'synthetic document insert failure'); END");
}
test("import Document INSERT failure rolls back but retains file and original SQL cause",t=>{
  const f=fixture(t);rejectDocument(f);
  const error=capture(()=>f.pilot.importArchive(f.pkg.archive));
  assert.match(error.cause.cause.message,/synthetic document insert failure/);
  assert.equal(error.cause.documentFailure.rollback,"SUCCESS");
  assert.equal(f.db.isTransaction,false);
  assertRetained(f,error);
  assert.equal(f.pilot.listInterruptedImports()[0].document_count,0);
});
test("import Document rollback failure remains distinct from original INSERT error",t=>{
  const f=fixture(t);rejectDocument(f);
  const rollbackError=new Error("synthetic rollback failure"),exec=f.db.exec.bind(f.db);
  f.db.exec=sql=>{if(sql==="ROLLBACK")throw rollbackError;return exec(sql);};
  const error=capture(()=>f.pilot.importArchive(f.pkg.archive));
  assert.match(error.cause.cause.message,/synthetic document insert failure/);
  assert.equal(error.cause.rollbackError,rollbackError);
  assert.equal(error.cause.documentFailure.rollback,"FAILED");
  assert.equal(error.importFailure.rollback.status,"FAILED");
  assert.equal(error.importFailure.document_save.cleanup,"NOT_EXECUTED");
  f.db.exec=exec;exec("ROLLBACK");
  assertRetained(f,error);
});
test("Document COMMIT succeeds then throws: imported record and file survive",t=>{
  const f=fixture(t),exec=f.db.exec.bind(f.db),original=new Error("document commit acknowledgement");
  let hit=false;
  f.db.exec=sql=>{
    const documentCommit=sql==="COMMIT" && f.recovery()?.import_status==="pending" &&
      f.db.prepare("SELECT count(*) n FROM documents WHERE case_id=?").get(f.recovery().reserved_case_id).n>0;
    const result=exec(sql);
    if(documentCommit&&!hit){hit=true;throw original;}
    return result;
  };
  const error=capture(()=>f.pilot.importArchive(f.pkg.archive));
  assert(hit);assert.equal(error.cause.cause,original);
  assert.equal(error.cause.documentFailure.phase,"DOCUMENT_COMMIT");
  assert.equal(error.cause.documentFailure.commit_outcome,"UNKNOWN");
  assert.equal(error.cause.documentFailure.diagnostic_persisted,false);
  assert.equal(Object.hasOwn(error.cause.documentFailure,"persisted"),false);
  assert.equal(error.cause.documentFailure.rollback,"NOT_EXECUTED");
  assertRetained(f,error);
  assert.equal(f.pilot.listInterruptedImports()[0].document_count,1);
  const doc=f.db.prepare("SELECT id FROM documents WHERE case_id=?").get(f.recovery().reserved_case_id);
  assert(fs.existsSync(f.repo.documentPath(doc.id).path));
});
test("import rename failure retains upload temporary bytes with sanitized diagnostics",t=>{
  const f=fixture(t);
  const original=Object.assign(new Error("private C:/customer-path"),{code:"EACCES"});
  patchFs(t,"renameSync",real=>(source,...args)=>{
    if(String(source).endsWith(".upload"))throw original;
    return real(source,...args);
  });
  const error=capture(()=>f.pilot.importArchive(f.pkg.archive));
  assert.equal(error.cause.cause,original);
  assert.equal(error.cause.documentFailure.rollback,"NOT_EXECUTED");
  assert.equal(error.cause.documentFailure.cleanup,"NOT_EXECUTED");
  assert(fs.readdirSync(f.paths.temp).some(name=>name.endsWith(".upload")));
  assert(!JSON.stringify(error.importFailure).includes("customer-path"));
  assert(!error.message.includes("customer-path"));
  assert.equal(f.recovery().import_status,"pending");
});
const uploadRecord={id:"ORDINARY",fileName:"synthetic.pdf",mimeType:"application/pdf",documentType:"HAB_QUOTE",state:"PARSED",logicalDocuments:[]};
test("ordinary upload INSERT failure retains default cleanup after confirmed rollback",t=>{
  const f=fixture(t),caseId=f.pkg.manifest.source_case_id;
  const folder=join(f.paths.documents,caseId),before=fs.readdirSync(folder);
  rejectDocument(f);
  const error=capture(()=>f.repo.saveDocument(caseId,uploadRecord,Buffer.from("synthetic"),"synthetic.pdf"));
  assert.match(error.cause.message,/synthetic document insert failure/);
  assert.equal(error.documentFailure.preserve_on_error,false);
  assert.equal(error.documentFailure.rollback,"SUCCESS");
  assert.equal(error.documentFailure.cleanup,"SUCCESS");
  assert.deepEqual(fs.readdirSync(folder),before);
});
test("ordinary upload rollback failure preserves file and both errors",t=>{
  const f=fixture(t),caseId=f.pkg.manifest.source_case_id,exec=f.db.exec.bind(f.db);
  rejectDocument(f);const rollbackError=new Error("rollback failed");
  f.db.exec=sql=>{if(sql==="ROLLBACK")throw rollbackError;return exec(sql);};
  const error=capture(()=>f.repo.saveDocument(caseId,uploadRecord,Buffer.from("synthetic"),"synthetic.pdf"));
  assert.match(error.cause.message,/synthetic document insert failure/);
  assert.equal(error.rollbackError,rollbackError);assert.equal(error.documentFailure.cleanup,"NOT_EXECUTED");
  assert(fs.readdirSync(join(f.paths.documents,caseId)).some(name=>name.startsWith("ORDINARY")));
  f.db.exec=exec;exec("ROLLBACK");
});
test("ordinary upload COMMIT succeeds then throws: no file deletion",t=>{
  const f=fixture(t),caseId=f.pkg.manifest.source_case_id,exec=f.db.exec.bind(f.db);
  const original=new Error("ordinary commit acknowledgement");
  f.db.exec=sql=>{const result=exec(sql);if(sql==="COMMIT")throw original;return result;};
  const error=capture(()=>f.repo.saveDocument(caseId,uploadRecord,Buffer.from("synthetic"),"synthetic.pdf"));
  assert.equal(error.cause,original);assert.equal(error.documentFailure.cleanup,"NOT_EXECUTED");
  assert(fs.existsSync(f.repo.documentPath("ORDINARY").path));
});
test("normal import and existing six-argument replacement preserve document rules",t=>{
  const f=fixture(t);
  const result=f.pilot.importArchive(f.pkg.archive);
  assert.equal(result.imported,true);assert.equal(f.recovery().import_status,"complete");
  assert.equal(f.recovery().reserved_case_id,result.case_id);
  assert.equal(f.db.prepare("SELECT imported_case_id FROM imported_packages").get().imported_case_id,result.case_id);
  assert.equal(f.db.prepare("SELECT package_id FROM inbox_tasks").get().package_id,result.package_id);
  const bytes=Buffer.from("synthetic replacement");
  const saved=f.repo.saveDocument(f.pkg.manifest.source_case_id,uploadRecord,bytes,"synthetic.pdf","REPLACE_DOCUMENT","QUOTE");
  assert.equal(saved.sourceHash,createHash("sha256").update(bytes).digest("hex"));
  assert.equal(f.db.prepare("SELECT replaced_by FROM documents WHERE id='QUOTE'").get().replaced_by,"ORDINARY");
});
