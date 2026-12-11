import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {createServer} from 'node:net';
import {readdirSync,readFileSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {inboxRetryFixture} from './helpers/inbox-retry.mjs';
import {acquirePackageOperationLock} from '../local-server/package-operation-locks.mjs';
import {retryInboxImport} from '../local-server/inbox-retry.mjs';

async function serve(f,mode='auditor') {
  const reservation=createServer();
  await new Promise((resolve,reject)=>{reservation.once('error',reject);reservation.listen(0,'127.0.0.1',resolve);});
  const port=reservation.address().port;
  await new Promise(resolve=>reservation.close(resolve));
  const child=spawn(process.execPath,['local-server/server.mjs'],{windowsHide:true,stdio:['ignore','pipe','pipe'],
    env:{...process.env,BROKERDESK_DATA_DIR:f.root,BROKERDESK_LOCAL_API_PORT:String(port),BROKERDESK_MODE:mode,
      BROKERDESK_REVIEWED_KEYIN_V04:'0'}});
  child.stdout.resume();let errors='';
  child.stderr.on('data',data=>{errors+=data;});
  const closed=new Promise(resolve=>child.once('close',resolve));
  f.stopServer=async()=>{
    if(child.exitCode===null) {
      if(process.platform==='win32')spawnSync('taskkill',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});
      else child.kill();
    }
    await closed;
  };
  const url='http://127.0.0.1:'+port;
  for(let attempt=0;attempt<100;attempt++) {
    if(child.exitCode!==null)throw Error('Synthetic server exited: '+errors);
    try {if((await fetch(url+'/health',{signal:AbortSignal.timeout(250)})).ok)return url;}catch{}
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  throw Error('Synthetic server startup timed out: '+errors);
}
function fixture(t) {
  const f=inboxRetryFixture();
  t.after(async()=>{await f.stopServer?.();f.close();});return f;
}
function rows(db) {
  return JSON.stringify(db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
    .map(({name})=>[name,db.prepare('SELECT * FROM "'+name.replaceAll('"','""')+'"').all()]));
}
function files(paths) {
  const all=[];
  function visit(path) {
    for(const entry of readdirSync(path,{withFileTypes:true})) {
      const child=join(path,entry.name);
      if(entry.isDirectory())visit(child);
      else all.push([child,statSync(child).mtimeMs,createHash('sha256').update(readFileSync(child)).digest('hex')]);
    }
  }
  for(const path of [paths.documents,paths.packages,paths.temp])visit(path);
  return JSON.stringify(all.sort());
}
function post(url,f,pkg=f.original) {
  return fetch(`${url}/inbox/interrupted-imports/${f.original.manifest.package_id}/retry?filename=${encodeURIComponent(pkg.filename)}`,
    {method:'POST',headers:{'content-type':'application/zip'},body:pkg.archive});
}
function caseCount(f){return f.db.prepare('SELECT count(*) AS n FROM cases').get().n;}

test('Auditor HTTP retries the original empty pending package once, refreshes Inbox and reuses its reserved Case',async t=>{
  const f=fixture(t),url=await serve(f),before=caseCount(f),id=f.original.manifest.package_id;
  const result=await post(url,f);
  assert.equal(result.status,201);const imported=await result.json();
  assert.equal(imported.imported,true);assert.equal(imported.duplicate,false);
  assert.equal(imported.case_id,f.reservedCaseId);assert.equal(imported.package_id,id);
  assert.equal(caseCount(f),before+1);
  assert.equal(f.db.prepare('SELECT import_status FROM import_recovery WHERE package_id=?').get(id).import_status,'complete');
  const recovery=await(await fetch(url+'/inbox/interrupted-imports')).json();
  assert(!recovery.some(row=>row.package_id===id));
  const inbox=await(await fetch(url+'/inbox?system=new-business')).json();
  assert.equal(inbox.length,2);assert.equal(inbox.filter(row=>row.package_id===id).length,1);
  const completedRows=rows(f.db),completedFiles=files(f.paths);
  const repeated=await post(url,f);assert.equal(repeated.status,409);
  assert.match((await repeated.json()).error,/already been imported/);
  assert.equal(rows(f.db),completedRows);assert.equal(files(f.paths),completedFiles);
  const duplicate=await fetch(url+'/submissions/import?filename='+encodeURIComponent(f.original.filename),
    {method:'POST',headers:{'content-type':'application/zip'},body:f.original.archive});
  assert.equal(duplicate.status,201);const existing=await duplicate.json();
  assert.equal(existing.duplicate,true);assert.equal(existing.case_id,f.reservedCaseId);
  assert.equal(caseCount(f),before+1);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM imported_packages WHERE package_id=?').get(id).n,1);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM package_operation_locks WHERE package_id=?').get(id).n,0);
});

test('choosing another ordinary valid package explains the mismatch and preserves every row, file and pending item',async t=>{
  const f=fixture(t),url=await serve(f),beforeRows=rows(f.db),beforeFiles=files(f.paths);
  assert.notEqual(f.wrong.manifest.package_id,f.original.manifest.package_id);
  const response=await post(url,f,f.wrong);assert.equal(response.status,409);
  assert.match((await response.json()).error,/Choose its original BDZIP package/);
  assert.equal(rows(f.db),beforeRows);assert.equal(files(f.paths),beforeFiles);
  const pending=await(await fetch(url+'/inbox/interrupted-imports')).json();
  assert.equal(pending.find(row=>row.package_id===f.original.manifest.package_id).handling,'RETRY_CANDIDATE');
});

test('backend rechecks an ordinary operation lock acquired after Inbox read and preserves the pending state',async t=>{
  const f=fixture(t),url=await serve(f),id=f.original.manifest.package_id;
  const pending=await(await fetch(url+'/inbox/interrupted-imports')).json();
  assert.equal(pending.find(row=>row.package_id===id).handling,'RETRY_CANDIDATE');
  acquirePackageOperationLock(f.db,id,'IMPORT');
  const beforeRows=rows(f.db),beforeFiles=files(f.paths);
  assert.equal((await post(url,f)).status,409);
  assert.equal(rows(f.db),beforeRows);assert.equal(files(f.paths),beforeFiles);
  const latest=await(await fetch(url+'/inbox/interrupted-imports')).json();
  assert.equal(latest.find(row=>row.package_id===id).reason,'LOCK_PRESENT');
});

test('manual partial recovery remains blocked with an ordinary original package and no writes',async t=>{
  const f=fixture(t);
  const audit=f.pilot.auditAs;
  f.pilot.auditAs=function(action,...args) {
    if(action==='PACKAGE_IMPORTED')throw Error('synthetic interrupted final write');
    return audit.call(this,action,...args);
  };
  try {assert.throws(()=>f.pilot.retryInterruptedImport(f.original.archive,f.original.filename));}
  finally {f.pilot.auditAs=audit;}
  const id=f.original.manifest.package_id;
  assert.equal(f.pilot.previewRecoveryAction(id,'RETRY',f.original.archive).code,'TRACKED_RESIDUE');
  const url=await serve(f),beforeRows=rows(f.db),beforeFiles=files(f.paths);
  const response=await post(url,f);
  assert.equal(response.status,409);
  assert.match((await response.json()).error,/manual inspection/);
  assert.equal(rows(f.db),beforeRows);assert.equal(files(f.paths),beforeFiles);
});

for(const mode of ['broker','disabled-auditor'])test(mode+' cannot execute recovery retry',async t=>{
  const f=fixture(t);
  if(mode==='disabled-auditor')f.db.prepare("UPDATE pilot_auditors SET enabled=0 WHERE id='AUDITOR-1'").run();
  const url=await serve(f,mode==='broker'?'broker':'auditor'),beforeRows=rows(f.db),beforeFiles=files(f.paths);
  assert.equal((await post(url,f)).status,403);
  assert.equal(rows(f.db),beforeRows);assert.equal(files(f.paths),beforeFiles);
});

test('advisory candidate delegates to the locked executor and preserves a fresh execution refusal',()=>{
  const refusal=Object.assign(new Error('Ordinary changed state'),{status:409});let executed=0;
  const archive=Buffer.from('ordinary test substitute');
  const pilot={previewRecoveryAction(id,action,bytes){assert.equal(id,'PKG_SYNTHETIC');assert.equal(action,'RETRY');
    assert.equal(bytes,archive);return {status:'CANDIDATE',execution_authorized:false};},
    retryInterruptedImport(bytes,name){executed++;assert.equal(bytes,archive);assert.equal(name,'original.bdzip');throw refusal;}};
  assert.throws(()=>retryInboxImport(pilot,'PKG_SYNTHETIC',archive,'original.bdzip'),error=>error===refusal);
  assert.equal(executed,1);
});


