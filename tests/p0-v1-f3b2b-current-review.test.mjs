import test from 'node:test';import assert from 'node:assert/strict';
import{readFileSync,mkdtempSync,rmSync}from'node:fs';import{tmpdir}from'node:os';import{join}from'node:path';
import{openDatabase}from'../local-server/database.mjs';import{resolveDataPaths}from'../local-server/paths.mjs';import{LocalRepositories}from'../local-server/repositories.mjs';import{createBlankHabCase,createBlankPolicyChangeCase}from'../lib/case-factories.ts';
import{initializeCurrentExtractionStore,beginCurrentExtraction,publishCurrentExtraction,readCurrentExtraction,extractAndPublishCurrent}from'../local-server/current-extraction-store.mjs';
const bytes=readFileSync('tests/fixtures/p0-v1/application.pdf');
function fixture(t,policyChange=false){const root=mkdtempSync(join(tmpdir(),'brokerdesk-f3b2b-review-')),paths=resolveDataPaths({BROKERDESK_DATA_DIR:root});let db=openDatabase(paths.database),repo=new LocalRepositories(db,paths);initializeCurrentExtractionStore(db);const item=policyChange?createBlankPolicyChangeCase():createBlankHabCase();repo.upsertCase({case:item},'CREATE_CASE');repo.saveDocument(item.case_id,{id:'DOC',fileName:'synthetic.pdf',mimeType:'application/pdf',size:bytes.length,documentType:'OTHER',state:'UPLOADED',logicalDocuments:[]},bytes,'synthetic.pdf');t.after(()=>{if(db.isOpen)db.close();rmSync(root,{recursive:true,force:true});});return{get db(){return db;},get repo(){return repo;},id:item.case_id,begin:()=>beginCurrentExtraction(repo,item.case_id,'DOC'),read:()=>readCurrentExtraction(repo,item.case_id,'DOC'),reopen(){db.close();db=openDatabase(paths.database);repo=new LocalRepositories(db,paths);}};}
const result=(t,label)=>({physical_document_id:t.document_id,extraction_input_sha256:t.sha256,business_evidence_eligible:false,execution_authorized:false,label});
const currentState=f=>f.db.prepare('SELECT * FROM server_extraction_state WHERE document_id=?').get('DOC');
function onlyHistory(f,label){assert.equal(f.db.prepare('SELECT count(*) AS n FROM server_source_observations').get().n,1);assert.equal(f.db.prepare('SELECT count(*) AS n FROM server_extraction_publications').get().n,1);assert.equal(JSON.parse(f.db.prepare('SELECT result_json FROM server_source_observations').get().result_json).label,label);assert.equal(f.db.prepare("SELECT count(*) AS n FROM audit_events WHERE action='PUBLISH_CURRENT_EXTRACTION'").get().n,1);}

test('review gap: newer failed extraction excludes still-pending old work and historical fallback after close/reopen',async t=>{
 const f=fixture(t),historical=f.begin();publishCurrentExtraction(f.repo,historical,result(historical,'historical'));
 let releaseOld,oldGeneration;const old=extractAndPublishCurrent(f.repo,f.id,'DOC',async(_bytes,meta)=>{oldGeneration=currentState(f).generation;return new Promise(resolve=>{releaseOld=()=>resolve({physical_document_id:meta.documentId,extraction_input_sha256:meta.sha256,business_evidence_eligible:false,execution_authorized:false,label:'late-old'});});});const rejectedOld=assert.rejects(old,/CURRENT_EXTRACTION_STALE/);
 await assert.rejects(extractAndPublishCurrent(f.repo,f.id,'DOC',async()=>{throw Error('Synthetic ordinary extraction unavailable');}),/extraction unavailable/);
 const advanced=currentState(f).generation;assert(advanced>oldGeneration);assert.equal(f.read(),null);releaseOld();await rejectedOld;onlyHistory(f,'historical');f.reopen();assert.equal(currentState(f).generation,advanced);assert.equal(currentState(f).current_publication_id,null);assert.equal(f.read(),null);assert.throws(()=>publishCurrentExtraction(f.repo,historical,result(historical,'historical retry')),/STALE/);onlyHistory(f,'historical');
});

test('review gap: failed final audit write stays advanced and noncurrent after close/reopen',t=>{
 const f=fixture(t),historical=f.begin();publishCurrentExtraction(f.repo,historical,result(historical,'historical'));const next=f.begin(),native=f.db;
 f.repo.db={get isTransaction(){return native.isTransaction;},exec:sql=>native.exec(sql),prepare(sql){const stmt=native.prepare(sql);return sql.startsWith('INSERT INTO audit_events')?{run(...args){if(args[3]==='PUBLISH_CURRENT_EXTRACTION')throw Error('Synthetic final audit unavailable');return stmt.run(...args);}}:stmt;}};
 try{assert.throws(()=>publishCurrentExtraction(f.repo,next,result(next,'not committed')),/final audit unavailable/);}finally{f.repo.db=native;}
 assert.equal(f.db.isTransaction,false);f.reopen();assert.equal(currentState(f).generation,next.generation);assert(currentState(f).generation>historical.generation);assert.equal(currentState(f).current_publication_id,null);assert.equal(f.read(),null);assert.throws(()=>publishCurrentExtraction(f.repo,historical,result(historical,'old retry')),/STALE/);onlyHistory(f,'historical');
});

const noteValues=['Synthetic added remark','Synthetic edited remark',''];
function policyNote(f,value){const item=f.repo.getCase(f.id),change={...item.policy_change};if(value===undefined)delete change.notes;else change.notes=value;f.repo.upsertCase({case:{...item,policy_change:change}});}

test('review R05: standalone remarks add/edit/clear preserve current and pending work without publication writeback',t=>{
 const f=fixture(t),first=f.begin(),saved=publishCurrentExtraction(f.repo,first,result(first,'current')),baseline=currentState(f),caseBefore=f.repo.getCase(f.id);
 for(const value of noteValues){f.repo.saveNote(f.id,'broker',value);assert.equal(f.read().id,saved.id);assert.deepEqual(currentState(f),baseline);assert.equal(f.repo.getNotes(f.id).broker,value);}
 const pending=f.begin(),pendingState=currentState(f);
 for(const value of noteValues){f.repo.saveNote(f.id,'broker',value);assert.equal(f.read(),null);assert.deepEqual(currentState(f),pendingState);}
 const notesBefore=f.repo.getNotes(f.id);publishCurrentExtraction(f.repo,pending,result(pending,'after remarks'));assert.deepEqual(f.repo.getNotes(f.id),notesBefore);assert.deepEqual(f.repo.getCase(f.id),caseBefore);f.reopen();assert.equal(f.read().result.label,'after remarks');assert.deepEqual(f.repo.getNotes(f.id),notesBefore);
});

test('review R05: policy_change.notes add/edit/clear preserve current and in-flight results, including optional removal',t=>{
 const f=fixture(t,true);policyNote(f,undefined);const first=f.begin(),saved=publishCurrentExtraction(f.repo,first,result(first,'current')),baseline=currentState(f);
 for(const value of [...noteValues,undefined]){policyNote(f,value);assert.equal(f.read().id,saved.id);assert.deepEqual(currentState(f),baseline);assert.equal(f.repo.getCase(f.id).policy_change.notes,value);}
 f.reopen();assert.equal(f.read().id,saved.id);const pending=f.begin(),pendingState=currentState(f);
 for(const value of [...noteValues,undefined]){policyNote(f,value);assert.equal(f.read(),null);assert.deepEqual(currentState(f),pendingState);}
 policyNote(f,'Latest retained remark');const caseBefore=f.repo.getCase(f.id);publishCurrentExtraction(f.repo,pending,result(pending,'after remarks'));assert.deepEqual(f.repo.getCase(f.id),caseBefore);f.reopen();assert.equal(f.read().result.label,'after remarks');assert.equal(f.repo.getCase(f.id).policy_change.notes,'Latest retained remark');assert.equal(f.db.prepare('SELECT count(*) AS n FROM server_source_observations').get().n,2);
});

test('review R05: remarks plus a material Case edit still invalidate pending work and preserve the saved remark',t=>{
 const f=fixture(t,true),first=f.begin();publishCurrentExtraction(f.repo,first,result(first,'historical'));const pending=f.begin(),before=f.repo.getCase(f.id);f.repo.upsertCase({case:{...before,policy:{...before.policy,policy_number:'SYN-MATERIAL-CHANGE'},policy_change:{...before.policy_change,notes:'Mixed change remark'}}});assert(currentState(f).state_revision>pending.state_revision);assert.equal(f.read(),null);assert.throws(()=>publishCurrentExtraction(f.repo,pending,result(pending,'late')),/STALE/);assert.equal(f.repo.getCase(f.id).policy_change.notes,'Mixed change remark');onlyHistory(f,'historical');
});

test('review R05: explicit initialization updates the old Case trigger idempotently only in temporary databases',t=>{
 const f=fixture(t,true),first=f.begin(),saved=publishCurrentExtraction(f.repo,first,result(first,'current'));
 // A test-only prior-schema fixture; no live database is opened or migrated.
 f.db.exec(`DROP TRIGGER invalidate_extraction_case;CREATE TRIGGER invalidate_extraction_case AFTER UPDATE ON cases WHEN OLD.case_json IS NOT NEW.case_json OR OLD.deleted_at IS NOT NEW.deleted_at OR OLD.archived IS NOT NEW.archived BEGIN UPDATE server_extraction_state SET state_revision=state_revision+1,current_version_id=NULL,current_publication_id=NULL WHERE document_id IN (SELECT id FROM documents WHERE case_id=OLD.id);END;`);
 const before=currentState(f),caseBefore=f.repo.getCase(f.id),auditBefore=f.db.prepare('SELECT count(*) AS n FROM audit_events').get().n;
 initializeCurrentExtractionStore(f.db);initializeCurrentExtractionStore(f.db);assert.deepEqual(currentState(f),before);assert.deepEqual(f.repo.getCase(f.id),caseBefore);assert.equal(f.read().id,saved.id);assert.equal(f.db.prepare('SELECT count(*) AS n FROM audit_events').get().n,auditBefore);onlyHistory(f,'current');
 policyNote(f,'After setup remark');assert.equal(f.read().id,saved.id);const pending=f.begin(),item=f.repo.getCase(f.id);f.repo.upsertCase({case:{...item,label:'Ordinary other Case change'}});assert.throws(()=>publishCurrentExtraction(f.repo,pending,result(pending,'late')),/STALE/);assert.equal(f.read(),null);
});
