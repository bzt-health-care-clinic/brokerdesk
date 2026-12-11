// Explicit synthetic development session only. Ordinary server startup never imports this module.
import {createServer} from 'node:http';
import {createServer as createPortServer} from 'node:net';
import {spawn} from 'node:child_process';
import {once,EventEmitter} from 'node:events';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,readFileSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {openDatabase} from './database.mjs';
import {resolveDataPaths} from './paths.mjs';
import {localAllowedOrigins} from './origins.mjs';
import {LocalRepositories} from './repositories.mjs';
import {createBlankHabCase} from '../lib/case-factories.ts';
import {initializeCurrentExtractionStore,readCurrentExtraction} from './current-extraction-store.mjs';
import {extractAndPublishSavedDocument} from './current-saved-document-extraction.mjs';
import {compareSavedHabPdf} from './compare-saved-hab-pdf.mjs';
const project=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const route=/^\/development\/saved-pdf\/cases\/([A-Za-z0-9_-]{1,100})\/documents\/([A-Za-z0-9_-]{1,100})$/;
const compareRoute=/^\/development\/saved-pdf\/cases\/([A-Za-z0-9_-]{1,100})\/documents\/([A-Za-z0-9_-]{1,100})\/compare-hab-dates$/;
function loopback(origin){const url=new URL(origin);if(url.origin!==origin||url.protocol!=='http:'||url.hostname!=='127.0.0.1')throw new Error('EXPLICIT_LOOPBACK_ORIGIN_REQUIRED');return origin;}
async function port(){const s=createPortServer();await new Promise((done,reject)=>{s.once('error',reject);s.listen(0,'127.0.0.1',done);});const n=s.address().port;await new Promise(done=>s.close(done));return n;}
function metadata(current,documentId){return current?{status:'current',document_id:documentId,publication_id:current.id,version_id:current.version_id,state_revision:current.state_revision,generation:current.generation,business_evidence_eligible:false,execution_authorized:false}:{status:'pending',document_id:documentId,business_evidence_eligible:false,execution_authorized:false};}
const codes={CURRENT_EXTRACTION_STALE:409,CURRENT_EXTRACTION_DOCUMENT_NOT_FOUND:404,EXTRACTION_BUSY:503,EXTRACTION_CLEANUP_PENDING:503,EXTRACTION_TIMEOUT:504};

// No path, database, repository or existing local API can be supplied by a caller.
// The ordinary app API child and protected parser always share this newly-created synthetic root.
export async function createSyntheticSavedPdfDevelopment({enabled=false,synthetic=false,frontendOrigin}={}){
  if(enabled!==true||synthetic!==true)return null; // no filesystem/database side effects when off
  if(process.env.NODE_ENV==='production')throw new Error('DEVELOPMENT_ONLY');
  loopback(frontendOrigin);const origins=localAllowedOrigins({BROKERDESK_LOCAL_FRONTEND_ORIGIN:frontendOrigin});
  const root=realpathSync(mkdtempSync(join(tmpdir(),'brokerdesk-synthetic-pdf-'))),paths=resolveDataPaths({BROKERDESK_DATA_DIR:root});
  const db=openDatabase(paths.database),repo=new LocalRepositories(db,paths),sessionId=randomUUID(),token=randomUUID(),events=new EventEmitter();
  let child,server,closing=false,closePromise;const active=new Set(),documentsBusy=new Set();
  async function close(){return closePromise??=(async()=>{
    closing=true;await Promise.allSettled([...active]);
    if(server?.listening)await new Promise((done,reject)=>server.close(e=>e?reject(e):done()));
    if(child&&child.exitCode===null&&child.signalCode===null){const stopped=once(child,'close');child.kill();await stopped;}
    db.close();
    if(resolve(paths.base)!==root||realpathSync(root)!==root||dirname(root)!==realpathSync(tmpdir())||!root.split(/[\\/]/).at(-1).startsWith('brokerdesk-synthetic-pdf-'))throw new Error('REFUSING_TEMP_CLEANUP');
    rmSync(root,{recursive:true,force:true});
  })();}
  try{
    initializeCurrentExtractionStore(db);
    const item=createBlankHabCase();repo.upsertCase({case:item},'CREATE_CASE');
    const bytes=readFileSync(join(project,'tests/fixtures/p0-v1/application.pdf'));
    const save=(id='SYNTHETIC_PDF',replace=null)=>repo.saveDocument(item.case_id,{id,fileName:'application.pdf',mimeType:'application/pdf',size:bytes.length,documentType:'OTHER',state:'UPLOADED',classification:{documentType:'OTHER',confidence:0,reason:'Synthetic development fixture only'},logicalDocuments:[]},bytes,'application.pdf',replace?'REPLACE_DOCUMENT':'UPLOAD_DOCUMENT',replace);
    save(); // Offline known synthetic seed. No upload/content endpoint in the new service.
    const localApiOrigin=`http://127.0.0.1:${await port()}`;
    child=spawn(process.execPath,['--experimental-transform-types','--disable-warning=ExperimentalWarning','local-server/server.mjs'],{cwd:project,windowsHide:true,stdio:['ignore','ignore','ignore'],env:{...process.env,NODE_ENV:'development',BROKERDESK_DATA_DIR:root,BROKERDESK_LOCAL_API_PORT:new URL(localApiOrigin).port,BROKERDESK_LOCAL_FRONTEND_ORIGIN:frontendOrigin,BROKERDESK_MODE:'auditor'}});
    let childError;child.on('error',e=>{childError=e;});
    let ready=false;for(let i=0;i<80;i++){
      if(childError)throw childError;if(child.exitCode!==null)throw new Error('SYNTHETIC_LOCAL_API_EXITED');
      try{ready=(await fetch(localApiOrigin+'/health',{signal:AbortSignal.timeout(1000)})).ok;if(ready)break;}catch{}
      await delay(100);
    }
    if(!ready)throw new Error('SYNTHETIC_LOCAL_API_UNAVAILABLE');
    function send(response,status,body,origin){const json=JSON.stringify(body);response.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store','Content-Length':Buffer.byteLength(json),...(origin?{'Access-Control-Allow-Origin':origin,Vary:'Origin'}:{})});response.end(json);}
    async function handle(request,response,match,origin){
      const [,caseId,documentId]=match;
      try{
        let current;
        if(request.method==='POST'){
          if(documentsBusy.has(documentId))return send(response,409,{error:'EXTRACTION_BUSY'},origin);
          documentsBusy.add(documentId);
          try{
            const parsing=extractAndPublishSavedDocument(repo,caseId,documentId);events.emit('parsing',{caseId,documentId});
            const publication=await parsing;current=readCurrentExtraction(repo,caseId,documentId);
            if(!current||current.id!==publication.id)return send(response,409,{error:'CURRENT_EXTRACTION_STALE'},origin);
          }finally{documentsBusy.delete(documentId);}
        }else current=readCurrentExtraction(repo,caseId,documentId);
        return send(response,200,metadata(current,documentId),origin);
      }catch(error){const code=Object.hasOwn(codes,error.code)?error.code:'EXTRACTION_UNAVAILABLE';
        const failure={error:code};
        if(error.currentExtraction){failure.commit_outcome=error.currentExtraction.commitOutcome;failure.operation_id=error.currentExtraction.operationId;}
        return send(response,codes[code]??503,failure,origin); // no raw exception, path or parser output; no automatic retry
      }
    }
    server=createServer((request,response)=>{
      request.resume();const origin=request.headers.origin;
      // Reuse local origin boundary, restricted further to this session's exact loopback frontend.
      if(closing||origin!==frontendOrigin||!origins.has(origin))return send(response,403,{error:'UNAVAILABLE'});
      const path=new URL(request.url??'/','http://127.0.0.1').pathname;
      const match=path.match(route), compare=path.match(compareRoute), sessionRoute=path==='/development/saved-pdf/session';
      if(!match&&!compare&&!sessionRoute)return send(response,404,{error:'UNAVAILABLE'},origin);
      if(request.method==='OPTIONS'){response.writeHead(204,{'Access-Control-Allow-Origin':origin,Vary:'Origin','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Headers':'Authorization,X-BrokerDesk-Development-Session','Cache-Control':'no-store'});return response.end();}
      if(request.headers.authorization!==`Bearer ${token}`||request.headers['x-brokerdesk-development-session']!==sessionId)return send(response,403,{error:'UNAVAILABLE'},origin);
      if(request.headers['transfer-encoding']||Number(request.headers['content-length']??0)!==0)return send(response,400,{error:'IDS_ONLY_REQUEST'},origin);
      if(sessionRoute)return request.method==='GET'?send(response,200,{session_id:sessionId,synthetic:true,local_api_origin:localApiOrigin},origin):send(response,405,{error:'UNAVAILABLE'},origin);
      if(compare){
        if(request.method!=='POST')return send(response,405,{error:'UNAVAILABLE'},origin);
        const task=compareSavedHabPdf(repo,compare[1],compare[2]).then(result=>send(response,200,{...result,document_id:compare[2]},origin));
        active.add(task);void task.then(()=>active.delete(task),()=>active.delete(task));return;
      }
      if(!['GET','POST'].includes(request.method))return send(response,405,{error:'UNAVAILABLE'},origin);
      const task=handle(request,response,match,origin);active.add(task);void task.finally(()=>active.delete(task));
    });
    await new Promise((done,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',done);});
    const baseUrl=`http://127.0.0.1:${server.address().port}`;
    const environment={NODE_ENV:'development',NEXT_PUBLIC_BROKERDESK_LOCAL_API_URL:localApiOrigin,NEXT_PUBLIC_BROKERDESK_SAVED_PDF_DEV:'true',NEXT_PUBLIC_BROKERDESK_SAVED_PDF_URL:baseUrl,NEXT_PUBLIC_BROKERDESK_SAVED_PDF_SESSION:sessionId,NEXT_PUBLIC_BROKERDESK_SAVED_PDF_TOKEN:token,NEXT_PUBLIC_BROKERDESK_SAVED_PDF_FRONTEND:frontendOrigin};
    return {root,paths,db,repo,caseId:item.case_id,save,events,close,environment,baseUrl,localApiOrigin,sessionId,token};
  }catch(error){await close();throw error;}
}
