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

const preview=(f,action="DISCARD",archive)=>f.pilot.previewRecoveryAction(f.pkg.manifest.package_id,action,archive);
test("empty pending: DISCARD needs manual review; exact validated RETRY is only a candidate",t=>{
  const f=fixture(t);f.reserve();
  assert.equal(preview(f).status,"MANUAL_REVIEW");
  const r=preview(f,"RETRY",f.pkg.archive);
  assert.equal(r.status,"CANDIDATE");assert.equal(r.snapshot.status,"PENDING_EMPTY");
  assert.equal(r.execution_authorized,false);assert.equal(r.temporary_files,"UNTRACKED");
  assert.equal(r.revalidation_required,true);assert.equal(r.mutual_exclusion_required,true);
});
test("partial Case/Documents and formal archive require manual review",t=>{
  const f=fixture(t);failAudit(f);capture(()=>f.pilot.importArchive(f.pkg.archive));
  const r=preview(f,"RETRY",f.pkg.archive);
  assert.equal(r.status,"MANUAL_REVIEW");assert.equal(r.snapshot.case_present,true);
  assert(r.snapshot.document_count>0);assert.equal(r.snapshot.archive,"PRESENT");
});
test("archive-only residue is discovered",t=>{
  const f=fixture(t);f.reserve();
  fs.writeFileSync(join(f.paths.base,"packages",f.pkg.manifest.package_id+".bdzip"),"synthetic");
  assert.equal(preview(f).code,"TRACKED_RESIDUE");
});
test("RETRY rejects missing, corrupt, different Package ID and different SHA archives",t=>{
  const f=fixture(t);f.reserve();
  assert.equal(preview(f,"RETRY").code,"ARCHIVE_REQUIRED");
  assert.equal(preview(f,"RETRY",Buffer.from("invalid")).code,"ARCHIVE_VALIDATION_FAILED");
  const other=f.pilot.exportCase(f.pkg.manifest.source_case_id,{id:"PILOT-BROKER-1",name:"Synthetic Broker"});
  assert.equal(preview(f,"RETRY",other.archive).code,"PACKAGE_ID_MISMATCH");
  f.db.prepare("UPDATE import_recovery SET manifest_sha256=?").run("different");
  assert.equal(preview(f,"RETRY",f.pkg.archive).code,"MANIFEST_SHA_MISMATCH");
});
test("normal and historical formal imports block DISCARD and RETRY",t=>{
  const f=fixture(t);f.pilot.importArchive(f.pkg.archive);
  for(const legacy of [false,true]) {
    if(legacy)f.db.exec("DELETE FROM import_recovery");
    for(const action of ["DISCARD","RETRY"])assert.equal(preview(f,action,f.pkg.archive).code,"FORMAL_IMPORT_EXISTS");
  }
});
test("foreign Case ownership blocks actions",t=>{
  const f=fixture(t);failAudit(f);capture(()=>f.pilot.importArchive(f.pkg.archive));
  f.db.prepare("UPDATE cases SET case_json=? WHERE id=?").run(JSON.stringify({submission_origin:{package_id:"OTHER"}}),f.recovery().reserved_case_id);
  assert.equal(preview(f).code,"CASE_OWNERSHIP_CONFLICT");
});
test("complete without formal record is blocked",t=>{
  const f=fixture(t);f.reserve(undefined,"complete");
  assert.equal(preview(f).code,"RECOVERY_NOT_PENDING");
  assert.equal(preview(f).snapshot.status,"INCONSISTENT_COMPLETE");
});
test("disk stat and directory read failures require manual review",t=>{
  const f=fixture(t);f.reserve();
  patchFs(t,"lstatSync",real=>(path,...args)=>{if(path===f.paths.documents)throw Object.assign(new Error("private"),{code:"EACCES"});return real(path,...args);});
  assert.equal(preview(f).code,"STATE_UNCERTAIN");
});
test("unreadable document directory is UNKNOWN even when stat succeeds",t=>{
  const f=fixture(t);f.reserve();
  patchFs(t,"readdirSync",real=>(path,...args)=>{if(path===f.paths.documents)throw new Error("private");return real(path,...args);});
  const r=preview(f,"RETRY",f.pkg.archive);
  assert.equal(r.code,"DOCUMENT_DIRECTORY_UNKNOWN");assert.equal(r.snapshot.document_directory,"UNKNOWN");
  assert(!JSON.stringify(r).includes("private"));
});
test("preflight leaves all database rows and file bytes/mtimes unchanged",t=>{
  const f=fixture(t);f.reserve();
  const snapshot=()=>{
    const files=[];
    const walk=path=>{for(const entry of fs.readdirSync(path,{withFileTypes:true})){
      const full=join(path,entry.name);if(entry.isDirectory())walk(full);
      else if(!full.endsWith("-shm"))files.push([full,createHash("sha256").update(fs.readFileSync(full)).digest("hex"),fs.statSync(full).mtimeMs]);
    }};walk(f.paths.base);
    const rows=f.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(({name})=>[name,f.db.prepare('SELECT * FROM "'+name.replaceAll('"','""')+'"').all()]);
    return JSON.stringify({rows,files});
  };
  const before=snapshot();preview(f);preview(f,"RETRY",f.pkg.archive);assert.equal(snapshot(),before);
});
test("COMMIT succeeded then threw: preflight blocks deletion",t=>{
  const f=fixture(t),exec=f.db.exec.bind(f.db);
  f.db.exec=sql=>{const r=exec(sql);if(sql==="COMMIT"&&f.recovery()?.import_status==="complete")throw new Error("lost acknowledgement");return r;};
  capture(()=>f.pilot.importArchive(f.pkg.archive));
  assert.equal(preview(f).code,"FORMAL_IMPORT_EXISTS");assert.equal(preview(f).execution_authorized,false);
});
test("active transaction and missing recovery never authorize execution",t=>{
  const f=fixture(t);assert.equal(preview(f).code,"RECOVERY_NOT_FOUND");
  f.db.exec("BEGIN IMMEDIATE");assert.equal(preview(f).code,"DATABASE_UNCERTAIN");f.db.exec("ROLLBACK");
  assert.equal(preview(f,"UNKNOWN").code,"INVALID_ACTION");
});
