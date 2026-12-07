import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../local-server/database.mjs";
import { acquirePackageOperationLock as acquire, releasePackageOperationLock as release } from "../local-server/package-operation-locks.mjs";
function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),"brokerdesk-lock-")),path=join(root,"test.db"),db=openDatabase(path);
  t.after(()=>{if(db.isOpen)db.close();rmSync(root,{recursive:true,force:true});});return {db,path};
}
test("acquire, conflict, independent package, wrong token, release and reacquire",t=>{
  const {db}=fixture(t),a=acquire(db,"A","IMPORT"),b=acquire(db,"B","RETRY");
  assert.equal(db.isTransaction,false);assert.throws(()=>acquire(db,"A","DISCARD"));
  assert.throws(()=>release(db,"A",b.owner_token));assert.equal(db.prepare("SELECT count(*) n FROM package_operation_locks").get().n,2);
  assert.equal(release(db,"A",a.owner_token).released,true);assert.notEqual(acquire(db,"A","DISCARD").owner_token,a.owner_token);
});
for(const action of ["acquire","release"])for(const after of [false,true])test(action+" COMMIT fault "+(after?"after":"before"),t=>{
  const {db}=fixture(t),lock=action==="release"?acquire(db,"A","IMPORT"):null,exec=db.exec.bind(db),original=new Error("synthetic commit");
  db.exec=sql=>{if(sql==="COMMIT"){if(after)exec(sql);throw original;}return exec(sql);};
  assert.throws(()=>action==="acquire"?acquire(db,"A","IMPORT"):release(db,"A",lock.owner_token),e=>{
    assert.equal(e.cause,original);assert.equal(e.diagnostic.commit_outcome,"UNKNOWN");return true;
  });
  db.exec=exec;assert.equal(db.isTransaction,false);
  assert.equal(db.prepare("SELECT count(*) n FROM package_operation_locks").get().n,action==="acquire"?Number(after):Number(!after));
});
test("rollback failure and prior business failure remain separately traceable",t=>{
  const {db}=fixture(t),lock=acquire(db,"A","IMPORT"),exec=db.exec.bind(db),prior=new Error("business"),rb=new Error("rollback");
  db.exec=sql=>{if(sql==="ROLLBACK")throw rb;return exec(sql);};
  assert.throws(()=>release(db,"A","wrong",prior),e=>{assert.match(e.cause.message,/OWNER_MISMATCH/);assert.equal(e.rollbackError,rb);assert.equal(e.originalError,prior);return true;});
  db.exec=exec;exec("ROLLBACK");assert.equal(release(db,"A",lock.owner_token).released,true);
});
test("closed connection, nested transaction and SQLITE_BUSY refuse authorization",t=>{
  const {db,path}=fixture(t);db.exec("BEGIN IMMEDIATE");assert.throws(()=>acquire(db,"A","IMPORT"));assert.equal(db.isTransaction,true);
  const other=new DatabaseSync(path);try{assert.throws(()=>acquire(other,"A","IMPORT"));}finally{other.close();}
  db.exec("ROLLBACK");db.close();assert.throws(()=>acquire(db,"A","IMPORT"));assert.throws(()=>release(db,"A","wrong"));
});
test("upgrade preserves existing data/schema and repeated init preserves lock",t=>{
  const {db,path}=fixture(t);db.exec("DROP TABLE package_operation_locks");
  db.prepare("INSERT INTO import_recovery VALUES(?,?,?,?,?,?)").run("A","hash","CASE","pending","s","s");
  const before=db.prepare("SELECT * FROM import_recovery").all();
  const schema=db.prepare("SELECT name,sql FROM sqlite_master WHERE name IN ('import_recovery','imported_packages','inbox_tasks') ORDER BY name").all();db.close();
  let next=openDatabase(path);assert.deepEqual(next.prepare("SELECT * FROM import_recovery").all(),before);
  assert.deepEqual(next.prepare("SELECT name,sql FROM sqlite_master WHERE name IN ('import_recovery','imported_packages','inbox_tasks') ORDER BY name").all(),schema);
  const lock=acquire(next,"A","IMPORT");next.close();next=openDatabase(path);
  assert.equal(next.prepare("SELECT owner_token FROM package_operation_locks").get().owner_token,lock.owner_token);next.close();
});
test("DDL rejects NULLs, duplicate token and illegal operation",t=>{
  const {db}=fixture(t);acquire(db,"A","IMPORT");const token=db.prepare("SELECT owner_token FROM package_operation_locks").get().owner_token;
  const insert=db.prepare("INSERT INTO package_operation_locks VALUES(?,?,?,?)");
  assert.throws(()=>insert.run("B",token,"IMPORT","s"));assert.throws(()=>insert.run("B","x","INVALID","s"));
  for(let i=0;i<4;i++){const values=["B","x","IMPORT","s"];values[i]=null;assert.throws(()=>insert.run(...values));}
});
test("two independent Node processes compete; abrupt winner exit leaves durable lock",async t=>{
  const {db,path}=fixture(t);
  const moduleUrl=new URL("../local-server/package-operation-locks.mjs",import.meta.url).href;
  const code=`import {DatabaseSync} from 'node:sqlite';import {acquirePackageOperationLock as acquire} from ${JSON.stringify(moduleUrl)};
    const db=new DatabaseSync(process.argv[1]);process.send('ready');process.on('message',()=>{try{acquire(db,'RACE','IMPORT');process.send('won',()=>process.exit(7));}catch{process.send('lost',()=>process.exit(0));}});`;
  const children=[0,1].map(()=>spawn(process.execPath,["--input-type=module","-e",code,path],{stdio:["ignore","ignore","ignore","ipc"]}));
  t.after(()=>children.forEach(c=>{if(c.exitCode===null)c.kill();}));
  const results=children.map(c=>new Promise((resolve,reject)=>{let result;c.on("error",reject);c.on("message",m=>{if(m!=="ready")result=m;});c.on("exit",code=>resolve({result,code}));}));
  await Promise.all(children.map(c=>new Promise((resolve,reject)=>{c.on("error",reject);c.on("message",m=>{if(m==="ready")resolve();});})));
  children.forEach(c=>c.send("go"));const outcomes=await Promise.all(results);
  assert.equal(outcomes.filter(x=>x.result==="won"&&x.code===7).length,1);assert.equal(outcomes.filter(x=>x.result==="lost").length,1);
  assert.equal(db.prepare("SELECT count(*) n FROM package_operation_locks WHERE package_id='RACE'").get().n,1);
  assert.throws(()=>acquire(db,"RACE","RETRY"));
});
