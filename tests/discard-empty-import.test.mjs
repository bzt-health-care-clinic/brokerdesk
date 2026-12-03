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

const confirm={confirmed:true,acknowledge_untracked_files:true,actor:"AUDITOR-1"};
const discard=f=>f.pilot.discardEmptyInterruptedImport(f.pkg.manifest.package_id,f.recovery()?.manifest_sha256 || f.pilot.validateArchive(f.pkg.archive).manifestHash,confirm);
const audits=f=>f.db.prepare("SELECT * FROM audit_events WHERE action='PACKAGE_EMPTY_IMPORT_DISCARDED'").all();
test("empty discard keeps audit, other reservation and untracked bytes",t=>{
 const f=fixture(t);f.reserve();f.db.prepare("INSERT INTO import_recovery VALUES(?,?,?,?,?,?)").run("OTHER","sha","OTHERCASE","pending","s","s");
 const temp=join(f.paths.temp,"untracked.upload");fs.writeFileSync(temp,"untracked");const reserved=f.recovery().reserved_case_id;
 assert.equal(discard(f).discarded,true);assert.equal(f.recovery(),undefined);assert.equal(audits(f).length,1);
 const detail=JSON.parse(audits(f)[0].details_json);assert.equal(detail.reserved_case_id,reserved);assert.equal(detail.operation,"DISCARD");assert.deepEqual(detail.confirmation,{confirmed:true,acknowledge_untracked_files:true});
 assert.equal(fs.readFileSync(temp,"utf8"),"untracked");assert.equal(f.db.prepare("SELECT count(*) n FROM import_recovery").get().n,1);assert.equal(lockCount(f),0);
});
test("confirmation, Package and SHA mismatch rejected",t=>{
 const f=fixture(t);f.reserve();const hash=f.recovery().manifest_sha256;
 assert.throws(()=>f.pilot.discardEmptyInterruptedImport(f.pkg.manifest.package_id,hash));
 assert.throws(()=>f.pilot.discardEmptyInterruptedImport("OTHER","0".repeat(64),confirm));
 assert.throws(()=>f.pilot.discardEmptyInterruptedImport(f.pkg.manifest.package_id,"0".repeat(64),confirm));assert(f.recovery());assert.equal(audits(f).length,0);
});
test("partial and foreign ownership preserve Case documents and archive",t=>{
 const f=fixture(t);failAudit(f);capture(()=>f.pilot.importArchive(f.pkg.archive));const before=f.counts();
 assert.throws(()=>discard(f));assert.deepEqual(f.counts(),before);assert.equal(f.pilot.listInterruptedImports()[0].archive,"PRESENT");
 f.db.prepare("UPDATE cases SET case_json=? WHERE id=?").run(JSON.stringify({submission_origin:{package_id:"OTHER"}}),f.recovery().reserved_case_id);
 assert.throws(()=>discard(f));assert.deepEqual(f.counts(),before);
});
test("formal and historical success cannot be discarded",t=>{
 const f=fixture(t);f.pilot.importArchive(f.pkg.archive);assert.throws(()=>discard(f));f.db.exec("DELETE FROM import_recovery");assert.throws(()=>discard(f));assert.equal(audits(f).length,0);
});
test("UNKNOWN disk refuses discard",t=>{
 const f=fixture(t);f.reserve();patchFs(t,"lstatSync",real=>(path,...args)=>{if(path===f.paths.documents)throw new Error("private path");return real(path,...args);});
 const e=capture(()=>discard(f));assert(f.recovery());assert(!e.message.includes("private"));
});
test("audit failure rolls deletion back",t=>{
 const f=fixture(t);f.reserve();f.db.exec("CREATE TRIGGER reject_discard BEFORE INSERT ON audit_events WHEN NEW.action='PACKAGE_EMPTY_IMPORT_DISCARDED' BEGIN SELECT RAISE(ABORT,'audit fault'); END");
 const e=capture(()=>discard(f));assert.match(e.cause.message,/audit fault/);assert(f.recovery());assert.equal(audits(f).length,0);assert.equal(lockCount(f),0);
});
for(const after of [false,true])test("discard COMMIT fault "+after,t=>{
 const f=fixture(t);f.reserve();const exec=f.db.exec.bind(f.db);let hit=false;
 f.db.exec=sql=>{if(sql==="COMMIT"&&!f.recovery()&&!hit){hit=true;if(after)exec(sql);throw new Error("commit fault");}return exec(sql);};
 const e=capture(()=>discard(f));assert.equal(e.code,"DISCARD_UNCONFIRMED");assert.equal(e.diagnostic.commit_outcome,"UNKNOWN");assert.equal(Boolean(f.recovery()),!after);assert.equal(audits(f).length,after?1:0);
});
test("rollback failure retains original audit failure and lock",t=>{
 const f=fixture(t);f.reserve();const exec=f.db.exec.bind(f.db);f.pilot.auditAs=()=>{throw new Error("audit original");};
 f.db.exec=sql=>{if(sql==="ROLLBACK")throw new Error("rollback fault");return exec(sql);};const e=capture(()=>discard(f));
 assert.match(e.cause.message,/audit original/);assert.equal(e.diagnostic.rollback.status,"FAILED");assert.equal(e.lockReleaseError.code,"PACKAGE_LOCK_RETAINED");f.db.exec=exec;exec("ROLLBACK");assert(f.recovery());assert.equal(lockCount(f),1);
});
test("release failure preserves separate business failure",t=>{
 const f=fixture(t);f.reserve();f.pilot.auditAs=()=>{throw new Error("business original");};const exec=f.db.exec.bind(f.db);
 f.db.exec=sql=>{if(sql==="COMMIT"&&lockCount(f)===0)throw new Error("release fault");return exec(sql);};const e=capture(()=>discard(f));
 assert.match(e.cause.message,/business original/);assert.equal(e.lockReleaseError.code,"PACKAGE_LOCK_RELEASE_FAILED");assert(f.recovery());
});
test("committed discard then failed release never returns success",t=>{
 const f=fixture(t);f.reserve();const exec=f.db.exec.bind(f.db);
 f.db.exec=sql=>{if(sql==="COMMIT"&&lockCount(f)===0)throw new Error("release fault");return exec(sql);};
 assert.throws(()=>discard(f),e=>e.code==="PACKAGE_LOCK_RELEASE_FAILED");assert.equal(f.recovery(),undefined);assert.equal(audits(f).length,1);assert.equal(lockCount(f),1);
});
for(const operation of ["IMPORT","RETRY","DISCARD"])test("live independent process holds "+operation+" lock",async t=>{
 const f=fixture(t);f.reserve();const url=new URL("../local-server/package-operation-locks.mjs",import.meta.url).href;
 const code=`import {DatabaseSync} from 'node:sqlite';import {acquirePackageOperationLock as a} from ${JSON.stringify(url)};const db=new DatabaseSync(process.argv[1]);a(db,process.argv[2],process.argv[3]);process.send('held');setInterval(()=>{},1000);`;
 const child=spawn(process.execPath,["--input-type=module","-e",code,f.paths.database,f.pkg.manifest.package_id,operation],{stdio:["ignore","ignore","ignore","ipc"]});
 t.after(()=>{if(child.exitCode===null)child.kill();});
 await new Promise((resolve,reject)=>{const timer=setTimeout(()=>done(new Error("timeout")),15000);const onError=e=>done(e),onExit=()=>done(new Error("early exit")),onMessage=m=>{if(m==="held")done();};function done(e){clearTimeout(timer);child.off("error",onError);child.off("exit",onExit);child.off("message",onMessage);e?reject(e):resolve();}child.on("error",onError);child.on("exit",onExit);child.on("message",onMessage);});
 assert.throws(()=>discard(f),e=>e.code==="PACKAGE_LOCK_ACQUIRE_FAILED");assert(f.recovery());assert.equal(audits(f).length,0);
 // Wait for process termination before the fixture removes its synthetic database.
 await new Promise(resolve=>{child.once("exit",resolve);child.kill();});
});
