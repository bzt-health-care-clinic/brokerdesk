import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {createServer} from 'node:net';
import {readdirSync,readFileSync,statSync,writeFileSync,mkdirSync,utimesSync,openSync,fstatSync,closeSync} from 'node:fs';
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
function preserveMaterial(f) {
  const stage=join(f.paths.temp,'ordinary-original.bdzip'),history=join(f.paths.temp,'historical-upload.pdf');
  writeFileSync(stage,f.original.archive);writeFileSync(history,readFileSync(new URL('./fixtures/p0-v1/application.pdf',import.meta.url)));
  const folder=join(f.paths.temp,'historical-folder');mkdirSync(folder);writeFileSync(join(folder,'notes.txt'),'SYNTHETIC MATERIAL');
  utimesSync(history,new Date('2020-01-01'),new Date('2020-01-01'));
  return {stage,history};
}
function businessRows(f){return JSON.stringify(f.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
  .map(({name})=>[name,f.db.prepare('SELECT * FROM "'+name.replaceAll('"','""')+'"').all().sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)))]));}

test('manual repository cleanup is explicitly paused and preserves staged, historical and normally open files',t=>{
  const f=fixture(t),material=preserveMaterial(f),handle=openSync(material.history,'r');
  try {
    const beforeFiles=files(f.paths),beforeRows=businessRows(f),length=fstatSync(handle).size;
    assert.throws(()=>f.repo.cleanTemp(),error=>error.status===409&&error.code==='TEMP_CLEANUP_PAUSED'&&/No files were removed/.test(error.message));
    assert.equal(files(f.paths),beforeFiles);assert.equal(businessRows(f),beforeRows);
    assert.equal(fstatSync(handle).size,length);
    assert.equal(f.pilot.validateArchive(readFileSync(material.stage)).manifest.package_id,f.original.manifest.package_id);
  } finally {closeSync(handle);}
});

for(const mode of ['auditor','broker'])test(mode+' legacy cleanup endpoint refuses without deleting any ordinary material',async t=>{
  const f=fixture(t);preserveMaterial(f);const url=await serve(f,mode),beforeFiles=files(f.paths),beforeRows=businessRows(f);
  for(let attempt=0;attempt<2;attempt++) {
    const response=await fetch(url+'/settings/clean-temp',{method:'POST'});
    assert.equal(response.status,409);const result=await response.json();
    assert.match(result.error,/Temporary cleanup is paused/);assert.match(result.error,/No files were removed/);
    assert.equal(Object.hasOwn(result,'removed'),false);
    assert.equal(files(f.paths),beforeFiles);assert.equal(businessRows(f),beforeRows);
  }
});
