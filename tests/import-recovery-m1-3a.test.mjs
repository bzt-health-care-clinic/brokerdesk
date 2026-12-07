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
test("rollback succeeds and retains original exception without leaking its message",t=>{
  const f=fixture(t), original=failAudit(f);
  const error=capture(()=>f.pilot.importArchive(f.pkg.archive));
  assert.equal(error.cause,original);
  assert.equal(error.importFailure.rollback.status,"SUCCESS");
  assert.equal(f.db.isTransaction,false);
  assert.equal(error.importFailure.cleanup.case_documents,"NOT_EXECUTED");
  assert(!JSON.stringify(error.importFailure).includes("secret"));
  assert(!error.message.includes("secret"));
  assert.equal(f.recovery().import_status,"pending");
});
test("rollback failure preserves both failure categories and forbids cleanup",t=>{
  const f=fixture(t), original=failAudit(f), exec=f.db.exec.bind(f.db);
  f.db.exec=sql=>{if(sql==="ROLLBACK")throw new Error("synthetic rollback");return exec(sql);};
  let deletes=0;f.repo.deleteCase=()=>{deletes++;};
  const error=capture(()=>f.pilot.importArchive(f.pkg.archive));
  assert.equal(error.cause,original);assert.equal(error.importFailure.rollback.status,"FAILED");
  assert.equal(error.importFailure.rollback.connection,"ACTIVE");assert.equal(deletes,0);
  assert.deepEqual(Object.values(error.importFailure.cleanup),["NOT_EXECUTED","NOT_EXECUTED","NOT_EXECUTED"]);
  f.db.exec=exec;exec("ROLLBACK");
  assert.equal(f.recovery().import_status,"pending");
});
test("potential Case cleanup failure is avoided by preserving resources",t=>{
  const f=fixture(t);failAudit(f);f.repo.deleteCase=()=>{throw new Error("cleanup");};
  const error=capture(()=>f.pilot.importArchive(f.pkg.archive));
  assert.equal(error.importFailure.cleanup.case_documents,"NOT_EXECUTED");
  const row=f.pilot.listInterruptedImports()[0];
  assert.equal(row.status,"PENDING_PARTIAL");assert(row.case_present);assert(row.document_count>0);
});
test("file deletion is never attempted or reported as successful",t=>{
  const f=fixture(t);failAudit(f);
  const target=join(f.paths.base,"packages",f.pkg.manifest.package_id+".bdzip");
  patchFs(t,"rmSync",original=>(path,...args)=>{
    if(path===target)throw Object.assign(new Error("private"),{code:"EACCES"});
    return original(path,...args);
  });
  const error=capture(()=>f.pilot.importArchive(f.pkg.archive));
  assert.equal(error.importFailure.cleanup.archive,"NOT_EXECUTED");
  assert.equal(f.pilot.listInterruptedImports()[0].archive,"PRESENT");
});
test("COMMIT throws before committing: rollback retains pending and resources",t=>{
  const f=fixture(t), exec=f.db.exec.bind(f.db);let commits=0;
  f.db.exec=sql=>{if(sql==="COMMIT" && f.recovery()?.import_status==="complete")throw new Error("commit failed");return exec(sql);};
  const error=capture(()=>f.pilot.importArchive(f.pkg.archive));
  assert.equal(error.importFailure.phase,"FINAL_COMMIT");
  assert.equal(error.importFailure.code,"IMPORT_PENDING_PRESERVED");
  assert.equal(error.importFailure.cleanup.case_documents,"NOT_EXECUTED");
  assert.equal(f.pilot.listInterruptedImports()[0].status,"PENDING_PARTIAL");
});
test("COMMIT actually succeeds then throws: verified success is preserved, not returned as success",t=>{
  const f=fixture(t), exec=f.db.exec.bind(f.db);let commits=0,deletes=0;
  f.db.exec=sql=>{const result=exec(sql);if(sql==="COMMIT" && f.recovery()?.import_status==="complete")throw new Error("lost acknowledgement");return result;};
  f.repo.deleteCase=()=>{deletes++;};
  const error=capture(()=>f.pilot.importArchive(f.pkg.archive));
  assert.equal(error.importFailure.code,"COMMIT_CONFIRMED_AFTER_ERROR");
  assert.equal(deletes,0);assert.equal(f.recovery().import_status,"complete");
  assert(f.repo.getCase(f.recovery().reserved_case_id));
  assert(fs.existsSync(join(f.paths.base,"packages",f.pkg.manifest.package_id+".bdzip")));
  assert.deepEqual(f.pilot.listInterruptedImports(),[]);
});
test("unreadable connection after COMMIT leaves all resources untouched",t=>{
  const f=fixture(t), exec=f.db.exec.bind(f.db);let commits=0,deletes=0;
  f.db.exec=sql=>{const result=exec(sql);if(sql==="COMMIT" && f.recovery()?.import_status==="complete"){f.db.close();throw new Error("connection lost");}return result;};
  f.repo.deleteCase=()=>{deletes++;};
  const error=capture(()=>f.pilot.importArchive(f.pkg.archive));
  assert.equal(error.importFailure.code,"IMPORT_STATE_UNCERTAIN");
  assert.equal(error.importFailure.rollback.connection,"UNAVAILABLE");assert.equal(deletes,0);
  assert(fs.existsSync(join(f.paths.base,"packages",f.pkg.manifest.package_id+".bdzip")));
  assert.equal(f.pilot.listInterruptedImports()[0].status,"UNSAFE_TO_CLEAN");
  f.db.open();
});
test("pending committed before Case failure remains PENDING_EMPTY",t=>{
  const f=fixture(t);f.repo.upsertCase=()=>{throw new Error("before Case");};
  capture(()=>f.pilot.importArchive(f.pkg.archive));
  assert.equal(f.pilot.listInterruptedImports()[0].status,"PENDING_EMPTY");
  assert.equal(f.pilot.listInterruptedImports()[0].temporary_files,"UNTRACKED");
  assert(fs.readdirSync(f.paths.temp).length>0);
});
test("pending archive alone is discovered",t=>{
  const f=fixture(t);f.reserve();
  fs.writeFileSync(join(f.paths.base,"packages",f.pkg.manifest.package_id+".bdzip"),"synthetic");
  const row=f.pilot.listInterruptedImports()[0];
  assert.equal(row.status,"PENDING_PARTIAL");assert.equal(row.archive,"PRESENT");
});
test("incomplete formal completion is reported",t=>{
  const f=fixture(t);f.reserve(undefined,"complete");
  assert.equal(f.pilot.listInterruptedImports()[0].status,"INCONSISTENT_COMPLETE");
});
test("foreign Case ownership actually enters failure handler without deletion",t=>{
  const f=fixture(t), upsert=f.repo.upsertCase.bind(f.repo);
  let deletes=0;f.repo.deleteCase=()=>{deletes++;throw new Error("must not delete");};
  f.repo.upsertCase=(...args)=>{
    const result=upsert(...args);
    f.db.prepare("UPDATE cases SET case_json=? WHERE id=?").run(
      JSON.stringify({submission_origin:{package_id:"other"}}),f.recovery().reserved_case_id);
    throw new Error("failure after ownership changed");
  };
  const error=capture(()=>f.pilot.importArchive(f.pkg.archive));
  assert.equal(error.importFailure.code,"IMPORT_STATE_UNCERTAIN");assert.equal(deletes,0);
  assert(f.db.prepare("SELECT 1 FROM cases WHERE id=?").get(f.recovery().reserved_case_id));
  assert.equal(f.repo.getCase(f.recovery().reserved_case_id),null);
  assert.equal(f.pilot.listInterruptedImports()[0].status,"UNSAFE_TO_CLEAN");
});
test("non ENOENT disk error becomes UNKNOWN and blocks cleanup",t=>{
  const f=fixture(t);failAudit(f);let deletes=0;f.repo.deleteCase=()=>{deletes++;};
  patchFs(t,"lstatSync",original=>(path,...args)=>{
    if(path===f.paths.documents)throw Object.assign(new Error("private path"),{code:"EACCES"});
    return original(path,...args);
  });
  const error=capture(()=>f.pilot.importArchive(f.pkg.archive));
  assert.equal(deletes,0);assert.equal(error.importFailure.code,"IMPORT_STATE_UNCERTAIN");
  const row=f.pilot.listInterruptedImports()[0];
  assert.equal(row.status,"UNSAFE_TO_CLEAN");assert.equal(row.document_directory,"UNKNOWN");
});
test("normal and legacy completed imports are omitted; diagnostics do not change database or files",t=>{
  const f=fixture(t);f.pilot.importArchive(f.pkg.archive);
  const snapshot=()=>{
    const files=[];
    const walk=path=>{for(const entry of fs.readdirSync(path,{withFileTypes:true})){
      const full=join(path,entry.name);if(entry.isDirectory())walk(full);
      else if(!full.endsWith("-shm")) files.push([full,createHash("sha256").update(fs.readFileSync(full)).digest("hex"),fs.statSync(full).mtimeMs]);
    }};
    walk(f.paths.base);
    const tables=f.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
    const rows=tables.map(({name})=>[name,f.db.prepare('SELECT * FROM "'+name.replaceAll('"','""')+'"').all()]);
    return JSON.stringify({rows,files});
  };
  const before=snapshot();assert.deepEqual(f.pilot.listInterruptedImports(),[]);assert.equal(snapshot(),before);
  f.db.exec("DELETE FROM import_recovery");assert.deepEqual(f.pilot.listInterruptedImports(),[]);
  f.reserve();const pendingBefore=snapshot();
  assert.equal(f.pilot.listInterruptedImports()[0].status,"UNSAFE_TO_CLEAN");
  assert.equal(snapshot(),pendingBefore);
});
test("cleanup code that would open a nested transaction is never called",t=>{
  const f=fixture(t);failAudit(f);let calls=0;
  f.repo.deleteCase=()=>{calls++;f.db.exec("BEGIN IMMEDIATE");throw new Error("cleanup failure");};
  const error=capture(()=>f.pilot.importArchive(f.pkg.archive));
  assert.equal(calls,0);assert.equal(f.db.isTransaction,false);
  assert.deepEqual(Object.values(error.importFailure.cleanup),["NOT_EXECUTED","NOT_EXECUTED","NOT_EXECUTED"]);
  assert.equal(f.recovery().import_status,"pending");
});
test("committed state cannot be read: no destructive cleanup",t=>{
  const f=fixture(t), exec=f.db.exec.bind(f.db), prepare=f.db.prepare.bind(f.db);
  let commits=0,deletes=0;
  f.db.exec=sql=>{const result=exec(sql);if(sql==="COMMIT" && f.recovery()?.import_status==="complete"){
    f.db.prepare=query=>{if(query.startsWith("SELECT r.*"))throw new Error("read failed");return prepare(query);};
    throw new Error("commit acknowledgement lost");
  }return result;};
  f.repo.deleteCase=()=>{deletes++;};
  const error=capture(()=>f.pilot.importArchive(f.pkg.archive));
  assert.equal(error.importFailure.code,"IMPORT_STATE_UNCERTAIN");assert.equal(deletes,0);
  f.db.prepare=prepare;
  assert.equal(f.recovery().import_status,"complete");
  assert(fs.existsSync(join(f.paths.base,"packages",f.pkg.manifest.package_id+".bdzip")));
});
test("logger failure preserves original exception and never claims persistence",t=>{
  const f=fixture(t), original=failAudit(f);
  const logger=console.error;
  console.error=()=>{throw new Error("log unavailable");};
  let error;
  try { error=capture(()=>f.pilot.importArchive(f.pkg.archive)); } finally {console.error=logger;}
  assert.equal(error.cause,original);assert.equal(error.importFailure.persisted,false);
  assert.equal(error.importFailure.cleanup_policy,"PRESERVE_RESOURCES");
});
test("state becomes completed after diagnostic snapshot: failure handler never deletes",t=>{
  const f=fixture(t);f.pilot.importArchive(f.pkg.archive);
  const formal=f.db.prepare("SELECT * FROM imported_packages").get();
  const inbox=f.db.prepare("SELECT * FROM inbox_tasks").get();
  f.db.exec("DELETE FROM imported_packages; UPDATE import_recovery SET import_status='pending'");
  const snapshot=f.pilot.recoverySnapshot.bind(f.pilot);
  let injected=false,deletes=0;
  f.repo.deleteCase=()=>{deletes++;throw new Error("must not delete");};
  f.pilot.recoverySnapshot=(...args)=>{
    const result=snapshot(...args);
    if(!injected){
      injected=true;
      f.db.exec("BEGIN IMMEDIATE");
      for(const [table,row] of [["imported_packages",formal],["inbox_tasks",inbox]]){
        const keys=Object.keys(row);
        f.db.prepare("INSERT INTO "+table+"("+keys.join(",")+") VALUES("+keys.map(()=>"?").join(",")+")").run(...Object.values(row));
      }
      f.db.exec("UPDATE import_recovery SET import_status='complete'; COMMIT");
    }
    return result;
  };
  const r=f.recovery();
  const error=f.pilot.handleImportFailure(new Error("synthetic race"),{
    packageId:r.package_id,caseId:r.reserved_case_id,manifestHash:r.manifest_sha256,commitAttempted:true
  });
  assert(injected);assert.equal(deletes,0);
  assert.equal(error.importFailure.cleanup_policy,"PRESERVE_RESOURCES");
  assert.equal(f.recovery().import_status,"complete");assert(f.repo.getCase(r.reserved_case_id));
  assert(fs.existsSync(join(f.paths.base,"packages",r.package_id+".bdzip")));
});
test("all COMPLETE metadata conflicts are rejected by diagnosis and duplicate import",t=>{
  const f=fixture(t);f.pilot.importArchive(f.pkg.archive);
  const formal=f.db.prepare("SELECT * FROM imported_packages").get();
  const conflicts={source_case_id:"different",revision:formal.revision+1,system:"policy-change",
    broker_id:"different",broker_name:"different",submitted_at:"different",manifest_sha256:"different"};
  for(const [field,value] of Object.entries(conflicts)){
    f.db.prepare("UPDATE imported_packages SET "+field+"=?").run(value);
    assert.equal(f.pilot.listInterruptedImports()[0].status,"INCONSISTENT_COMPLETE",field);
    assert.throws(()=>f.pilot.importArchive(f.pkg.archive),{status:409},field);
    f.db.prepare("UPDATE imported_packages SET "+field+"=?").run(formal[field]);
  }
  assert.deepEqual(f.pilot.listInterruptedImports(),[]);
  assert.equal(f.pilot.importArchive(f.pkg.archive).duplicate,true);
  f.db.exec("DELETE FROM inbox_tasks");
  assert.equal(f.pilot.listInterruptedImports()[0].status,"INCONSISTENT_COMPLETE");
  assert.throws(()=>f.pilot.importArchive(f.pkg.archive),{status:409});
});
