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

import { acquirePackageOperationLock as acquire } from "../local-server/package-operation-locks.mjs";
const inspect=f=>f.pilot.inspectPackageRecovery(f.pkg.manifest.package_id);
test("no lock and empty pending are evidence only",t=>{
 const f=fixture(t);f.reserve();const r=inspect(f);assert.equal(r.lock_present,false);assert.equal(r.evidence_status,"PENDING_EMPTY");assert.equal(r.execution_authorized,false);assert.equal(r.temporary_files,"UNTRACKED");
});
for(const operation of ["IMPORT","RETRY","DISCARD"])test(operation+" lock never implies stale or active",t=>{
 const f=fixture(t);f.reserve();const lock=acquire(f.db,f.pkg.manifest.package_id,operation);
 f.db.exec("UPDATE package_operation_locks SET acquired_at='1900-01-01'");
 const r=inspect(f);assert.equal(r.operation,operation);assert.equal(r.lock_status,"LOCK_PRESENT");assert.equal(r.process_state,"UNKNOWN");assert.equal(r.recommended_handling,"MANUAL_REVIEW");
 assert(!JSON.stringify(r).includes(lock.owner_token));assert(!JSON.stringify(r).includes("owner_token"));
});
function partial(t){const f=fixture(t);failAudit(f);capture(()=>f.pilot.importArchive(f.pkg.archive));return f;}
test("partial Case documents and archive evidence",t=>{
 const f=partial(t),r=inspect(f);assert.equal(r.evidence_status,"PENDING_PARTIAL");assert.equal(r.case_origin,"MATCH");assert(r.document_count>0);assert(r.registered_files.every(x=>x.file==="PRESENT"));assert.equal(r.archive,"PRESENT");
});
test("foreign Case origin is a conflict",t=>{
 const f=partial(t);f.db.prepare("UPDATE cases SET case_json=? WHERE id=?").run(JSON.stringify({submission_origin:{package_id:"OTHER"}}),f.recovery().reserved_case_id);
 assert.equal(inspect(f).case_origin,"MISMATCH");assert.equal(inspect(f).evidence_status,"CONFLICT");
});
test("missing registered document and orphan directory are not empty",t=>{
 const f=partial(t);const doc=f.db.prepare("SELECT relative_path FROM documents WHERE case_id=? LIMIT 1").get(f.recovery().reserved_case_id);
 fs.unlinkSync(join(f.paths.base,doc.relative_path));assert.equal(inspect(f).evidence_status,"REGISTERED_FILE_MISSING");
});
test("orphan directory and archive-only residue remain visible",t=>{
 const f=fixture(t);f.reserve();fs.mkdirSync(join(f.paths.documents,f.recovery().reserved_case_id));
 assert.equal(inspect(f).document_directory,"PRESENT");assert.equal(inspect(f).evidence_status,"UNSAFE_TO_CLEAN");
 fs.writeFileSync(join(f.paths.base,"packages",f.pkg.manifest.package_id+".bdzip"),"synthetic");assert.equal(inspect(f).archive,"PRESENT");
});
test("completed and historical formal records are not interrupted",t=>{
 const f=fixture(t);f.pilot.importArchive(f.pkg.archive);assert.equal(inspect(f).evidence_status,"COMPLETE");
 f.db.exec("DELETE FROM import_recovery");const r=inspect(f);assert.equal(r.evidence_status,"HISTORICAL_SUCCESS_RECORD");assert.equal(r.formal_import_present,true);assert.equal(r.recovery_status,"ABSENT");
});
test("database read failure becomes unknown, not absent",t=>{
 const f=fixture(t);const prepare=f.db.prepare;f.db.prepare=()=>{throw new Error("private path");};const r=inspect(f);f.db.prepare=prepare;
 assert.equal(r.lock_present,"UNKNOWN");assert.equal(r.evidence_status,"DATABASE_UNKNOWN");assert(!JSON.stringify(r).includes("private"));
});
test("disk access error is UNKNOWN",t=>{
 const f=partial(t);patchFs(t,"lstatSync",real=>(path,...args)=>{if(path===f.paths.documents)throw new Error("secret");return real(path,...args);});
 assert.equal(inspect(f).document_directory,"UNKNOWN");assert.equal(inspect(f).evidence_status,"DISK_UNKNOWN");
});
test("inspection preserves database and file content, emits no logs or tokens",t=>{
 const f=partial(t);const lock=acquire(f.db,f.pkg.manifest.package_id,"DISCARD");
 const snapshot=()=>{const files=[];const walk=path=>{for(const e of fs.readdirSync(path,{withFileTypes:true})){const full=join(path,e.name);if(e.isDirectory())walk(full);else if(!full.endsWith("-shm"))files.push([full,createHash("sha256").update(fs.readFileSync(full)).digest("hex"),fs.statSync(full).mtimeMs]);}};walk(f.paths.base);
 const rows=f.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(({name})=>[name,f.db.prepare('SELECT * FROM "'+name.replaceAll('"','""')+'"').all()]);return JSON.stringify({rows,files});};
 const before=snapshot(),logs=[],orig=console.error;console.error=(...args)=>logs.push(args);let r;try{r=inspect(f);}finally{console.error=orig;}
 assert.equal(snapshot(),before);assert.deepEqual(logs,[]);assert(!JSON.stringify(r).includes(lock.owner_token));
});

test("formal record missing Inbox requires manual conflict review",t=>{
 const f=fixture(t);f.pilot.importArchive(f.pkg.archive);f.db.exec("DELETE FROM inbox_tasks");
 assert.equal(inspect(f).evidence_status,"CONFLICT");assert.equal(inspect(f).recommended_handling,"MANUAL_REVIEW");
 f.db.exec("DELETE FROM import_recovery");assert.equal(inspect(f).evidence_status,"CONFLICT");
});
