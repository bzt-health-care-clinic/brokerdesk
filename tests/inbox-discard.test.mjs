import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {createServer} from 'node:net';
import {readdirSync,readFileSync,statSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {inboxRetryFixture} from './helpers/inbox-retry.mjs';
import {acquirePackageOperationLock} from '../local-server/package-operation-locks.mjs';
import {recoveryRegistrationVersion} from '../local-server/recovery-registration-version.mjs';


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

function endpoint(url,id){return `${url}/inbox/interrupted-imports/${id}/discard`;}
async function details(url,id){const response=await fetch(endpoint(url,id));assert.equal(response.status,200);return response.json();}
function discard(url,id,confirmation){return fetch(endpoint(url,id),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(confirmation)});}
const confirm=preview=>({manifest_sha256:preview.manifest_sha256,expected_registration_version:preview.registration_version,confirmed:true,acknowledge_untracked_files:true});
const auditRows=f=>f.db.prepare('SELECT * FROM audit_events ORDER BY id').all();
const recoveryRows=f=>f.db.prepare('SELECT * FROM import_recovery ORDER BY package_id').all();

// These tests use only normal exports, explicit confirmations and ordinary
// persisted interruptions; no customer data or malformed packages.
test('discard confirmation details are read-only; missing acknowledgement preserves the pending registration',async t=>{
  const f=fixture(t),url=await serve(f),id=f.original.manifest.package_id;
  const beforeRows=rows(f.db),beforeFiles=files(f.paths),preview=await details(url,id);
  assert.deepEqual(Object.keys(preview).sort(),['package_id','manifest_sha256','registration_version','updated_at','execution_authorized'].sort());
  assert.equal(preview.package_id,id);assert.equal(preview.execution_authorized,false);
  assert.equal(preview.manifest_sha256,f.pilot.validateArchive(f.original.archive).manifestHash);
  assert(!JSON.stringify(preview).includes(f.root));assert(!JSON.stringify(preview).includes('owner_token'));
  assert.equal(rows(f.db),beforeRows);assert.equal(files(f.paths),beforeFiles);
  for(const confirmation of [{...confirm(preview),confirmed:false},
    {...confirm(preview),acknowledge_untracked_files:undefined}]) {
    assert.equal((await discard(url,id,confirmation)).status,409);
    assert.equal(rows(f.db),beforeRows);assert.equal(files(f.paths),beforeFiles);
  }
});

test('confirmed HTTP discard removes only its empty reservation and keeps completed tasks, other pending records, audit and untracked files',async t=>{
  const f=fixture(t),id=f.original.manifest.package_id;
  f.pilot.updateTask(f.ids.completed,'AUDITOR-1','claim');
  f.pilot.updateTask(f.ids.completed,'AUDITOR-1','complete');
  const url=await serve(f);
  const untracked=join(f.paths.temp,'ordinary-untracked.upload');writeFileSync(untracked,'SYNTHETIC UNTRACKED BYTES');
  const beforeFiles=files(f.paths),beforeAudits=auditRows(f),beforeRecovery=recoveryRows(f);
  const beforeBusiness=JSON.stringify(['cases','documents','imported_packages','inbox_tasks'].map(name=>[name,f.db.prepare('SELECT * FROM '+name).all()]));
  const preview=await details(url,id),response=await discard(url,id,confirm(preview));
  assert.equal(response.status,200);assert.deepEqual(await response.json(),{discarded:true,package_id:id,untracked_files:'PRESERVED'});
  assert.deepEqual(recoveryRows(f),beforeRecovery.filter(row=>row.package_id!==id));
  assert.equal(JSON.stringify(['cases','documents','imported_packages','inbox_tasks'].map(name=>[name,f.db.prepare('SELECT * FROM '+name).all()])),beforeBusiness);
  const afterAudits=auditRows(f);assert.equal(afterAudits.length,beforeAudits.length+1);
  for(const row of beforeAudits)assert.deepEqual(afterAudits.find(after=>after.id===row.id),row);
  const event=afterAudits.find(row=>row.action==='PACKAGE_EMPTY_IMPORT_DISCARDED');
  const detail=JSON.parse(event.details_json);assert.equal(detail.package_id,id);assert.equal(detail.reserved_case_id,f.reservedCaseId);
  assert.deepEqual(detail.confirmation,{confirmed:true,acknowledge_untracked_files:true});
  assert.equal(files(f.paths),beforeFiles);assert.equal(readFileSync(untracked,'utf8'),'SYNTHETIC UNTRACKED BYTES');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM package_operation_locks WHERE package_id=?').get(id).n,0);
  const pending=await(await fetch(url+'/inbox/interrupted-imports')).json();assert(!pending.some(row=>row.package_id===id));
  assert.equal((await(await fetch(url+'/inbox?system=new-business')).json()).length,1);
  const completedRows=rows(f.db);assert.equal((await discard(url,id,confirm(preview))).status,409);
  assert.equal(rows(f.db),completedRows);
});

test('a lock acquired after confirmation details blocks execution and leaves the record for manual review',async t=>{
  const f=fixture(t),url=await serve(f),id=f.original.manifest.package_id,preview=await details(url,id);
  acquirePackageOperationLock(f.db,id,'IMPORT');
  const beforeRows=rows(f.db),beforeFiles=files(f.paths);
  assert.equal((await discard(url,id,confirm(preview))).status,409);
  assert.equal(rows(f.db),beforeRows);assert.equal(files(f.paths),beforeFiles);
  const pending=await(await fetch(url+'/inbox/interrupted-imports')).json();
  assert.equal(pending.find(row=>row.package_id===id).reason,'LOCK_PRESENT');
});

test('manual partial and ordinary completed records cannot be prepared or discarded',async t=>{
  const f=fixture(t),url=await serve(f);
  for(const id of [f.ids.partial,f.ids.completed]) {
    const hash=f.db.prepare('SELECT manifest_sha256 FROM import_recovery WHERE package_id=?').get(id).manifest_sha256;
    const beforeRows=rows(f.db),beforeFiles=files(f.paths);
    assert.equal((await fetch(endpoint(url,id))).status,409);
    assert.equal((await discard(url,id,{manifest_sha256:hash,expected_registration_version:recoveryRegistrationVersion(f.db.prepare('SELECT * FROM import_recovery WHERE package_id=?').get(id)),confirmed:true,acknowledge_untracked_files:true})).status,409);
    assert.equal(rows(f.db),beforeRows);assert.equal(files(f.paths),beforeFiles);
  }
});

for(const mode of ['broker','disabled-auditor'])test(mode+' cannot prepare or confirm discard',async t=>{
  const f=fixture(t),id=f.original.manifest.package_id;
  if(mode==='disabled-auditor')f.db.prepare("UPDATE pilot_auditors SET enabled=0 WHERE id='AUDITOR-1'").run();
  const url=await serve(f,mode==='broker'?'broker':'auditor'),beforeRows=rows(f.db),beforeFiles=files(f.paths);
  assert.equal((await fetch(endpoint(url,id))).status,403);
  assert.equal((await discard(url,id,{manifest_sha256:f.pilot.validateArchive(f.original.archive).manifestHash,
    confirmed:true,acknowledge_untracked_files:true})).status,403);
  assert.equal(rows(f.db),beforeRows);assert.equal(files(f.paths),beforeFiles);
});

test('pending visibility survives server restart and confirmed discard/audit persist through another restart',async t=>{
  const f=fixture(t),id=f.original.manifest.package_id;let url=await serve(f);
  const pending=async()=>await(await fetch(url+'/inbox/interrupted-imports')).json();
  assert((await pending()).some(row=>row.package_id===id));
  await f.stopServer();url=await serve(f);
  assert.equal((await pending()).find(row=>row.package_id===id).handling,'RETRY_CANDIDATE');
  const preview=await details(url,id);assert.equal((await discard(url,id,confirm(preview))).status,200);
  await f.stopServer();url=await serve(f);
  assert(!(await pending()).some(row=>row.package_id===id));
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM audit_events WHERE action='PACKAGE_EMPTY_IMPORT_DISCARDED'").get().n,1);
  assert.equal((await(await fetch(url+'/inbox?system=new-business')).json()).length,1);
});

test('normal import, duplicate submission and original-package retry still create exactly one effective Case each',async t=>{
  const f=fixture(t),url=await serve(f),before=caseCount(f);
  async function ordinary(){const r=await fetch(url+'/submissions/import?filename='+encodeURIComponent(f.wrong.filename),
    {method:'POST',headers:{'content-type':'application/zip'},body:f.wrong.archive});assert.equal(r.status,201);return r.json();}
  const imported=await ordinary(),duplicate=await ordinary();
  assert.equal(imported.imported,true);assert.equal(duplicate.duplicate,true);assert.equal(duplicate.case_id,imported.case_id);
  assert.equal(caseCount(f),before+1);
  const retry=await post(url,f);assert.equal(retry.status,201);assert.equal((await retry.json()).case_id,f.reservedCaseId);
  assert.equal(caseCount(f),before+2);
  assert.equal((await post(url,f)).status,409);assert.equal(caseCount(f),before+2);
  const inbox=await(await fetch(url+'/inbox?system=new-business')).json();assert.equal(inbox.length,3);
  assert.equal(inbox.filter(row=>row.package_id===f.original.manifest.package_id).length,1);
  assert.equal(inbox.filter(row=>row.package_id===f.wrong.manifest.package_id).length,1);
});
