import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {createServer} from 'node:net';
import {readdirSync,readFileSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {inboxRecoveryFixture} from './helpers/inbox-recovery.mjs';
import {listInboxRecovery} from '../local-server/inbox-recovery-view.mjs';

async function serve(f,mode='auditor') {
  const reservation=createServer();
  await new Promise((resolve,reject)=>{reservation.once('error',reject);reservation.listen(0,'127.0.0.1',resolve);});
  const port=reservation.address().port;
  await new Promise(resolve=>reservation.close(resolve));
  const child=spawn(process.execPath,['local-server/server.mjs'],{windowsHide:true,stdio:['ignore','pipe','pipe'],
    env:{...process.env,BROKERDESK_DATA_DIR:f.root,BROKERDESK_LOCAL_API_PORT:String(port),BROKERDESK_MODE:mode,
      BROKERDESK_REVIEWED_KEYIN_V04:'0'}});
  child.stdout.resume();
  let errors='';
  child.stderr.on('data',data=>{errors+=data;});
  const closed=new Promise(resolve=>child.once('close',resolve));
  f.stopServer=async()=>{
    if(child.exitCode===null) {
      if(process.platform==='win32') spawnSync('taskkill',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});
      else child.kill();
    }
    await closed;
  };
  const url='http://127.0.0.1:'+port;
  for(let attempt=0;attempt<100;attempt++) {
    if(child.exitCode!==null)throw Error('Synthetic server exited: '+errors);
    try { if((await fetch(url+'/health',{signal:AbortSignal.timeout(250)})).ok)return url; } catch {}
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  throw Error('Synthetic server startup timed out: '+errors);
}
function fixture(t,seed=true) {
  const f=inboxRecoveryFixture(seed);
  t.after(async()=>{await f.stopServer?.();f.close();});
  return f;
}
function rowSnapshot(db) {
  return JSON.stringify(db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
    .map(({name})=>[name,db.prepare('SELECT * FROM "'+name.replaceAll('"','""')+'"').all()]));
}
function filesSnapshot(paths) {
  const files=[];
  function visit(path) {
    for(const entry of readdirSync(path,{withFileTypes:true})) {
      const child=join(path,entry.name);
      if(entry.isDirectory())visit(child);
      else files.push([child,statSync(child).mtimeMs,createHash('sha256').update(readFileSync(child)).digest('hex')]);
    }
  }
  for(const path of [paths.documents,paths.packages,paths.temp])visit(path);
  return JSON.stringify(files.sort());
}

test('projection separates empty candidates, locked/partial/manual states and completed imports',t=>{
  const f=fixture(t),rows=listInboxRecovery(f.pilot),byId=new Map(rows.map(row=>[row.package_id,row]));
  assert.equal(rows.length,4);
  assert.equal(byId.get(f.ids.empty).handling,'RETRY_CANDIDATE');
  assert.equal(byId.get(f.ids.partial).reason,'PARTIAL_IMPORT');
  assert.equal(byId.get(f.ids.locked).reason,'LOCK_PRESENT');
  assert.equal(byId.get(f.ids.inconsistent).reason,'INCONSISTENT_STATE');
  assert.equal(byId.has(f.ids.completed),false);
  assert(rows.every(row=>row.execution_authorized===false));
  assert(rows.filter(row=>row.package_id!==f.ids.empty).every(row=>row.handling==='MANUAL_REVIEW'));
});

test('HTTP Auditor read uses a safe field projection and leaves all rows/files/locks unchanged',async t=>{
  const f=fixture(t),url=await serve(f);
  const beforeRows=rowSnapshot(f.db),beforeFiles=filesSnapshot(f.paths);
  const response=await fetch(url+'/inbox/interrupted-imports');
  assert.equal(response.status,200);
  const rows=await response.json();
  assert.equal(rows.length,4);
  for(const row of rows)assert.deepEqual(Object.keys(row).sort(),
    ['package_id','handling','reason','updated_at','execution_authorized'].sort());
  assert(!JSON.stringify(rows).includes(f.root));
  assert(!JSON.stringify(rows).includes('owner_token'));
  const ordinary=await(await fetch(url+'/inbox?system=new-business')).json();
  assert.equal(ordinary.length,1);
  assert.equal(ordinary[0].package_id,f.ids.completed);
  assert.equal((await fetch(url+'/inbox/interrupted-imports',{method:'POST'})).status,404);
  assert.equal(rowSnapshot(f.db),beforeRows);
  assert.equal(filesSnapshot(f.paths),beforeFiles);
});

test('Broker workstation cannot read recovery status',async t=>{
  const f=fixture(t,false),url=await serve(f,'broker');
  assert.equal((await fetch(url+'/inbox/interrupted-imports')).status,403);
});

test('disabled configured Auditor cannot read recovery status',async t=>{
  const f=fixture(t,false);
  f.db.prepare("UPDATE pilot_auditors SET enabled=0 WHERE id='AUDITOR-1'").run();
  const url=await serve(f);
  assert.equal((await fetch(url+'/inbox/interrupted-imports')).status,403);
});

test('empty recovery queue is an empty read-only response',async t=>{
  const f=fixture(t,false),url=await serve(f);
  assert.deepEqual(await(await fetch(url+'/inbox/interrupted-imports')).json(),[]);
});

test('unavailable or changing observations remain manual and sanitize errors',()=>{
  const unavailable=listInboxRecovery({listInterruptedImports(){throw Error('synthetic unavailable database');}});
  assert.deepEqual(unavailable,[{package_id:null,handling:'MANUAL_REVIEW',reason:'DATABASE_UNAVAILABLE',
    updated_at:null,execution_authorized:false}]);
  const changed=listInboxRecovery({listInterruptedImports:()=>[{package_id:'PKG_SYNTHETIC',status:'PENDING_EMPTY',updated_at:'unknown'}],
    inspectPackageRecovery:()=>({lock_present:'UNKNOWN',evidence_status:'DATABASE_UNKNOWN'})});
  assert.equal(changed[0].handling,'MANUAL_REVIEW');
  assert.equal(changed[0].reason,'STATE_UNCERTAIN');
  assert.equal(changed[0].updated_at,null);
});
