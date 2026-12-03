import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {createServer} from 'node:net';
import {readdirSync,readFileSync,statSync,writeFileSync,mkdirSync,utimesSync} from 'node:fs';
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


import {previewInboxDiscard} from '../local-server/inbox-discard.mjs';
const selected=f=>f.original.manifest.package_id;
const registration=f=>f.db.prepare('SELECT * FROM import_recovery WHERE package_id=?').get(selected(f));
const confirmation=preview=>({manifest_sha256:preview.manifest_sha256,expected_registration_version:preview.registration_version,
  confirmed:true,acknowledge_untracked_files:true});
const discardUrl=(url,f)=>`${url}/inbox/interrupted-imports/${selected(f)}/discard`;
async function preview(url,f){const r=await fetch(discardUrl(url,f));assert.equal(r.status,200);return r.json();}
function confirm(url,f,body){return fetch(discardUrl(url,f),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});}
function businessRows(f){return JSON.stringify(f.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
  .map(({name})=>[name,f.db.prepare('SELECT * FROM "'+name.replaceAll('"','""')+'"').all().sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)))]));}
const audits=f=>f.db.prepare("SELECT count(*) AS n FROM audit_events WHERE action='PACKAGE_EMPTY_IMPORT_DISCARDED'").get().n;

test('ordinary restart preserves complete staged packages, historical temp files, Case attachments, archives and audit',async t=>{
  const f=fixture(t),stage=join(f.paths.temp,'ordinary-complete-original.bdzip'),history=join(f.paths.temp,'historical-upload.pdf');
  writeFileSync(stage,f.original.archive);writeFileSync(history,readFileSync(new URL('./fixtures/p0-v1/application.pdf',import.meta.url)));
  const folder=join(f.paths.temp,'historical-folder');mkdirSync(folder);writeFileSync(join(folder,'notes.txt'),'SYNTHETIC HISTORICAL MATERIAL');
  utimesSync(history,new Date('2020-01-01'),new Date('2020-01-01'));
  const beforeFiles=files(f.paths),beforeRows=businessRows(f),beforeAudit=f.db.prepare('SELECT count(*) AS n FROM audit_events').get().n;
  let url=await serve(f);
  assert.equal(files(f.paths),beforeFiles);assert.equal(businessRows(f),beforeRows);
  assert.equal(f.pilot.validateArchive(readFileSync(stage)).manifest.package_id,selected(f));
  assert.equal((await(await fetch(url+'/inbox/interrupted-imports')).json()).find(row=>row.package_id===selected(f)).handling,'RETRY_CANDIDATE');
  await f.stopServer();url=await serve(f);
  assert.equal(files(f.paths),beforeFiles);assert.equal(businessRows(f),beforeRows);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM audit_events').get().n,beforeAudit);
  assert.equal((await(await fetch(url+'/inbox?system=new-business')).json()).length,1);
});

test('formal Inbox requires a registration fingerprint even when package hash and confirmation flags match',async t=>{
  const f=fixture(t),url=await serve(f),p=await preview(url,f),before=businessRows(f),beforeFiles=files(f.paths);
  const body=confirmation(p);delete body.expected_registration_version;
  const response=await confirm(url,f,body);assert.equal(response.status,409);assert.match((await response.json()).error,/Reopen discard confirmation/);
  assert.equal(businessRows(f),before);assert.equal(files(f.paths),beforeFiles);assert.equal(audits(f),0);
});

test('ordinary preset metadata update invalidates old confirmation; a reopened current confirmation succeeds with audit',async t=>{
  const f=fixture(t),url=await serve(f),old=await preview(url,f),row=registration(f);
  const updated=new Date(Date.parse(row.updated_at)+1000).toISOString();
  f.db.prepare('UPDATE import_recovery SET updated_at=? WHERE package_id=?').run(updated,selected(f));
  const before=businessRows(f),beforeFiles=files(f.paths),response=await confirm(url,f,confirmation(old));
  assert.equal(response.status,409);assert.match((await response.json()).error,/Reopen discard confirmation/);
  assert.equal(businessRows(f),before);assert.equal(files(f.paths),beforeFiles);assert.equal(audits(f),0);
  const current=await preview(url,f);assert.notEqual(current.registration_version,old.registration_version);
  assert.equal((await confirm(url,f,confirmation(current))).status,200);assert.equal(registration(f),undefined);assert.equal(audits(f),1);
  assert.equal(files(f.paths),beforeFiles);
});

test('predefined registration identities differ even with identical package hash and timestamps',async t=>{
  const f=fixture(t),url=await serve(f),old=await preview(url,f),beforeIdentity=registration(f);
  // Ordinary fixture state: another generation for the same package, not a clock version.
  f.db.prepare('UPDATE import_recovery SET reserved_case_id=? WHERE package_id=?').run('AUD_SYNTHETIC_NEW_REGISTRATION',selected(f));
  const currentIdentity=registration(f);
  assert.equal(currentIdentity.updated_at,beforeIdentity.updated_at);assert.equal(currentIdentity.created_at,beforeIdentity.created_at);
  assert.equal(currentIdentity.manifest_sha256,beforeIdentity.manifest_sha256);
  const before=businessRows(f),response=await confirm(url,f,confirmation(old));
  assert.equal(response.status,409);assert.match((await response.json()).error,/Reopen discard confirmation/);
  assert.equal(businessRows(f),before);assert.equal(audits(f),0);
  const current=await preview(url,f);assert.notEqual(current.registration_version,old.registration_version);
  assert.equal((await confirm(url,f,confirmation(current))).status,200);assert.equal(audits(f),1);
});

test('transaction-local ordinary observation substitute is checked before deletion and rolls back cleanly',t=>{
  const f=fixture(t),p=previewInboxDiscard(f.pilot,selected(f)),prepare=f.db.prepare.bind(f.db),before=businessRows(f);let transactionalReads=0;
  f.db.prepare=sql=>{
    const stmt=prepare(sql);
    if(sql==='SELECT * FROM import_recovery WHERE package_id=?')return {get(...args){
      assert.equal(f.db.isTransaction,true);transactionalReads++;
      const row=stmt.get(...args);return {...row,reserved_case_id:'AUD_SYNTHETIC_CHANGED_OBSERVATION'};
    }};
    return stmt;
  };
  try {assert.throws(()=>f.pilot.discardEmptyInterruptedImport(selected(f),p.manifest_sha256,
    {...confirmation(p),actor:'AUDITOR-1'}),error=>error.code==='DISCARD_CONFIRMATION_STALE'&&error.diagnostic.rollback.status==='SUCCESS');}
  finally {f.db.prepare=prepare;}
  assert.equal(transactionalReads,1);assert.equal(f.db.isTransaction,false);assert.equal(businessRows(f),before);assert.equal(audits(f),0);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM package_operation_locks').get().n,1); // the fixture's unrelated lock only
});
