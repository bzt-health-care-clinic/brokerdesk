import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {readFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {createCurrentExtractionRequestFixture} from './helpers/current-extraction-request.mjs';
import {beginCurrentExtraction,publishCurrentExtraction,readCurrentExtraction} from '../local-server/current-extraction-store.mjs';
const gold=JSON.parse(readFileSync(new URL('./fixtures/p0-v1/application.gold.json',import.meta.url)));
async function fixture(t,options){const f=await createCurrentExtractionRequestFixture(options);t.after(()=>f.close());return f;}
async function request(f,method='GET',documentId='DOC'){
  const response=await fetch(f.base+f.path(documentId),{method});
  return {status:response.status,body:await response.json()};
}
function assertSummary(body,status){
  const keys=['status','document_id','business_evidence_eligible','execution_authorized'];
  if(status==='current')keys.push('publication_id','version_id','state_revision','generation');
  assert.deepEqual(Object.keys(body).sort(),keys.sort());
  assert.equal(body.status,status);assert.equal(body.business_evidence_eligible,false);assert.equal(body.execution_authorized,false);
}
const count=(f,table)=>f.db.prepare('SELECT count(*) AS n FROM '+table).get().n;
function history(f){
  const ticket=beginCurrentExtraction(f.repo,f.caseId,'DOC');
  publishCurrentExtraction(f.repo,ticket,{physical_document_id:'DOC',extraction_input_sha256:ticket.sha256,
    business_evidence_eligible:false,execution_authorized:false,
    label:'Authored historical storage fixture; not evidence of parser accuracy'});
}

test('test-only IDs request: real protected parse/publication and current metadata read-back; no legacy or content response',async t=>{
  const f=await fixture(t,{enabled:true}),beforeCase=f.repo.getCase(f.caseId),beforeDoc=f.repo.getDocument('DOC');
  const initial=await request(f);assert.equal(initial.status,200);assertSummary(initial.body,'pending');
  const saved=await request(f,'POST');assert.equal(saved.status,200);assertSummary(saved.body,'current');
  const read=await request(f);assert.deepEqual(read,saved);
  const current=readCurrentExtraction(f.repo,f.caseId,'DOC');
  assert.equal(current.id,saved.body.publication_id);assert.equal(current.version_id,saved.body.version_id);
  assert.equal(current.state_revision,saved.body.state_revision);assert.equal(current.generation,saved.body.generation);
  assert.equal(current.result.processing_status,'SERVER_PROCESSED');
  assert.equal(current.result.extraction_input_sha256,gold.sha256);
  assert.equal(current.result.analysis.packagePages[0].extractionProvider,'embedded_pdf_text');
  assert.equal(current.result.sources.flatMap(s=>s.fields).find(row=>row.field==='namedInsured').value,gold.fields.namedInsured.value);
  assert.deepEqual(f.repo.getCase(f.caseId),beforeCase);assert.deepEqual(f.repo.getDocument('DOC'),beforeDoc);
  assert.equal(count(f,'server_source_observations'),1);assert.equal(count(f,'server_extraction_publications'),1);
});

test('test-only request: newer ordinary generation during real parsing rejects late publication; GET stays pending without historical fallback',async t=>{
  const f=await fixture(t,{enabled:true});history(f);
  const started=once(f.events,'parsing'),pending=request(f,'POST');await started;
  const newer=beginCurrentExtraction(f.repo,f.caseId,'DOC');
  const old=await pending;assert.equal(old.status,409);assert.equal(old.body.error,'CURRENT_EXTRACTION_STALE');
  assert.equal(old.body.commit_outcome,'NOT_ATTEMPTED');assert.match(old.body.operation_id,/^[0-9a-f-]{36}$/);
  assert.deepEqual(Object.keys(old.body).sort(),['commit_outcome','error','operation_id']);
  const read=await request(f);assert.equal(read.status,200);assertSummary(read.body,'pending');
  const state=f.db.prepare('SELECT * FROM server_extraction_state WHERE document_id=?').get('DOC');
  assert.equal(state.generation,newer.generation);assert.equal(state.current_publication_id,null);
  assert.equal(count(f,'server_source_observations'),1);assert.equal(count(f,'server_extraction_publications'),1);
});

test('test-only request: same-byte normal replacement during real parsing rejects old document; replacement has no stale current',async t=>{
  const f=await fixture(t,{enabled:true});history(f);
  const started=once(f.events,'parsing'),pending=request(f,'POST');await started;
  f.save('REPLACEMENT','DOC');
  assert.deepEqual(await pending,{status:404,body:{error:'CURRENT_EXTRACTION_DOCUMENT_NOT_FOUND'}});
  assert.deepEqual(await request(f),{status:404,body:{error:'CURRENT_EXTRACTION_DOCUMENT_NOT_FOUND'}});
  const read=await request(f,'GET','REPLACEMENT');assert.equal(read.status,200);assertSummary(read.body,'pending');
  assert.equal(read.body.document_id,'REPLACEMENT');
  assert.equal(count(f,'server_source_observations'),1);assert.equal(count(f,'server_extraction_publications'),1);
});

async function unusedLoopbackPort(){
  const server=createServer();await new Promise((done,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',done);});
  const port=server.address().port;await new Promise(done=>server.close(done));return port;
}
function currentTables(f){return f.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'server_extraction_%'").all();}

test('default config: test adapter disabled and actual ordinary local server keeps saved-document workflow with no protected route/schema',async t=>{
  const f=await fixture(t);assert.deepEqual(currentTables(f),[]);
  assert.deepEqual(await request(f,'POST'),{status:404,body:{error:'NOT_FOUND'}});
  assert.deepEqual(await request(f),{status:404,body:{error:'NOT_FOUND'}});
  const before=f.repo.listDocuments(f.caseId),beforeCase=f.repo.getCase(f.caseId),port=await unusedLoopbackPort();
  const child=spawn(process.execPath,['--experimental-transform-types','--disable-warning=ExperimentalWarning','local-server/server.mjs'],{
    cwd:process.cwd(),windowsHide:true,stdio:['ignore','pipe','pipe'],
    env:{...process.env,BROKERDESK_DATA_DIR:f.root,BROKERDESK_LOCAL_API_PORT:String(port)}});
  let log='',spawnError;child.stdout.on('data',c=>{log+=c;});child.stderr.on('data',c=>{log+=c;});
  child.on('error',e=>{spawnError=e;});
  // Register and finish owned child teardown BEFORE closing the fixture database/root.
  try{
    let healthy=false;
    for(let attempt=0;attempt<80;attempt++){
      if(spawnError)throw spawnError;
      if(child.exitCode!==null)throw new Error('Ordinary isolated server exited: '+log);
      try{const response=await fetch(`http://127.0.0.1:${port}/health`,{signal:AbortSignal.timeout(1000)});healthy=response.ok;if(healthy)break;}catch{}
      await delay(100);
    }
    assert(healthy,'Ordinary isolated server did not become ready: '+log);
    const list=await fetch(`http://127.0.0.1:${port}/cases/${f.caseId}/documents`);
    assert.equal(list.status,200);assert.deepEqual(await list.json(),before);
    for(const method of ['POST','GET']){
      const response=await fetch(`http://127.0.0.1:${port}${f.path()}`,{method});assert.equal(response.status,404);await response.arrayBuffer();
    }
    assert.deepEqual(currentTables(f),[]);assert.deepEqual(f.repo.getCase(f.caseId),beforeCase);
    assert.deepEqual(f.repo.listDocuments(f.caseId),before);
  }finally{
    if(child.exitCode===null&&!spawnError){const exited=once(child,'exit');child.kill();await exited;}
  }
});
