// Test-only loopback facade. Never imported by server.mjs or the application.
import {createServer} from 'node:http';
import {EventEmitter} from 'node:events';
import {mkdtempSync,readFileSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {openDatabase} from '../../local-server/database.mjs';
import {resolveDataPaths} from '../../local-server/paths.mjs';
import {LocalRepositories} from '../../local-server/repositories.mjs';
import {createBlankHabCase} from '../../lib/case-factories.ts';
import {initializeCurrentExtractionStore,readCurrentExtraction} from '../../local-server/current-extraction-store.mjs';
import {extractAndPublishSavedDocument} from '../../local-server/current-saved-document-extraction.mjs';

const fixturePath=resolve(dirname(fileURLToPath(import.meta.url)),'../fixtures/p0-v1/application.pdf');
const route=/^\/_test\/cases\/([A-Za-z0-9_-]{1,100})\/documents\/([A-Za-z0-9_-]{1,100})\/current-extraction$/;
const unavailable=()=>({status:404,body:{error:'NOT_FOUND'}});
function summary(current,documentId){
  // An explicit allowlist: no result, analysis, source fields, paths or document bytes.
  return current ? {status:'current',document_id:documentId,publication_id:current.id,
    version_id:current.version_id,state_revision:current.state_revision,generation:current.generation,
    business_evidence_eligible:false,execution_authorized:false}
    : {status:'pending',document_id:documentId,business_evidence_eligible:false,execution_authorized:false};
}
function requestFailure(error){
  const allowed={CURRENT_EXTRACTION_DOCUMENT_NOT_FOUND:404,CURRENT_EXTRACTION_STALE:409,
    EXTRACTION_BUSY:503,EXTRACTION_CLEANUP_PENDING:503,EXTRACTION_TIMEOUT:504};
  const code=Object.hasOwn(allowed,error.code)?error.code:'EXTRACTION_FAILED';
  const body={error:code};
  // Uncertain commits must not be retried automatically. Do not expose exception text.
  if(error.currentExtraction){
    body.commit_outcome=error.currentExtraction.commitOutcome;
    body.operation_id=error.currentExtraction.operationId;
  }
  return {status:allowed[code]??500,body};
}
function send(response,{status,body}){
  const json=JSON.stringify(body);
  response.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',
    'Content-Length':Buffer.byteLength(json)});
  response.end(json);
}

// Owns only a newly-created synthetic store; accepts no caller-supplied data path/repository.
export async function createCurrentExtractionRequestFixture({enabled=false}={}){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'brokerdesk-current-request-')));
  const paths=resolveDataPaths({BROKERDESK_DATA_DIR:root});
  const db=openDatabase(paths.database),repo=new LocalRepositories(db,paths),events=new EventEmitter();
  const bytes=readFileSync(fixturePath),item=createBlankHabCase();
  repo.upsertCase({case:item},'CREATE_CASE');
  const save=(id='DOC',replace=null)=>repo.saveDocument(item.case_id,{id,fileName:'application.pdf',
    mimeType:'application/pdf',size:bytes.length,documentType:'OTHER',state:'UPLOADED',
    classification:{documentType:'OTHER',confidence:0,reason:'Benign unparsed test fixture'},logicalDocuments:[]},
    bytes,'application.pdf',replace?'REPLACE_DOCUMENT':'UPLOAD_DOCUMENT',replace);
  save(); // Offline fixture setup only; the HTTP facade has no upload/file-content API.
  if(enabled===true)initializeCurrentExtractionStore(db);

  async function metadataRequest(method,caseId,documentId){
    try{
      if(method==='POST'){
        const parsing=extractAndPublishSavedDocument(repo,caseId,documentId);
        // Test synchronization only: real parsing is now in flight, no parser callback substitution.
        events.emit('parsing',{caseId,documentId});
        const published=await parsing;
        const current=readCurrentExtraction(repo,caseId,documentId);
        if(!current||current.id!==published.id)
          return {status:409,body:{error:'CURRENT_EXTRACTION_STALE'}};
        return {status:200,body:summary(current,documentId)};
      }
      return {status:200,body:summary(readCurrentExtraction(repo,caseId,documentId),documentId)};
    }catch(error){return requestFailure(error);}
  }
  let closing=false;
  const active=new Set();
  const server=createServer((request,response)=>{
    request.resume();
    const match=new URL(request.url??'/','http://127.0.0.1').pathname.match(route);
    if(closing||enabled!==true||!match||!['GET','POST'].includes(request.method))return send(response,unavailable());
    if(request.headers['transfer-encoding']||Number(request.headers['content-length']??0)!==0)
      return send(response,{status:400,body:{error:'IDS_ONLY_REQUEST'}});
    const task=metadataRequest(request.method,match[1],match[2]);
    active.add(task);
    void task.then(result=>send(response,result)).finally(()=>active.delete(task));
  });
  await new Promise((resolveListen,reject)=>{
    server.once('error',reject);
    server.listen(0,'127.0.0.1',()=>{server.off('error',reject);resolveListen();});
  });
  let closePromise;
  return {root,paths,db,repo,events,caseId:item.case_id,save,
    base:`http://127.0.0.1:${server.address().port}`,
    path:(documentId='DOC')=>`/_test/cases/${item.case_id}/documents/${documentId}/current-extraction`,
    close(){
      return closePromise??= (async()=>{
        closing=true;
        // Let owned parsing finish; never terminate a Worker just to dispose a fixture.
        await Promise.allSettled([...active]);
        await new Promise((done,reject)=>server.close(error=>error?reject(error):done()));
        db.close();
        if(resolve(paths.base)!==root||realpathSync(root)!==root
          ||dirname(root)!==realpathSync(tmpdir())||!root.split(/[\\/]/).at(-1).startsWith('brokerdesk-current-request-'))
          throw new Error('REFUSING_TEMP_CLEANUP_OUTSIDE_OWNED_ROOT');
        rmSync(root,{recursive:true,force:true});
      })();
    }};
}
