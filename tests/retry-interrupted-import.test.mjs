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

import { spawn, spawnSync } from "node:child_process";
import { acquirePackageOperationLock as acquire } from "../local-server/package-operation-locks.mjs";
const lockCount=f=>f.db.prepare("SELECT count(*) n FROM package_operation_locks").get().n;

test("empty retry reuses reservation and completes consistent records; untracked temp untouched",t=>{
 const f=fixture(t);f.reserve();const id=f.recovery().reserved_case_id;
 const temp=join(f.paths.temp,"unrelated.upload");fs.writeFileSync(temp,"synthetic untracked");
 const r=f.pilot.retryInterruptedImport(f.pkg.archive);assert.equal(r.case_id,id);assert.equal(r.imported,true);
 assert.equal(f.recovery().import_status,"complete");assert.equal(f.counts()[0],2);assert.equal(lockCount(f),0);
 assert.equal(f.db.prepare("SELECT imported_case_id FROM imported_packages").get().imported_case_id,id);
 assert.equal(f.db.prepare("SELECT package_id FROM inbox_tasks").get().package_id,f.pkg.manifest.package_id);
 assert.equal(f.db.prepare("SELECT count(*) n FROM audit_events WHERE action='PACKAGE_IMPORTED' AND case_id=?").get(id).n,1);
 assert.equal(fs.readFileSync(temp,"utf8"),"synthetic untracked");
});
test("missing recovery, wrong SHA, different package and complete reject retry",t=>{
 const f=fixture(t);assert.throws(()=>f.pilot.retryInterruptedImport(f.pkg.archive));f.reserve("wrong");
 assert.throws(()=>f.pilot.retryInterruptedImport(f.pkg.archive));
 const other=f.pilot.exportCase(f.pkg.manifest.source_case_id,{id:"PILOT-BROKER-1",name:"Synthetic"});
 assert.throws(()=>f.pilot.retryInterruptedImport(other.archive));
 f.db.exec("UPDATE import_recovery SET import_status='complete'");assert.throws(()=>f.pilot.retryInterruptedImport(f.pkg.archive));assert.equal(lockCount(f),0);
});
test("partial, ownership conflict, normal and legacy completed imports reject retry",t=>{
 const f=fixture(t);f.reserve();failAudit(f);assert.throws(()=>f.pilot.retryInterruptedImport(f.pkg.archive));
 const before=f.counts();assert.throws(()=>f.pilot.retryInterruptedImport(f.pkg.archive));assert.deepEqual(f.counts(),before);
 f.db.prepare("UPDATE cases SET case_json=? WHERE id=?").run(JSON.stringify({submission_origin:{package_id:"OTHER"}}),f.recovery().reserved_case_id);
 assert.throws(()=>f.pilot.retryInterruptedImport(f.pkg.archive));assert.deepEqual(f.counts(),before);
});
test("completed and historical successes cannot be retried",t=>{
 const f=fixture(t);f.pilot.importArchive(f.pkg.archive);assert.throws(()=>f.pilot.retryInterruptedImport(f.pkg.archive));
 f.db.exec("DELETE FROM import_recovery");assert.throws(()=>f.pilot.retryInterruptedImport(f.pkg.archive));
});
test("retry final failure preserves pending and resources",t=>{
 const f=fixture(t);f.reserve();const original=failAudit(f);const e=capture(()=>f.pilot.retryInterruptedImport(f.pkg.archive));
 assert.equal(e.cause,original);assert.equal(f.recovery().import_status,"pending");assert.equal(lockCount(f),0);
 const recovery=f.recovery(),id=recovery.reserved_case_id;
 assert.equal(f.repo.getCase(id),null,"Pending import must stay unavailable through ordinary opening");
 assert(!f.repo.listCases().some(row=>row.id===id));
 const retained=f.db.prepare("SELECT case_json,deleted_at FROM cases WHERE id=?").get(id);
 assert(retained,"Reserved Case remains in internal storage for recovery");
 assert.equal(retained.deleted_at,null);
 assert.equal(JSON.parse(retained.case_json).submission_origin.package_id,f.pkg.manifest.package_id);
 assert.equal(recovery.package_id,f.pkg.manifest.package_id);
 const snapshot=f.pilot.recoverySnapshot(f.pkg.manifest.package_id)[0];
 assert.equal(snapshot.import_status,"pending");assert.equal(snapshot.case_present,true);
 assert.equal(f.pilot.listInterruptedImports()[0].archive,"PRESENT");
 const archive=join(f.paths.base,"packages",f.pkg.manifest.package_id+".bdzip");
 assert(existsSync(archive));
 assert.equal(createHash("sha256").update(fs.readFileSync(archive)).digest("hex"),
   createHash("sha256").update(f.pkg.archive).digest("hex"));
 assert.equal(f.db.prepare("SELECT count(*) n FROM inbox_tasks").get().n,0);
 assert.equal(f.db.prepare("SELECT count(*) n FROM audit_events WHERE action='PACKAGE_IMPORTED'").get().n,0);
 assert.equal(f.db.prepare("SELECT count(*) n FROM imported_packages").get().n,0);
});
test("retry success then release failure retains completed resources",t=>{
 const f=fixture(t);f.reserve();const exec=f.db.exec.bind(f.db);
 f.db.exec=sql=>{if(sql==="COMMIT"&&f.recovery()?.import_status==="complete"&&lockCount(f)===0)throw new Error("release");return exec(sql);};
 assert.throws(()=>f.pilot.retryInterruptedImport(f.pkg.archive),e=>e.code==="PACKAGE_LOCK_RELEASE_FAILED");
 assert.equal(f.recovery().import_status,"complete");assert.equal(lockCount(f),1);assert(f.repo.getCase(f.recovery().reserved_case_id));
});
test("independent processes: holder blocks real import, release allows import, stale and other package locks",async t=>{
 const f=fixture(t);f.reserve();const archive=join(f.paths.temp,"fixture.bdzip");fs.writeFileSync(archive,f.pkg.archive);
 const url=name=>new URL("../local-server/"+name,import.meta.url).href;
 const holderCode=`import {DatabaseSync} from 'node:sqlite';import {acquirePackageOperationLock as a,releasePackageOperationLock as r} from ${JSON.stringify(url("package-operation-locks.mjs"))};
 const db=new DatabaseSync(process.argv[1]);const lock=a(db,process.argv[2],'RETRY');process.send('held');process.on('message',()=>{r(db,lock.package_id,lock.owner_token);process.send('released',()=>process.exit(0));});`;
 const child=spawn(process.execPath,["--input-type=module","-e",holderCode,f.paths.database,f.pkg.manifest.package_id],{stdio:["ignore","ignore","pipe","ipc"]});
 t.after(()=>{if(child.exitCode===null)child.kill();});
 const wait=expected=>new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>finish(new Error("child timeout")),15000);
   const message=m=>{if(m===expected)finish();},error=e=>finish(e),exit=()=>finish(new Error("early child exit"));
   function finish(e){clearTimeout(timer);child.off('message',message);child.off('error',error);child.off('exit',exit);e?reject(e):resolve();}
   child.on('message',message);child.on('error',error);child.on('exit',exit);
 });
 await wait('held');
 const importCode=`import {readFileSync} from 'node:fs';import {openDatabase} from ${JSON.stringify(url("database.mjs"))};import {resolveDataPaths} from ${JSON.stringify(url("paths.mjs"))};import {LocalRepositories} from ${JSON.stringify(url("repositories.mjs"))};import {SubmissionPilotService} from ${JSON.stringify(url("submission-service.mjs"))};
 const paths=resolveDataPaths({BROKERDESK_DATA_DIR:process.argv[1]}),db=openDatabase(paths.database),p=new SubmissionPilotService(db,paths,new LocalRepositories(db,paths));try{console.log(JSON.stringify(p[process.argv[3]](readFileSync(process.argv[2]))));}catch(e){console.log(JSON.stringify({code:e.code}));}finally{db.close();}`;
 const run=(method="retryInterruptedImport")=>{const r=spawnSync(process.execPath,["--experimental-transform-types","--input-type=module","-e",importCode,f.paths.base,archive,method],{encoding:"utf8",timeout:20000});assert.ifError(r.error);assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout.trim());};
 const before=f.counts();assert.equal(run().code,"PACKAGE_LOCK_ACQUIRE_FAILED");assert.deepEqual(f.counts(),before);assert.equal(f.recovery().import_status,"pending");assert.equal(run("importArchive").code,"PACKAGE_LOCK_ACQUIRE_FAILED");
 const released=wait('released');child.send('release');await released;
 acquire(f.db,"OTHER","IMPORT");assert.equal(run().imported,true);assert.equal(lockCount(f),1);
 acquire(f.db,f.pkg.manifest.package_id,"IMPORT");assert.equal(run().code,"PACKAGE_LOCK_ACQUIRE_FAILED");assert.equal(lockCount(f),2);
});

test("retry retains lock when rollback succeeded physically but threw",t=>{
 const f=fixture(t);f.reserve();failAudit(f);const exec=f.db.exec.bind(f.db);
 f.db.exec=sql=>{const result=exec(sql);if(sql==="ROLLBACK")throw new Error("rollback acknowledgement");return result;};
 const e=capture(()=>f.pilot.retryInterruptedImport(f.pkg.archive));
 assert.equal(f.db.isTransaction,false);assert.equal(e.importFailure.rollback.status,"FAILED");
 assert.equal(e.lockReleaseError.code,"PACKAGE_LOCK_RETAINED");assert.equal(lockCount(f),1);
});
