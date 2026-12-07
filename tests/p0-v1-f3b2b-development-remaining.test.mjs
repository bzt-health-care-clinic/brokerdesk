import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync,realpathSync} from 'node:fs';import {DatabaseSync} from 'node:sqlite';import {createSyntheticSavedPdfDevelopment} from '../local-server/development-saved-pdf.mjs';
const front='http://127.0.0.1:48991';
async function setup(t){const s=await createSyntheticSavedPdfDevelopment({enabled:true,synthetic:true,frontendOrigin:front});t.after(()=>s.close());return s;}
async function request(s,id,method='GET'){const r=await fetch(s.baseUrl+'/development/saved-pdf/cases/'+s.caseId+'/documents/'+id,{method,headers:{Origin:front,Authorization:'Bearer '+s.token,'X-BrokerDesk-Development-Session':s.sessionId}});return {status:r.status,body:await r.json()};}
test('remaining: ordinary app API and protected parser share exact temporary DB, file bytes and unverified publication across reconnect',async t=>{
 const s=await setup(t),stats=await(await fetch(s.localApiOrigin+'/settings/storage')).json();
 assert.equal(realpathSync(stats.database),realpathSync(s.paths.database));assert.equal(realpathSync(stats.documentsPath),realpathSync(s.paths.documents));
 const docs=await(await fetch(s.localApiOrigin+'/cases/'+s.caseId+'/documents')).json();assert.equal(docs.length,1);const id=docs[0].id;
 const file=Buffer.from(await(await fetch(s.localApiOrigin+'/documents/'+id+'/file')).arrayBuffer());assert.deepEqual(file,readFileSync('tests/fixtures/p0-v1/application.pdf'));
 const caseBefore=s.repo.getCase(s.caseId),docBefore=s.repo.getDocument(id),saved=await request(s,id,'POST');assert.equal(saved.status,200);
 const reconnect=new DatabaseSync(s.paths.database,{readOnly:true});try{
  const row=reconnect.prepare('SELECT * FROM server_extraction_publications WHERE id=?').get(saved.body.publication_id);assert(row);assert.equal(row.document_id,id);
  const bytes=reconnect.prepare('SELECT content FROM server_document_versions WHERE id=?').get(row.version_id);assert.deepEqual(Buffer.from(bytes.content),file);
  const obs=reconnect.prepare('SELECT business_evidence_eligible,execution_authorized FROM server_source_observations WHERE id=?').get(row.observation_id);assert.equal(obs.business_evidence_eligible,0);assert.equal(obs.execution_authorized,0);
 }finally{reconnect.close();}
 assert.deepEqual(await request(s,id),saved);assert.equal(saved.body.business_evidence_eligible,false);assert.equal(saved.body.execution_authorized,false);
 assert.deepEqual(s.repo.getCase(s.caseId),caseBefore);assert.deepEqual(s.repo.getDocument(id),docBefore);
 const reloaded=await(await fetch(s.localApiOrigin+'/cases/'+s.caseId+'/documents')).json();assert.deepEqual(reloaded,docs);assert(!reloaded[0].parsedSources?.length);assert(!reloaded[0].parsed);
 assert.notEqual(s.repo.getCase(s.caseId).status,'ready');assert.notEqual(s.repo.getCase(s.caseId).status,'keyed');
});
test('remaining: normal unsupported text document failure and retired-document unavailability return only fixed error metadata',async t=>{
 const s=await setup(t),bytes=Buffer.from('Ordinary synthetic text attachment.');
 s.repo.saveDocument(s.caseId,{id:'TEXT',fileName:'sample.txt',mimeType:'text/plain',size:bytes.length,documentType:'OTHER',state:'UPLOADED',classification:{documentType:'OTHER',confidence:0,reason:'Synthetic text attachment'},logicalDocuments:[]},bytes,'sample.txt');
 const before=s.repo.getCase(s.caseId),failed=await request(s,'TEXT','POST');assert.deepEqual(failed,{status:503,body:{error:'EXTRACTION_UNAVAILABLE'}});
 assert.deepEqual(await request(s,'TEXT'),{status:200,body:{status:'pending',document_id:'TEXT',business_evidence_eligible:false,execution_authorized:false}});
 s.save('REPLACEMENT','SYNTHETIC_PDF');const unavailable=await request(s,'SYNTHETIC_PDF','POST');assert.equal(unavailable.status,404);assert.equal(unavailable.body.error,'CURRENT_EXTRACTION_DOCUMENT_NOT_FOUND');assert.equal(unavailable.body.commit_outcome,'NOT_ATTEMPTED');assert.match(unavailable.body.operation_id,/^[0-9a-f-]{36}$/);assert.deepEqual(Object.keys(unavailable.body).sort(),['commit_outcome','error','operation_id']);
 assert.deepEqual(s.repo.getCase(s.caseId),before);assert.equal(s.db.prepare('SELECT count(*) AS n FROM server_extraction_publications').get().n,0);
});
