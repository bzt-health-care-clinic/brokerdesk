// F3B2B internal observation publication only. Explicit setup; no startup/HTTP hook.
import {randomUUID} from 'node:crypto';
import {captureDocumentVersion,readDocumentVersion} from './source-observation-store.mjs';
import {audit} from './database.mjs';
import {safeId} from './paths.mjs';
const fail=code=>Object.assign(new Error(code),{code});
const LIMIT=8*1024*1024;
function tx(db,id,fn){
 if(db.isTransaction)throw fail('CURRENT_EXTRACTION_TRANSACTION_ACTIVE');
 db.exec('BEGIN IMMEDIATE');let committing=false;
 try{const value=fn();committing=true;db.exec('COMMIT');return value;}
 catch(error){error.currentExtraction={operationId:id,commitOutcome:committing?'UNKNOWN':'NOT_ATTEMPTED'};try{if(db.isTransaction)db.exec('ROLLBACK');}catch(e){error.rollbackError=e;}throw error;}
}
const live=`JOIN documents d ON d.id=s.document_id JOIN cases c ON c.id=d.case_id
 WHERE s.document_id=? AND c.id=? AND d.deleted_at IS NULL AND d.replaced_by IS NULL AND c.deleted_at IS NULL`;
const state=(repo,caseId,documentId)=>repo.db.prepare(`SELECT s.* FROM server_extraction_state s ${live}`).get(documentId,caseId);
function exists(repo,caseId,documentId){safeId(caseId);safeId(documentId);if(!repo.db.prepare(`SELECT d.id FROM documents d JOIN cases c ON c.id=d.case_id WHERE d.id=? AND c.id=? AND d.deleted_at IS NULL AND d.replaced_by IS NULL AND c.deleted_at IS NULL`).get(documentId,caseId))throw fail('CURRENT_EXTRACTION_DOCUMENT_NOT_FOUND');}
const invalidation=`state_revision=state_revision+1,current_version_id=NULL,current_publication_id=NULL`;
// No backfill/adoption/trust issuance. Call only as an explicitly planned internal setup.
export function initializeCurrentExtractionStore(db){
 return tx(db,randomUUID(),()=>{
 db.exec(`CREATE TABLE IF NOT EXISTS server_extraction_publications (
 id TEXT PRIMARY KEY NOT NULL,case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
 document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
 version_id TEXT NOT NULL REFERENCES server_document_versions(id) ON DELETE CASCADE,
 observation_id TEXT NOT NULL UNIQUE REFERENCES server_source_observations(id) ON DELETE CASCADE,
 state_revision INTEGER NOT NULL CHECK(state_revision>0),generation INTEGER NOT NULL CHECK(generation>0),
 created_at TEXT NOT NULL,UNIQUE(document_id,generation));
 CREATE TABLE IF NOT EXISTS server_extraction_state (
 document_id TEXT PRIMARY KEY NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
 state_revision INTEGER NOT NULL DEFAULT 1 CHECK(state_revision>0),
 generation INTEGER NOT NULL DEFAULT 0 CHECK(generation>=0),
 current_version_id TEXT REFERENCES server_document_versions(id) ON DELETE SET NULL,
 current_publication_id TEXT REFERENCES server_extraction_publications(id) ON DELETE SET NULL
);
 CREATE TRIGGER IF NOT EXISTS immutable_server_extraction_publication BEFORE UPDATE ON server_extraction_publications
 BEGIN SELECT RAISE(ABORT,'Extraction publications are immutable'); END;
 CREATE TRIGGER IF NOT EXISTS invalidate_extraction_document AFTER UPDATE ON documents
 WHEN OLD.case_id IS NOT NEW.case_id OR OLD.record_json IS NOT NEW.record_json OR OLD.relative_path IS NOT NEW.relative_path
 OR OLD.mime_type IS NOT NEW.mime_type OR OLD.size IS NOT NEW.size OR OLD.deleted_at IS NOT NEW.deleted_at
 OR OLD.replaced_by IS NOT NEW.replaced_by OR OLD.document_type IS NOT NEW.document_type
 BEGIN UPDATE server_extraction_state SET ${invalidation} WHERE document_id=OLD.id; END;
 -- Replace this one definition atomically on explicit initialization; no data rewrite.
 DROP TRIGGER IF EXISTS invalidate_extraction_case;
 CREATE TRIGGER invalidate_extraction_case AFTER UPDATE ON cases
 WHEN CASE WHEN json_valid(OLD.case_json) AND json_valid(NEW.case_json) THEN
   CASE WHEN coalesce(json_type(OLD.case_json,'$.policy_change.notes'),'missing') IN ('missing','null','text')
         AND coalesce(json_type(NEW.case_json,'$.policy_change.notes'),'missing') IN ('missing','null','text')
     THEN json_remove(OLD.case_json,'$.policy_change.notes') IS NOT json_remove(NEW.case_json,'$.policy_change.notes')
     ELSE OLD.case_json IS NOT NEW.case_json END
   ELSE OLD.case_json IS NOT NEW.case_json END
 OR OLD.deleted_at IS NOT NEW.deleted_at OR OLD.archived IS NOT NEW.archived
 BEGIN UPDATE server_extraction_state SET ${invalidation} WHERE document_id IN (SELECT id FROM documents WHERE case_id=OLD.id); END;
 CREATE TRIGGER IF NOT EXISTS invalidate_extraction_section_insert AFTER INSERT ON logical_documents
 BEGIN UPDATE server_extraction_state SET ${invalidation} WHERE document_id=NEW.physical_file_id; END;
 CREATE TRIGGER IF NOT EXISTS invalidate_extraction_section_delete AFTER DELETE ON logical_documents
 BEGIN UPDATE server_extraction_state SET ${invalidation} WHERE document_id=OLD.physical_file_id; END;
 CREATE TRIGGER IF NOT EXISTS invalidate_extraction_section_update AFTER UPDATE ON logical_documents
 BEGIN UPDATE server_extraction_state SET ${invalidation} WHERE document_id IN (OLD.physical_file_id,NEW.physical_file_id); END;`);
 });
}
function matches(s,t){return s&&s.state_revision===t.state_revision&&s.generation===t.generation&&s.current_version_id===t.version_id;}
export function beginCurrentExtraction(repo,caseId,documentId){
 const operationId=randomUUID();
 const ticket=tx(repo.db,operationId,()=>{
  exists(repo,caseId,documentId);
  repo.db.prepare('INSERT OR IGNORE INTO server_extraction_state(document_id) VALUES(?)').run(documentId);
  repo.db.prepare('UPDATE server_extraction_state SET generation=generation+1,current_version_id=NULL,current_publication_id=NULL WHERE document_id=?').run(documentId);
  const s=state(repo,caseId,documentId);
  if(!Number.isSafeInteger(s.generation)||!Number.isSafeInteger(s.state_revision))throw fail('CURRENT_EXTRACTION_COUNTER_LIMIT');
  audit(repo.db,'BEGIN_CURRENT_EXTRACTION',{caseId,documentId,details:{operationId,generation:s.generation,stateRevision:s.state_revision}});
  return {case_id:caseId,document_id:documentId,state_revision:s.state_revision,generation:s.generation};
 });
 // Capture and content verification occur outside the short generation transaction.
 const version=captureDocumentVersion(repo,caseId,documentId);
 const input=readDocumentVersion(repo,caseId,documentId,version.id);
 return tx(repo.db,operationId,()=>{
  const s=state(repo,caseId,documentId);
  if(!s||s.state_revision!==ticket.state_revision||s.generation!==ticket.generation)throw fail('CURRENT_EXTRACTION_STALE');
  repo.db.prepare('UPDATE server_extraction_state SET current_version_id=? WHERE document_id=?').run(version.id,documentId);
  audit(repo.db,'BIND_CURRENT_EXTRACTION_VERSION',{caseId,documentId,details:{operationId,versionId:version.id,stateRevision:ticket.state_revision,generation:ticket.generation}});
  return {...ticket,version_id:version.id,sha256:input.sha256,byte_length:input.byte_length,bytes:input.bytes,
   business_evidence_eligible:false,execution_authorized:false};
 });
}
export function publishCurrentExtraction(repo,ticket,result){
 const {case_id:caseId,document_id:documentId,version_id:versionId}=ticket;
 exists(repo,caseId,documentId);
 // Same bounded BLOB length/SHA verification as the foundation, not metadata-only.
 const version=readDocumentVersion(repo,caseId,documentId,versionId);
 if(version.sha256!==ticket.sha256||version.byte_length!==ticket.byte_length)throw fail('CURRENT_EXTRACTION_INPUT_MISMATCH');
 const json=JSON.stringify(result);if(typeof json!=='string'||Buffer.byteLength(json)>LIMIT)throw fail('CURRENT_EXTRACTION_RESULT_LIMIT');
 const value=JSON.parse(json);
 if(!value||value.physical_document_id!==documentId||value.extraction_input_sha256!==version.sha256||value.business_evidence_eligible!==false||value.execution_authorized!==false)throw fail('CURRENT_EXTRACTION_BINDING_INVALID');
 const id=randomUUID(),observationId=randomUUID();
 return tx(repo.db,id,()=>{
  const s=state(repo,caseId,documentId);
  if(!matches(s,ticket)||s.current_publication_id)throw fail('CURRENT_EXTRACTION_STALE');
  const metadata=repo.db.prepare('SELECT id,document_id,sha256,byte_length,mime_type,created_at FROM server_document_versions WHERE id=?').get(versionId);
  if(!metadata||['id','document_id','sha256','byte_length','mime_type','created_at'].some(k=>metadata[k]!==version[k]))throw fail('CURRENT_EXTRACTION_INPUT_MISMATCH');
  const when=new Date().toISOString();
  repo.db.prepare('INSERT INTO server_source_observations(id,version_id,result_json,created_at) VALUES(?,?,?,?)').run(observationId,versionId,json,when);
  repo.db.prepare('INSERT INTO server_extraction_publications(id,case_id,document_id,version_id,observation_id,state_revision,generation,created_at) VALUES(?,?,?,?,?,?,?,?)').run(id,caseId,documentId,versionId,observationId,ticket.state_revision,ticket.generation,when);
  const changed=repo.db.prepare(`UPDATE server_extraction_state SET current_publication_id=? WHERE document_id=? AND current_version_id=? AND state_revision=? AND generation=? AND current_publication_id IS NULL`).run(id,documentId,versionId,ticket.state_revision,ticket.generation);
  if(changed.changes!==1)throw fail('CURRENT_EXTRACTION_STALE');
  audit(repo.db,'PUBLISH_CURRENT_EXTRACTION',{caseId,documentId,details:{publicationId:id,observationId,versionId,stateRevision:ticket.state_revision,generation:ticket.generation}});
  return {id,observation_id:observationId,version_id:versionId,state_revision:ticket.state_revision,generation:ticket.generation,business_evidence_eligible:false,execution_authorized:false};
 });
}
export function readCurrentExtraction(repo,caseId,documentId){
 exists(repo,caseId,documentId);const s=state(repo,caseId,documentId);if(!s?.current_publication_id)return null;
 readDocumentVersion(repo,caseId,documentId,s.current_version_id);
 // One final SQL snapshot rechecks pointer, active ownership, version and generation.
 const found=repo.db.prepare(`SELECT p.*,o.result_json FROM server_extraction_state s
 JOIN documents d ON d.id=s.document_id JOIN cases c ON c.id=d.case_id
 JOIN server_extraction_publications p ON p.id=s.current_publication_id AND p.document_id=d.id AND p.case_id=c.id
 AND p.version_id=s.current_version_id AND p.state_revision=s.state_revision AND p.generation=s.generation
 JOIN server_source_observations o ON o.id=p.observation_id AND o.version_id=p.version_id
 WHERE d.id=? AND c.id=? AND d.deleted_at IS NULL AND d.replaced_by IS NULL AND c.deleted_at IS NULL
 AND s.state_revision=? AND s.generation=? AND s.current_version_id=? AND s.current_publication_id=?`).get(documentId,caseId,s.state_revision,s.generation,s.current_version_id,s.current_publication_id);
 if(!found)return null;const{result_json,...binding}=found;
 return {...binding,result:JSON.parse(result_json),business_evidence_eligible:false,execution_authorized:false};
}
// Trusted internal extractor only; it receives the verified snapshot, with no write lock.
export async function extractAndPublishCurrent(repo,caseId,documentId,extract){
 const ticket=beginCurrentExtraction(repo,caseId,documentId);
 const result=await extract(Buffer.from(ticket.bytes),{documentId,sha256:ticket.sha256,versionId:ticket.version_id});
 return publishCurrentExtraction(repo,ticket,result);
}

