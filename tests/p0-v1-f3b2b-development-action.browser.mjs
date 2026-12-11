// Actual IngestionPanel in a headless synthetic harness; no formal app desktop.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {writeFileSync,readFileSync,realpathSync,mkdtempSync,renameSync,rmSync} from 'node:fs';
import {join,dirname,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {createSyntheticSavedPdfDevelopment} from '../local-server/development-saved-pdf.mjs';
import {beginCurrentExtraction,readCurrentExtraction} from '../local-server/current-extraction-store.mjs';
import {createBlankHabCase} from '../lib/case-factories.ts';
import {extractImmutablePdfBytes} from '../local-server/saved-document-extraction.mjs';
const navigationOnly=process.argv.includes('--navigation-only');
const compareOnly=process.argv.includes('--simple-reread');
const {chromium}=compareOnly?{}:await import(pathToFileURL(process.argv[2]));
const output=process.argv[3],checks=[],pageErrors=[],requests=[],releaseWaits=[];
const bounded=(promise,label)=>Promise.race([promise,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(new Error('Bounded wait expired: '+label)),8000);timer.unref();})]);let session,browser,context;
const root=realpathSync(mkdtempSync(join(tmpdir(),'brokerdesk-action-browser-')));
const server=createServer((request,response)=>{
 const path=request.url==='/off'?'/off':request.url;
 if(path==='/pdf.worker.min.mjs'){response.writeHead(200,{'Content-Type':'text/javascript'});response.end(readFileSync(fileURLToPath(import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.min.mjs'))));}
 else if(path==='/bundle.js'||path==='/off.js'){response.writeHead(200,{'Content-Type':'text/javascript'});response.end(readFileSync(join(root,path.slice(1))));}
 else{response.writeHead(200,{'Content-Type':'text/html'});response.end(`<div id="root"></div><script type="module" src="${path==='/off'?'/off.js':'/bundle.js'}"></script>`);}
});
const check=name=>{checks.push(name);console.log('PASS '+name);};
try{
 await new Promise((done,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',done);});
 const front=`http://127.0.0.1:${server.address().port}`;
 session=await createSyntheticSavedPdfDevelopment({enabled:true,synthetic:true,frontendOrigin:front});
 const gold=JSON.parse(readFileSync('tests/fixtures/p0-v1/application.gold.json'));
 const record=session.repo.listDocuments(session.caseId)[0];
 session.repo.updateDocument(record.id,{...record,documentType:'HAB_APPLICATION',classification:{documentType:'HAB_APPLICATION',confidence:1,reason:'Synthetic cached-text application'},logicalDocuments:[{id:'SYNTHETIC_SECTION',physicalFileId:record.id,documentType:'HAB_APPLICATION',title:'Synthetic application',startPage:1,endPage:1,presenceStatus:'FOUND',parseStatus:'NOT_EVALUATED',validationStatus:'NOT_EVALUATED',classificationSource:'MANUAL'}],raw:{text:gold.pages[0].lines.join('\n')}}); // ordinary cached synthetic text for old Reparse
 if(compareOnly){
   const old=await extractImmutablePdfBytes(readFileSync('tests/fixtures/p0-v1/application.pdf'),record.id);
   old.analysis.parsedSources[0].data.propertyInsuredSince='2010-02-02';
   session.repo.updateDocument(record.id,old.analysis);
 }
 const initialDocument=session.repo.getDocument(record.id),initialCase=session.repo.getCase(session.caseId);
 const entry=join(root,'entry.tsx');
 writeFileSync(entry,`
 import React,{useState} from 'react';import{createRoot}from'react-dom/client';
 import{IngestionPanel}from ${JSON.stringify(resolve('components/ingestion-panel.tsx'))};
 import{HttpDocumentRepository}from ${JSON.stringify(resolve('lib/local-repositories.ts'))};
 const api=${JSON.stringify(session.localApiOrigin)},repo=new HttpDocumentRepository();
 function Harness(){const[records,setRecords]=useState([]),[caseId,setCaseId]=useState(${JSON.stringify(session.caseId)});
 window.selectCase=async id=>{const response=await fetch(api+'/cases/'+id+'/documents');setCaseId(id);setRecords(await response.json());};
 window.refreshDocuments=()=>window.selectCase(caseId);
 React.useEffect(()=>{void window.selectCase(caseId);},[]);
 return <IngestionPanel caseId={caseId} records={records} repository={repo} onChange={setRecords} onAudit={(action,id)=>(window.syntheticAudits??=[]).push([action,id])}/>;}
 createRoot(document.getElementById('root')).render(<Harness/>);`);
 const defines=Object.fromEntries(Object.entries(session.environment).map(([key,value])=>['process.env.'+key,JSON.stringify(value)]));
 for(const off of [false,true])await build({entryPoints:[entry],outfile:join(root,off?'off.js':'bundle.js'),absWorkingDir:process.cwd(),bundle:true,format:'esm',platform:'browser',jsx:'automatic',nodePaths:[resolve('node_modules')],tsconfig:resolve('tsconfig.json'),plugins:[{name:'vite-pdf-worker-assets',setup(b){b.onResolve({filter:/\\?(?:worker&url|raw)$/},args=>({path:args.path,namespace:'pdf-worker-asset'}));b.onLoad({filter:/.*/,namespace:'pdf-worker-asset'},args=>({contents:'export default '+JSON.stringify(args.path.endsWith('?raw')?readFileSync(fileURLToPath(import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.min.mjs')),'utf8'):'/pdf.worker.min.mjs'),loader:'js'}));}}],define:{...defines,'import.meta.env.DEV':'false','process.env.NEXT_PUBLIC_BROKERDESK_SAVED_PDF_DEV':JSON.stringify(off?'false':'true')}});
 if(compareOnly){
   const original=readFileSync(session.repo.documentPath(record.id).path);
   await checkSimpleInEdge(front,record.id);
   assert.equal(requests.filter(([,url])=>url.startsWith(session.baseUrl)).length,0);
   assert.equal(requests.filter(([method,url])=>method==='GET'&&url===session.localApiOrigin+'/documents/'+record.id+'/file').length,3);
   assert.equal(requests.filter(([method,url])=>method==='PUT'&&url===session.localApiOrigin+'/documents/'+record.id).length,1);
   assert.equal(session.repo.listDocuments(session.caseId).find(d=>d.id===record.id).parsedSources[0].data.propertyInsuredSince,'2020-06-01');
   assert.deepEqual(session.repo.getCase(session.caseId),initialCase);
   assert.deepEqual(readFileSync(session.repo.documentPath(record.id).path),original);
   assert.equal(readCurrentExtraction(session.repo,session.caseId,record.id),null);
   assert.deepEqual(pageErrors,[]);
   check('upload reads automatically; one Re-read fetches original bytes, not the old extracted date; original and Case unchanged');
 }else{
 browser=await chromium.launch({channel:'chrome',headless:true});context=await browser.newContext();
 const page=await context.newPage();page.on('pageerror',e=>pageErrors.push(e.message));
 page.on('request',r=>{if(r.url().startsWith(session.baseUrl))requests.push([r.method(),r.url()]);});
 const button=()=>page.getByRole('button',{name:'Re-extract from saved PDF',exact:true});
 const status=()=>page.locator('.saved-pdf-development-action [role=status]');
 const waitStatus=async text=>{await page.waitForFunction(text=>document.querySelector('.saved-pdf-development-action [role=status]')?.textContent?.includes(text),text);};
 const target=session.baseUrl+'/development/saved-pdf/cases/'+session.caseId+'/documents/'+(navigationOnly?record.id:'SYNTHETIC_REPLACEMENT');
 if(!navigationOnly){
 await page.goto(front+'/off');await button().waitFor();assert(await button().isDisabled());assert.equal(requests.length,0);
 assert.equal(await page.getByRole('button',{name:'Reparse saved text (local)',exact:true}).count(),1);
 check('off/default application action disabled, makes no protected requests; original local Reparse remains');
 await page.goto(front+'/');await button().waitFor();await page.waitForFunction(()=>!Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='Re-extract from saved PDF')?.disabled);
 let continueSession,sessionHeld;const sessionRelease=new Promise(done=>{continueSession=done;}),sessionHolding=new Promise(done=>{sessionHeld=done;});
 await page.route(session.baseUrl+'/development/saved-pdf/session',async route=>{const response=await route.fetch();sessionHeld();await sessionRelease;await route.fulfill({response});});
 releaseWaits.push(continueSession);await button().click();console.log('First click status: '+await status().innerText());console.log('First click protected request count: '+requests.length);await bounded(sessionHolding,'session request');assert(await button().isDisabled());assert.match(await status().innerText(),/Running/);continueSession();
 await waitStatus('Completed as unverified');await page.unroute(session.baseUrl+'/development/saved-pdf/session');
 const saved=readCurrentExtraction(session.repo,session.caseId,record.id);assert(saved);assert.equal(saved.result.processing_status,'SERVER_PROCESSED');assert.equal(saved.result.extraction_input_sha256,gold.sha256);
 assert.equal(saved.business_evidence_eligible,false);assert.equal(saved.execution_authorized,false);
 assert.deepEqual(session.repo.getDocument(record.id),initialDocument);assert.deepEqual(session.repo.getCase(session.caseId),initialCase);
 assert.equal(requests.filter(([method,url])=>method==='POST'&&url.endsWith('/'+record.id)).length,1);
 const readResponse=await page.request.get(session.baseUrl+'/development/saved-pdf/cases/'+session.caseId+'/documents/'+record.id,{headers:{Origin:front,Authorization:'Bearer '+session.token,'X-BrokerDesk-Development-Session':session.sessionId}});
 assert.equal(readResponse.status(),200);const summary=await readResponse.json();
 assert.deepEqual(Object.keys(summary).sort(),['status','document_id','publication_id','version_id','state_revision','generation','business_evidence_eligible','execution_authorized'].sort());assert.equal(summary.publication_id,saved.id);
 check('actual panel action publishes real saved PDF, reads current binding, returns metadata only and changes no legacy/Case data');
 const postCount=requests.filter(([m])=>m==='POST').length;
 const reparsedResponse=page.waitForResponse(r=>r.request().method()==='PUT'&&r.url()===session.localApiOrigin+'/documents/'+record.id);
 await page.getByRole('button',{name:'Reparse saved text (local)',exact:true}).click();assert.equal((await reparsedResponse).status(),200);
 assert.equal(session.repo.listDocuments(session.caseId)[0].parsed?.data.namedInsured,gold.fields.namedInsured.value);assert.equal(requests.filter(([m])=>m==='POST').length,postCount);
 assert.equal(await page.getByRole('button',{name:'Regenerate OCR (local CPU)',exact:true}).count(),1);
 check('existing Reparse executes cached-text parser/persistence without protected POST; OCR action label retained');
 const started=once(session.events,'parsing'),oldResponse=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().startsWith(session.baseUrl));
 await button().click();await bounded(started,'real parsing start');session.save('SYNTHETIC_REPLACEMENT',record.id);await page.evaluate(()=>window.refreshDocuments());
 assert.equal((await oldResponse).status(),404);await page.waitForFunction(()=>document.querySelectorAll('.ingestion-record').length===1);
 assert(!(await status().innerText()).includes('Completed'));assert.equal(readCurrentExtraction(session.repo,session.caseId,'SYNTHETIC_REPLACEMENT'),null);
 check('ordinary replacement during real parse rejects retired document; panel never paints its delayed completion on replacement');
 let release;const released=new Promise(done=>{release=done;});let held;const heldResponse=new Promise(done=>{held=done;});

 await page.route(target,async route=>{if(route.request().method()!=='POST')return route.continue();const response=await route.fetch();held();await released;await route.fulfill({response});});
 releaseWaits.push(release);await button().click();await bounded(heldResponse,'held publication');beginCurrentExtraction(session.repo,session.caseId,'SYNTHETIC_REPLACEMENT');release();await waitStatus('Stale / changed');
 assert.equal(readCurrentExtraction(session.repo,session.caseId,'SYNTHETIC_REPLACEMENT'),null);await page.unroute(target);
 check('normal delayed POST after newer generation cannot display completion; current GET remains pending');
 }else{await page.goto(front+'/');await button().waitFor();await page.waitForFunction(()=>!document.querySelector('.saved-pdf-development-action button')?.disabled);}
 const second=createBlankHabCase();session.repo.upsertCase({case:second},'CREATE_CASE');
 const pdf=readFileSync('tests/fixtures/p0-v1/application.pdf');session.repo.saveDocument(second.case_id,{id:'SECOND_PDF',fileName:'second.pdf',mimeType:'application/pdf',size:pdf.length,documentType:'OTHER',state:'UPLOADED',classification:{documentType:'OTHER',confidence:0,reason:'Synthetic second Case'},logicalDocuments:[]},pdf,'second.pdf');
 let resume,hold,delivered;const resumed=new Promise(done=>{resume=done;}),holding=new Promise(done=>{hold=done;}),delivery=new Promise(done=>{delivered=done;});
 await page.route(target,async route=>{if(route.request().method()!=='POST')return route.continue();const response=await route.fetch();hold();await resumed;await route.fulfill({response});delivered();});
 releaseWaits.push(resume);await button().click();await bounded(holding,'navigation publication');await page.evaluate(id=>window.selectCase(id),second.case_id);resume();await bounded(delivery,'navigation response delivery');await page.unroute(target);
 const secondName=session.repo.listDocuments(second.case_id)[0].currentFileName;
 await page.waitForFunction(name=>document.querySelector('.ingestion-record strong')?.textContent===name,secondName);
 assert(!(await status().innerText()).includes('Completed'));assert.equal(readCurrentExtraction(session.repo,second.case_id,'SECOND_PDF'),null);assert(readCurrentExtraction(session.repo,session.caseId,navigationOnly?record.id:'SYNTHETIC_REPLACEMENT'));
 check('Case/navigation change ignores completed but delayed old response; other Case has no adopted result');
 assert.deepEqual(pageErrors,[]);check('headless application action checks have no uncaught browser error');
 writeFileSync(join(output,navigationOnly?'browser-navigation-results.json':'browser-results.json'),JSON.stringify({checks,pageErrors,worker_jobs:navigationOnly?1:4,protectedRequests:requests.map(([method,url])=>({method,path:new URL(url).pathname}))},null,2));
 }
}catch(error){console.error('Headless completed checkpoints: '+checks.join(' | '));console.error('Protected request methods/paths: '+JSON.stringify(requests.map(([m,u])=>[m,new URL(u).pathname])));throw error;}
finally{
 for(const release of releaseWaits)release();
 await context?.close();await browser?.close();await session?.close();
 if(server.listening)await new Promise(done=>server.close(done));
 if(dirname(root)!==realpathSync(tmpdir())||!root.split(/[\\/]/).at(-1).startsWith('brokerdesk-action-browser-'))throw new Error('REFUSING_BROWSER_TEMP_CLEANUP');
 rmSync(root,{recursive:true,force:true});
}

async function checkSimpleInEdge(front,documentId){
 const exe=process.env.BROKERDESK_TEST_EDGE_EXE||'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
 const profile=join(root,'edge-comparison-test');
 const child=spawn(exe,['--headless=new','--disable-gpu','--no-first-run','--disable-background-networking','--remote-debugging-port=0',`--user-data-dir=${profile}`,'about:blank'],{windowsHide:true,stdio:'ignore'});
 let socket,launchError,seq=0;
 child.on('error',error=>{launchError=error;});
 const pause=ms=>new Promise(done=>setTimeout(done,ms));
 async function waitFor(fn,label){for(let i=0;i<200;i++){const value=await fn();if(value)return value;await pause(100);}throw new Error('Timed out: '+label);}
 try{
  const port=await waitFor(()=>{if(launchError)throw launchError;try{return Number(readFileSync(join(profile,'DevToolsActivePort'),'utf8').split('\n')[0]);}catch{return 0;}},'temporary Edge session');
  const tabs=await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  socket=new WebSocket(tabs.find(t=>t.type==='page').webSocketDebuggerUrl);
  const opened=new Promise((done,reject)=>{socket.addEventListener('open',done,{once:true});socket.addEventListener('error',reject,{once:true});});await bounded(opened,'Edge connection');
  const pending=new Map();
  socket.addEventListener('message',event=>{
   const msg=JSON.parse(event.data),entry=pending.get(msg.id);
   if(entry){pending.delete(msg.id);if(msg.error)entry.reject(new Error(msg.error.message));else entry.done(msg.result);}
   if(msg.method==='Runtime.exceptionThrown')pageErrors.push(msg.params.exceptionDetails.text);
   if(msg.method==='Network.requestWillBeSent'&&(msg.params.request.url.startsWith(session.baseUrl)||msg.params.request.url.startsWith(session.localApiOrigin))){
    requests.push([msg.params.request.method,msg.params.request.url]);
   }
  });
  const cdp=(method,params={})=>bounded(new Promise((done,reject)=>{const id=++seq;pending.set(id,{done,reject});socket.send(JSON.stringify({id,method,params}));}),method);
  await cdp('Runtime.enable');await cdp('Network.enable');
  const evaluate=async expression=>(await cdp('Runtime.evaluate',{expression,returnByValue:true})).result.value;
  await cdp('Page.navigate',{url:front+'/off'});
  await waitFor(()=>evaluate("!!document.querySelector('.ingestion-record')"),'ordinary attachment panel');
  await evaluate("window._testAlerts=[];window.alert=message=>window._testAlerts.push(String(message));");
  const buttons=await evaluate("[...document.querySelectorAll('.ingestion-record:first-of-type button')].map(b=>b.textContent.trim())");
  assert.equal(buttons.filter(b=>b==='Re-read file').length,1);
  assert(!buttons.some(b=>/Reparse|Compare saved|Re-extract|Regenerate OCR|OCR missing/.test(b)));
  await evaluate("[...document.querySelectorAll('.ingestion-record:first-of-type button')].find(b=>b.textContent.trim()==='Re-read file').click()");
  await waitFor(async()=>{assert.deepEqual(await evaluate('window._testAlerts'),[]);return session.repo.listDocuments(session.caseId).find(d=>d.id===documentId)?.parsedSources?.[0]?.data.propertyInsuredSince==='2020-06-01';},'PDF re-read persisted from original');
  await waitFor(()=>evaluate("[...document.querySelectorAll('.ingestion-record:first-of-type button')].some(b=>b.textContent.trim()==='Re-read file'&&!b.disabled)"),'re-read released');
  async function uploadFixture(name,filename){
    const pdf=readFileSync('tests/fixtures/p0-v1/'+name+'.pdf').toString('base64');
    await evaluate(`(()=>{const dt=new DataTransfer();dt.items.add(new File([Uint8Array.from(atob('${pdf}'),c=>c.charCodeAt(0))],'${filename}',{type:'application/pdf'}));
      const input=document.querySelector('input[type=file]');input.files=dt.files;input.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  }
  await uploadFixture('application','synthetic-upload.pdf');
  await waitFor(()=>session.repo.listDocuments(session.caseId).find(d=>d.originalFileName==='synthetic-upload.pdf')?.parsedSources?.[0]?.data.propertyInsuredSince==='2020-06-01','automatic PDF upload reading');
  await waitFor(()=>evaluate("document.querySelector('.upload-zone')?.getAttribute('aria-busy')==='false'"),'native upload finished');
  await uploadFixture('scan','synthetic-unsigned-scan.pdf');
  const scan=await waitFor(()=>{const r=session.repo.listDocuments(session.caseId).find(d=>d.originalFileName==='synthetic-unsigned-scan.pdf');return r?.state==='NEEDS_REVIEW'&&r;},'unsigned scan stays in review');
  await waitFor(()=>evaluate("[...document.querySelectorAll('.ingestion-record')].some(card=>card.textContent.includes('synthetic-unsigned-scan.pdf')&&card.querySelector('.extraction-summary')?.textContent==='Needs review.')"),'manual-review message in attachment results');
  assert.deepEqual(readFileSync(session.repo.documentPath(scan.id).path),readFileSync('tests/fixtures/p0-v1/scan.pdf'));
  const button="[...document.querySelectorAll('.ingestion-record:first-of-type button')].find(b=>b.textContent.trim()==='Re-read file')";
  const readButton=()=>waitFor(()=>evaluate(`!(${button}).disabled`),'original re-read is available');
  const summary="document.querySelector('.ingestion-record:first-of-type .extraction-summary')?.textContent";
  const saved=session.repo.documentPath(documentId), original=readFileSync(saved.path);
  const before=session.repo.getDocument(documentId);
  await readButton();
  try{
    writeFileSync(saved.path,readFileSync('tests/fixtures/p0-v1/scan.pdf'));
    await evaluate(`(${button}).click()`);
    await waitFor(async()=>String(await evaluate(summary)).includes('saved original has changed'),'changed original remains in review');
    assert.deepEqual(session.repo.getDocument(documentId),before);
  }finally{writeFileSync(saved.path,original);}
  await readButton();
  const parked=saved.path+'.synthetic-missing';
  renameSync(saved.path,parked);
  try{
    await evaluate(`(${button}).click()`);
    await waitFor(async()=>String(await evaluate(summary)).includes('Could not read the saved original'),'missing original remains in review');
    assert.deepEqual(session.repo.getDocument(documentId),before);
  }finally{renameSync(parked,saved.path);}

  const uploaded=session.repo.listDocuments(session.caseId).find(d=>d.originalFileName==='synthetic-upload.pdf');
  const replacementName='synthetic-replacement.pdf';
  const payload=readFileSync('tests/fixtures/p0-v1/application.pdf').toString('base64');
  await evaluate(`(()=>{
    const original=HTMLInputElement.prototype.click;
    HTMLInputElement.prototype.click=function(){
      if(this.type!=='file'||this.isConnected)return original.call(this);
      HTMLInputElement.prototype.click=original;
      const dt=new DataTransfer();dt.items.add(new File([Uint8Array.from(atob('${payload}'),c=>c.charCodeAt(0))],'${replacementName}',{type:'application/pdf'}));
      this.files=dt.files;this.dispatchEvent(new Event('change',{bubbles:true}));
    };
    const card=[...document.querySelectorAll('.ingestion-record')].find(card=>card.textContent.includes('synthetic-upload.pdf'));
    [...card.querySelectorAll('button')].find(button=>button.textContent.trim()==='Replace').click();
  })()`);
  const replacement=await waitFor(()=>{
    const record=session.repo.listDocuments(session.caseId).find(d=>d.originalFileName===replacementName);
    return record?.packageProgress?.status==='COMPLETE'&&record;
  },'replacement uses package analyzer');
  assert.notEqual(replacement.id,uploaded.id);
  assert.equal(replacement.sourceHash,uploaded.sourceHash);
  assert.equal(session.repo.listDocuments(session.caseId).some(d=>d.id===uploaded.id),false);
  await waitFor(()=>evaluate(`[...document.querySelectorAll('.ingestion-record')].some(card=>card.textContent.includes('${replacementName}')&&[...card.querySelectorAll('button')].some(button=>button.textContent.trim()==='Re-read file'&&!button.disabled))`),'replacement can re-read immediately without reopening');
  console.log('PASS replace picker uses package extraction, saves digest, and enables re-read immediately');

  const second=createBlankHabCase();session.repo.upsertCase({case:second},'CREATE_CASE');
  await evaluate(`(()=>{
    const original=window.fetch;
    window.fetch=async function(url,init){
      if(init?.method==='POST'&&String(url).endsWith('/cases/${session.caseId}/documents')){
        window.fetch=original;
        await new Promise(resolve=>{window.releaseSyntheticUpload=resolve;});
      }
      return original.call(this,url,init);
    };
  })()`);
  await uploadFixture('application','synthetic-late-upload.pdf');
  await waitFor(()=>evaluate('Boolean(window.releaseSyntheticUpload)'),'first case upload suspended');
  await evaluate(`void window.selectCase('${second.case_id}')`);
  await waitFor(()=>evaluate("!document.querySelector('.ingestion-record')"),'second case selected with no attachments');
  await evaluate('window.releaseSyntheticUpload()');
  await waitFor(()=>session.repo.listDocuments(session.caseId).some(d=>d.originalFileName==='synthetic-late-upload.pdf'&&d.packageProgress?.status==='COMPLETE'),'late upload persisted only for first case');
  await waitFor(()=>evaluate("document.querySelector('.upload-zone')?.getAttribute('aria-busy')==='false'"),'late upload callback finished');
  assert.equal(await evaluate("Boolean(document.querySelector('.ingestion-record'))"),false);
  assert.deepEqual(session.repo.listDocuments(second.case_id),[]);
  console.log('PASS delayed upload completes in its own case and never paints attachments on the selected case');

  const correctionId='SYNTHETIC_CORRECTION';
  const syntheticText=Buffer.from('SYNTHETIC ONLY');
  session.repo.saveDocument(second.case_id,{
    id:correctionId,fileName:'synthetic-correction.txt',mimeType:'text/plain',size:syntheticText.length,
    state:'PARSED',documentType:'OTHER',classification:{documentType:'OTHER',confidence:1,reason:'Synthetic test'},
    parsed:{documentId:correctionId,documentType:'OTHER',parsedAt:new Date().toISOString(),confidence:1,
      data:{note:'SYNTHETIC ORIGINAL VALUE'},warnings:[],fieldEvidence:{}},
  },syntheticText,'synthetic-correction.txt');
  await evaluate('void window.refreshDocuments()');
  const correctButton="[...document.querySelectorAll('.ingestion-record button')].find(b=>b.textContent.trim()==='Correct')";
  await waitFor(()=>evaluate(`Boolean(${correctButton})`),'manual correction action');
  const savedValue=()=>session.repo.listDocuments(second.case_id)[0].parsed.data.note;
  await evaluate(`(()=>{
    const original=window.fetch;
    window.fetch=async function(url,init){
      if(init?.method==='PUT'&&String(url).endsWith('/documents/${correctionId}')){
        window.fetch=original;
        return new Response(JSON.stringify({error:'Synthetic save error'}),{status:503,headers:{'Content-Type':'application/json'}});
      }
      return original.call(this,url,init);
    };
    const answers=['note','SYNTHETIC FAILED VALUE'];window.prompt=()=>answers.shift();
    (${correctButton}).click();
  })()`);
  await waitFor(()=>evaluate("window._testAlerts.some(message=>message.includes('Could not save the correction'))"),'rejected correction is reported');
  assert.equal(savedValue(),'SYNTHETIC ORIGINAL VALUE');
  assert(!await evaluate("document.querySelector('.ingestion-record').textContent.includes('SYNTHETIC FAILED VALUE')"));
  assert.deepEqual(await evaluate('window.syntheticAudits??[]'),[]);
  await evaluate(`(()=>{
    const original=window.fetch;
    window.fetch=async function(url,init){
      if(init?.method==='PUT'&&String(url).endsWith('/documents/${correctionId}')){
        window.fetch=original;
        await new Promise(resolve=>{window.releaseSyntheticCorrection=resolve;});
      }
      return original.call(this,url,init);
    };
    const answers=['note','SYNTHETIC SAVED VALUE'];window.prompt=()=>answers.shift();
    (${correctButton}).click();
  })()`);
  await waitFor(()=>evaluate('Boolean(window.releaseSyntheticCorrection)'),'manual correction held before persistence');
  assert.equal(savedValue(),'SYNTHETIC ORIGINAL VALUE');
  assert(!await evaluate("document.querySelector('.ingestion-record').textContent.includes('SYNTHETIC SAVED VALUE')"));
  assert.deepEqual(await evaluate('window.syntheticAudits??[]'),[]);
  await evaluate('window.releaseSyntheticCorrection()');
  await waitFor(()=>evaluate("document.querySelector('.ingestion-record').textContent.includes('SYNTHETIC SAVED VALUE')"),'saved correction published');
  assert.equal(savedValue(),'SYNTHETIC SAVED VALUE');
  assert.deepEqual(await evaluate('window.syntheticAudits'),[['OCR_CORRECTION',correctionId]]);
  console.log('PASS correction and its audit publish only after persistence succeeds; rejection keeps old value');
 }finally{
  socket?.close();if(child.pid&&child.exitCode===null&&child.signalCode===null){const closed=once(child,'close');child.kill();await bounded(closed,'stop temporary Edge');}
 }
}
