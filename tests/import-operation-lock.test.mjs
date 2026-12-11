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
test("success, duplicate, pending conflict release the IMPORT lock",t=>{
 const f=fixture(t);assert.equal(f.pilot.importArchive(f.pkg.archive).imported,true);assert.equal(lockCount(f),0);
 assert.equal(f.pilot.importArchive(f.pkg.archive).duplicate,true);assert.equal(lockCount(f),0);
 f.db.exec("UPDATE import_recovery SET import_status='pending'");const before=f.counts();
 assert.throws(()=>f.pilot.importArchive(f.pkg.archive));assert.equal(lockCount(f),0);assert.deepEqual(f.counts(),before);
});
for(const after of [false,true])test("release COMMIT failure "+after,t=>{
 const f=fixture(t),exec=f.db.exec.bind(f.db);
 f.db.exec=sql=>{if(sql==="COMMIT"&&f.recovery()?.import_status==="complete"&&lockCount(f)===0){if(after)exec(sql);throw new Error("release fault");}return exec(sql);};
 assert.throws(()=>f.pilot.importArchive(f.pkg.archive),e=>e.code==="PACKAGE_LOCK_RELEASE_FAILED");
 assert.equal(f.recovery().import_status,"complete");assert(f.repo.getCase(f.recovery().reserved_case_id));assert.equal(lockCount(f),after?0:1);
});
test("business and release exceptions remain separately accessible",t=>{
 const f=fixture(t),original=failAudit(f),exec=f.db.exec.bind(f.db);
 f.db.exec=sql=>{if(sql==="COMMIT"&&f.recovery()&&lockCount(f)===0)throw new Error("release fault");return exec(sql);};
 const e=capture(()=>f.pilot.importArchive(f.pkg.archive));assert.equal(e.cause,original);assert.equal(e.lockReleaseError.code,"PACKAGE_LOCK_RELEASE_FAILED");assert.equal(lockCount(f),1);
});
test("ACTIVE connection retains lock after rollback failure",t=>{
 const f=fixture(t);failAudit(f);const exec=f.db.exec.bind(f.db);
 f.db.exec=sql=>{if(sql==="ROLLBACK")throw new Error("rollback fault");return exec(sql);};
 const e=capture(()=>f.pilot.importArchive(f.pkg.archive));assert.equal(e.lockReleaseError.code,"PACKAGE_LOCK_RETAINED");
 f.db.exec=exec;exec("ROLLBACK");assert.equal(lockCount(f),1);
});
test("independent processes: holder blocks real import, release allows import, stale and other package locks",async t=>{
 const f=fixture(t),archive=join(f.paths.temp,"fixture.bdzip");fs.writeFileSync(archive,f.pkg.archive);
 const url=name=>new URL("../local-server/"+name,import.meta.url).href;
 const holderCode=`import {DatabaseSync} from 'node:sqlite';import {acquirePackageOperationLock as a,releasePackageOperationLock as r} from ${JSON.stringify(url("package-operation-locks.mjs"))};
 const db=new DatabaseSync(process.argv[1]);const lock=a(db,process.argv[2],'IMPORT');process.send('held');process.on('message',()=>{r(db,lock.package_id,lock.owner_token);process.send('released',()=>process.exit(0));});`;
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
 const paths=resolveDataPaths({BROKERDESK_DATA_DIR:process.argv[1]}),db=openDatabase(paths.database),p=new SubmissionPilotService(db,paths,new LocalRepositories(db,paths));try{console.log(JSON.stringify(p.importArchive(readFileSync(process.argv[2]))));}catch(e){console.log(JSON.stringify({code:e.code}));}finally{db.close();}`;
 const run=()=>{const r=spawnSync(process.execPath,["--experimental-transform-types","--input-type=module","-e",importCode,f.paths.base,archive],{encoding:"utf8",timeout:20000});assert.ifError(r.error);assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout.trim());};
 const before=f.counts();assert.equal(run().code,"PACKAGE_LOCK_ACQUIRE_FAILED");assert.deepEqual(f.counts(),before);assert(!f.recovery());
 const released=wait('released');child.send('release');await released;
 acquire(f.db,"OTHER","IMPORT");assert.equal(run().imported,true);assert.equal(lockCount(f),1);
 acquire(f.db,f.pkg.manifest.package_id,"IMPORT");assert.equal(run().code,"PACKAGE_LOCK_ACQUIRE_FAILED");assert.equal(lockCount(f),2);
});
