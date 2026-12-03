// Current default v0.3 app endpoints, distinct disposable Broker/Auditor stores. Normal fixtures only.
import test from 'node:test';import assert from 'node:assert/strict';import{spawn}from'node:child_process';import{once}from'node:events';import{createServer}from'node:net';import{mkdtempSync,realpathSync,rmSync,readFileSync}from'node:fs';import{join,dirname}from'node:path';import{tmpdir}from'node:os';import{createHash}from'node:crypto';
import{openDatabase}from'../local-server/database.mjs';import{resolveDataPaths}from'../local-server/paths.mjs';import{LocalRepositories}from'../local-server/repositories.mjs';import{createBlankCaseForType}from'../lib/new-case.ts';import{readBdzip}from'../local-server/bdzip.mjs';import{buildAuditorWorksheet}from'../lib/auditor-worksheet.ts';import{deriveStatus}from'../lib/rule-engine.ts';
import{sameDaySignatureContext}from'../lib/keyin-date-review.ts';
const bytes=readFileSync('tests/fixtures/p0-v1/application.pdf'),hash=b=>createHash('sha256').update(b).digest('hex'),broker={id:'PILOT-BROKER-1',name:'Synthetic Broker'};
async function port(){const s=createServer();await new Promise(done=>s.listen(0,'127.0.0.1',done));const n=s.address().port;await new Promise(done=>s.close(done));return n;}
async function api(paths,mode){const origin='http://127.0.0.1:'+await port(),child=spawn(process.execPath,['--experimental-transform-types','--disable-warning=ExperimentalWarning','local-server/server.mjs'],{cwd:process.cwd(),windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,BROKERDESK_DATA_DIR:paths.base,BROKERDESK_LOCAL_API_PORT:new URL(origin).port,BROKERDESK_MODE:mode,BROKERDESK_REVIEWED_KEYIN_V04:'0'}});let log='';child.stdout.on('data',b=>log+=b);child.stderr.on('data',b=>log+=b);const closed=once(child,'close');for(let i=0;i<100;i++){if(child.exitCode!==null)throw Error(log);try{if((await fetch(origin+'/health')).ok)return{origin,log:()=>log,async close(){if(child.exitCode===null){child.kill();await closed;}}};}catch{}await new Promise(r=>setTimeout(r,100));}child.kill();await closed;throw Error('Isolated API not ready: '+log);}
const send=(origin,path,body,method='POST')=>fetch(origin+path,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
function seed(repo,kind){const auto=kind==='AUTO',item=createBlankCaseForType(kind),prefix='SYN_'+kind,propertyType={HAB:'Homeowner',CONDO:'Condo',TENANT:'Tenant'}[kind];item.insured.name='SYNTHETIC '+prefix+' PERSON';Object.assign(item.policy,{company:'Pembridge',client_code:'SYN'+prefix,effective_date:'2026-12-01'});if(auto){const vin='SYNTHETICVIN00001';item.vehicles=[{id:'V-1',vin,year:2026,make:'SYNTHETIC',model:'TEST',owned:true,leased:false,ownership:{received:true,vin,year:2026,make:'SYNTHETIC',model:'TEST',registered_owner:item.insured.name,address:'1 Synthetic Road',leased:false,lessor:null,lienholder:null}}];item.drivers=[{id:'D-1',name:'SYNTHETIC DRIVER',licence_number:'SYN-D1',relationship:'Insured',principal:true,percentage_use:100,mvr_received:'2026-11-30',telematics:{enabled:false,app:'',phone:'',email:'',discount_percent:0},convictions:[],g1_date:'',g2_date:'',g_date:''}];}else Object.assign(item.habitational_risk,{risk_address:'1 Synthetic '+propertyType+' Road',policy_type:propertyType});item.documents=item.documents.map(row=>({...row,received:true}));repo.upsertCase({case:item},'CREATE_CASE');
 const docs=[['APP',auto?'AUTO_APPLICATION':'HAB_APPLICATION'],['QUOTE',auto?'AUTO_QUOTE':'HAB_QUOTE'],...(auto?[['OWN','OWNERSHIP'],['MVR','MVR'],['DASH','DASH']]:[])];for(const[name,type]of docs){const id=prefix+'_'+name,documentBytes=name==='QUOTE'?readFileSync('tests/fixtures/p0-v1/quote.pdf'):bytes;repo.saveDocument(item.case_id,{id,fileName:id+'.pdf',mimeType:'application/pdf',size:documentBytes.length,documentType:type,state:'PARSED',classification:{documentType:type,confidence:1,reason:'Synthetic ordinary manual entry'},logicalDocuments:[{id:id+'S',physicalFileId:id,documentType:type,title:name,presenceStatus:'FOUND',parseStatus:'PARSED',validationStatus:'VALID',classificationSource:'MANUAL',startPage:1,endPage:1,...(name==='MVR'||name==='DASH'?{subjectType:'DRIVER',subjectId:'D-1'}:{})}]},documentBytes,id+'.pdf');}
 if(auto){const own=repo.listDocuments(item.case_id).find(d=>d.id===prefix+'_OWN');repo.updateDocument(own.id,{...own,parsedSources:[{documentId:own.id,logicalDocumentId:own.id+'S',documentType:'OWNERSHIP',parsedAt:new Date().toISOString(),confidence:1,data:{vin:item.vehicles[0].vin},warnings:[],fieldEvidence:{}}]});}
 repo.saveSignedCase(item.case_id,{...repo.getCase(item.case_id),signed_document_id:prefix+'_APP',signed_logical_document_id:prefix+'_APPS'},'SIGNED_VERIFIED',{verificationMethod:'BROKER_MANUAL'});repo.saveNamedInsuredComparison(item.case_id,{verified:true,applicationDocumentId:prefix+'_APP',applicationLogicalDocumentId:prefix+'_APPS',quoteDocumentId:prefix+'_QUOTE',quoteLogicalDocumentId:prefix+'_QUOTES',applicationNames:[item.insured.name],quoteNames:[item.insured.name]});
 for(const[kind,name,date]of[['signature','APP',auto?'2026-11-30':'2026-12-01'],['quote','QUOTE','2026-11-30']])repo.saveKeyInDateEvidence(item.case_id,{action:'verify',kind,date,same_policy:true,completed_signature:kind==='signature',documentId:prefix+'_'+name,logicalDocumentId:prefix+'_'+name+'S',evidence_page:1});return{item,auto,prefix,docs};}

test('current Broker to Auditor HTTP handoff keeps Homeowner/Condo/Tenant and Auto sources, date uncertainty and same-day acknowledgment and explicit Key-in transitions separate',async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'brokerdesk-current-handoff-'))),bp=resolveDataPaths({BROKERDESK_DATA_DIR:join(root,'broker')}),ap=resolveDataPaths({BROKERDESK_DATA_DIR:join(root,'auditor')}),bdb=openDatabase(bp.database),adb=openDatabase(ap.database),br=new LocalRepositories(bdb,bp),ar=new LocalRepositories(adb,ap);let bs,as;
 try{const cases=['HAB','CONDO','TENANT','AUTO'].map(kind=>seed(br,kind));bs=await api(bp,'broker');as=await api(ap,'auditor');assert.notEqual(bp.database,ap.database);
 for(const c of cases){const before=br.getCase(c.item.case_id),exported=await send(bs.origin,'/cases/'+c.item.case_id+'/bdzip',{broker});assert.equal(exported.status,200,exported.status===200?'':await exported.text());const archive=Buffer.from(await exported.arrayBuffer()),files=readBdzip(archive),manifest=JSON.parse(files.get('manifest.json'));assert.equal(manifest.package_version,'0.3-pilot');const filename=exported.headers.get('content-disposition').match(/filename="([^"]+)"/)[1];assert.match(filename,c.auto?/-auto\.bdzip$/ : /-home\.bdzip$/);
 const importedResponse=await fetch(as.origin+'/submissions/import?filename='+encodeURIComponent(filename),{method:'POST',body:archive});if(importedResponse.status!==201)console.error(as.log());assert.equal(importedResponse.status,201,importedResponse.status===201?'':await importedResponse.text());const imported=await importedResponse.json(),id=imported.case_id,item=ar.getCase(id),records=ar.listDocuments(id);assert.equal(item.case_type,c.item.case_type);assert.equal(item.status,'in_review');const inbox=await(await fetch(as.origin+'/inbox?system=new-business')).json();assert.equal(inbox.find(r=>r.case_id===id)?.status,'pending');assert.equal(inbox.find(r=>r.case_id===id)?.case_type,item.case_type);const claimed=await send(as.origin,'/inbox/'+imported.package_id+'/claim',{});assert.equal(claimed.status,200);assert.equal((await claimed.json()).status,'in_progress');assert.equal(ar.getCase(id).status,'in_review');assert.equal(item.signed_verified_at,before.signed_verified_at);assert(item.submission_origin);assert.equal(adb.prepare("SELECT count(*) AS n FROM audit_events WHERE case_id=? AND action='SIGNED_VERIFIED'").get(id).n,0);
 assert.equal(records.length,c.docs.length);for(const r of records){assert(!br.listDocuments(c.item.case_id).some(old=>old.id===r.id));const original=br.listDocuments(c.item.case_id).find(old=>old.fileName===r.fileName);assert(original);assert.equal(r.documentType,original.documentType);assert.equal(r.sourceHash,original.sourceHash);assert.equal(r.sourceHash,hash(readFileSync(br.documentPath(original.id).path)));assert.deepEqual(readFileSync(ar.documentPath(r.id).path),readFileSync(br.documentPath(original.id).path));assert(r.logicalDocuments.every(s=>s.physicalFileId===r.id));}assert(records.some(r=>r.id===item.signed_document_id));for(const row of item.keyin_date_evidence){assert(records.some(r=>r.id===row.document_id));assert.equal(row.source_sha256,records.find(r=>r.id===row.document_id).sourceHash);}
 assert.equal(buildAuditorWorksheet(item,records).kind,c.auto?'new-auto':'new-home');if(c.auto)assert.equal(item.vehicles[0].vin,c.item.vehicles[0].vin);else{assert.equal(item.habitational_risk.policy_type,c.item.habitational_risk.policy_type);assert.equal(item.vehicles.length,0);}
 let review=await(await fetch(as.origin+'/cases/'+id+'/keyin-date-review')).json();assert.equal(review.status,c.auto?'UNVERIFIED':'REVIEW');assert.equal(review.can_continue,false);assert.equal(deriveStatus(item,[],review),'needs_confirmation');assert.equal(review.findings.some(f=>f.kind==='mvr'),c.auto);if(c.auto)assert.equal(review.findings.find(f=>f.kind==='mvr').status,'UNVERIFIED');
 if(!c.auto){const mvr=await send(as.origin,'/cases/'+id+'/keyin-date-evidence',{action:'verify',kind:'mvr',date:'2026-11-30',same_policy:true,driver_confirmed:true,driver_key:'D-1'});assert.equal(mvr.status,400);assert.match((await mvr.json()).error,/does not apply to Home/);}
 if(!c.auto)for(const status of ['ready_to_key_in','keyed']){const denied=await send(as.origin,'/cases/'+id,{case:{...ar.getCase(id),status}},'PUT');assert.equal(denied.status,409);assert.match((await denied.json()).error,/SAME-DAY SIGNATURE \/ WARNING/);}assert.equal(ar.getCase(id).status,'in_review');
 const target=records.find(r=>r.documentType===(c.auto?'MVR':'HAB_APPLICATION')),request=c.auto?{action:'verify',kind:c.auto?'mvr':'signature',date:'2026-11-30',same_policy:true,documentId:target.id,logicalDocumentId:target.logicalDocuments[0].id,evidence_page:1,...(c.auto?{driver_key:'D-1',driver_confirmed:true}:{completed_signature:true})}:{action:'override_same_day',reason:'Synthetic Auditor reviewed same-day exception',context:sameDaySignatureContext(ar.getCase(id))};const confirmed=await send(as.origin,'/cases/'+id+'/keyin-date-evidence',request);assert.equal(confirmed.status,200,confirmed.status===200?'':await confirmed.text());review=await(await fetch(as.origin+'/cases/'+id+'/keyin-date-review')).json();assert.equal(review.status,c.auto?'PASS':'REVIEW');assert.equal(review.can_continue,true);assert.equal(ar.getCase(id).status,'in_review','date evidence alone must not mark Ready/Keyed');for(const status of ['ready_to_key_in','keyed']){const set=await send(as.origin,'/cases/'+id,{case:{...ar.getCase(id),status}},'PUT');assert.equal(set.status,200,set.status===200?'':await set.text());assert.equal(ar.getCase(id).status,status);}assert.equal(adb.prepare('SELECT status FROM inbox_tasks WHERE package_id=?').get(imported.package_id).status,'in_progress');const completed=await send(as.origin,'/inbox/'+imported.package_id+'/complete',{});assert.equal(completed.status,200);assert.equal((await completed.json()).status,'completed');assert.equal(ar.getCase(id).status,'keyed');assert.deepEqual(br.getCase(c.item.case_id),before);console.log('PASS combined '+c.item.case_type+': separate store, exact bytes/remapped sources, pending then explicit Ready/Keyed');
 }assert.equal(ar.listCases().length,4);
 }finally{await bs?.close();await as?.close();bdb.close();adb.close();assert.equal(dirname(root),realpathSync(tmpdir()));assert(root.split(/[\\/]/).at(-1).startsWith('brokerdesk-current-handoff-'));rmSync(root,{recursive:true,force:true});}
});

test('HAB mortgage discrepancy points to remapped original pages after handoff; replacement clears only the stale conflict',async()=>{
 const {makePdf,nodePdfAdapter}=await import('./helpers/p0-v1-pdf.mjs');
 const {analyzePdfPackage}=await import('../lib/package-analysis.ts');
 const {reconcileDocumentsIntoCase}=await import('../lib/reconciliation.ts');
 const {runRules}=await import('../lib/rule-engine.ts');
 const root=realpathSync(mkdtempSync(join(tmpdir(),'brokerdesk-hab-mortgage-handoff-')));
 const bp=resolveDataPaths({BROKERDESK_DATA_DIR:join(root,'broker')}),ap=resolveDataPaths({BROKERDESK_DATA_DIR:join(root,'auditor')});
 const bdb=openDatabase(bp.database),adb=openDatabase(ap.database),br=new LocalRepositories(bdb,bp),ar=new LocalRepositories(adb,ap);
 let bs,as;
 const primary='15 Mock Birch Road, TESTVILLE, ON A1A1A1',secondary='46 Mock Oak Street Suite 1, TESTVILLE, ON A1A1A1';
 const document=(type,secondaryCount,reverse)=>makePdf((reverse?[[secondary,secondaryCount],[primary,1]]:[[primary,1],[secondary,secondaryCount]]).map(([address,count])=>({lines:[type==='HAB_QUOTE'?'HAB Quote':'HAB Application','SYNTHETIC TEST ONLY','Named Insured: SYNTHETIC HAB PERSON','Risk Address: '+address,'Number of Mortgages: '+count]})));
 async function upload(origin,url,id,type,content) {
  const name=type==='HAB_QUOTE'?'hab-quote.pdf':'hab-application.pdf',file=new File([content],name,{type:'application/pdf'});
  const record={id,fileName:name,mimeType:file.type,size:file.size,documentType:type,state:'UPLOADED',classification:{documentType:type,confidence:1,reason:'Synthetic'}};
  const form=new FormData();form.append('file',file);form.append('record',JSON.stringify(record));
  const response=await fetch(origin+url,{method:'POST',body:form});assert.equal(response.status,201,await response.clone().text());
  return {saved:await response.json(),file};
 }
 async function readPdf(origin,{saved,file}){
  const parsed=await analyzePdfPackage(saved,file,nodePdfAdapter,{async extract(){throw Error('Expected embedded PDF; no OCR allowed')}},{maxOcrBytes:8000000,concurrency:1});
  const response=await send(origin,'/documents/'+saved.id,{record:parsed},'PUT');assert.equal(response.status,200,await response.clone().text());
 }
 try{
  bs=await api(bp,'broker');as=await api(ap,'auditor');
  const c=createBlankCaseForType('HAB');c.label='SYNTHETIC MORTGAGE HANDOFF';c.insured.name='SYNTHETIC HAB PERSON';c.mortgage.mortgagees=[{name:'Synthetic Primary Lender',address:'15 Synthetic Bank Road'}];c.policy.company='Synthetic Carrier';c.policy.client_code='SYNHAB';c.habitational_risk.risk_address=primary;c.validationStatus='IN_PROGRESS';
  br.upsertCase({case:c},'CREATE_CASE');
  const q=await upload(bs.origin,'/cases/'+c.case_id+'/documents','SYN_MQ','HAB_QUOTE',document('HAB_QUOTE',2,false));
  const a=await upload(bs.origin,'/cases/'+c.case_id+'/documents','SYN_MA','HAB_APPLICATION',document('HAB_APPLICATION',1,true));
  await readPdf(bs.origin,q);await readPdf(bs.origin,a);
  const brokerCase=reconcileDocumentsIntoCase(br.getCase(c.case_id),br.listDocuments(c.case_id));
  assert.equal(brokerCase.mortgage.number_of_mortgages,1);
  br.upsertCase({case:brokerCase},'UPDATE_CASE');
  const rejected=await send(bs.origin,'/cases/'+c.case_id+'/bdzip',{broker});
  assert.equal(rejected.status,422);
  const {blockers}=await rejected.json();
  assert(blockers.some(b=>b.code==='SOURCE_CONFLICT'&&b.message.includes(secondary)));
  assert(!blockers.some(b=>b.code==='SOURCE_CONFLICT'&&b.message.startsWith('riskAddress:')), JSON.stringify(brokerCase.field_sources.filter(f=>f.canonicalField==='riskAddress').map(f=>f.values.map(v=>[v.value,v.entityId]))));
  const corrected=await upload(bs.origin,'/documents/'+q.saved.id+'/replace','SYN_MQ_MATCH','HAB_QUOTE',document('HAB_QUOTE',1,false));
  await readPdf(bs.origin,corrected);
  const brokerCurrent=reconcileDocumentsIntoCase(br.getCase(c.case_id),br.listDocuments(c.case_id));
  br.upsertCase({case:brokerCurrent},'UPDATE_CASE');
  const section=doc=>br.listDocuments(c.case_id).find(r=>r.id===doc.saved.id).logicalDocuments[0].id;
  br.saveSignedCase(c.case_id,{...br.getCase(c.case_id),signed_document_id:a.saved.id,signed_logical_document_id:section(a)},'SIGNED_VERIFIED',{verificationMethod:'BROKER_MANUAL'});
  br.saveNamedInsuredComparison(c.case_id,{verified:true,applicationDocumentId:a.saved.id,applicationLogicalDocumentId:section(a),quoteDocumentId:corrected.saved.id,quoteLogicalDocumentId:section(corrected),applicationNames:[c.insured.name],quoteNames:[c.insured.name]});
  const exported=await send(bs.origin,'/cases/'+c.case_id+'/bdzip',{broker});assert.equal(exported.status,200,await exported.clone().text());
  const name=exported.headers.get('content-disposition').match(/filename="([^"]+)"/)[1];
  const imported=await fetch(as.origin+'/submissions/import?filename='+encodeURIComponent(name),{method:'POST',body:await exported.arrayBuffer()});
  assert.equal(imported.status,201,await imported.clone().text());
  const id=(await imported.json()).case_id;
  const loaded=()=>reconcileDocumentsIntoCase(ar.getCase(id),ar.listDocuments(id));
  const detail=item=>item.field_sources.find(f=>f.comparisonRiskAddress===secondary);
  const before=loaded(),old=detail(before);
  assert.equal(before.status,'in_review');
  assert.equal(old.status,'matched');
  const audQuote=ar.listDocuments(id).find(x=>x.documentType==='HAB_QUOTE');
  const audApp=ar.listDocuments(id).find(x=>x.documentType==='HAB_APPLICATION');
  assert.deepEqual(old.values.map(v=>[v.documentId,v.value,v.evidence[0].page]).sort(),[[audQuote.id,1,2],[audApp.id,1,1]].sort());assert.notEqual(audQuote.id,corrected.saved.id);
  for(const row of old.values){
   const bytes=await fetch(as.origin+'/documents/'+row.documentId+'/file');assert.equal(bytes.status,200);
   const original=row.documentId===audQuote.id?corrected.file:a.file;
   assert.deepEqual(Buffer.from(await bytes.arrayBuffer()),Buffer.from(await original.arrayBuffer()));
  }
  ar.upsertCase({case:before},'UPDATE_CASE');
  const mismatch=await upload(as.origin,'/documents/'+audQuote.id+'/replace','SYN_MQ_MISMATCH','HAB_QUOTE',document('HAB_QUOTE',2,false));
  await readPdf(as.origin,mismatch);
  const discrepant=loaded();
  assert.equal(detail(discrepant).status,'conflict');
  assert.deepEqual(detail(discrepant).values.map(v=>[v.documentId,v.value,v.evidence[0].page]).sort(),[[mismatch.saved.id,2,2],[audApp.id,1,1]].sort());
  assert.equal(discrepant.mortgage.number_of_mortgages,1);
  assert(runRules(discrepant).some(x=>x.showSourceLinks&&x.code==='SOURCE_CONFLICT'));
  ar.upsertCase({case:discrepant},'UPDATE_CASE');
  const replaced=await upload(as.origin,'/documents/'+mismatch.saved.id+'/replace','SYN_MQ_CORRECTED','HAB_QUOTE',document('HAB_QUOTE',1,false));
  const awaiting=loaded();
  assert.equal(detail(awaiting).status,'missing');assert.deepEqual(detail(awaiting).values.map(v=>v.value),[1]);
  assert.ok(!detail(awaiting).values.some(v=>v.documentId===audQuote.id));
  await readPdf(as.origin,replaced);
  const after=loaded(),now=detail(after);
  assert.equal(now.status,'matched');assert.equal(after.mortgage.number_of_mortgages,1);
  assert.ok(now.values.some(v=>v.documentId===replaced.saved.id&&v.evidence[0].page===2));
  assert.ok(now.values.every(v=>v.documentId!==audQuote.id&&v.documentId!==mismatch.saved.id&&v.value===1));
  assert.ok(!runRules(after).some(x=>x.showSourceLinks&&x.code==='SOURCE_CONFLICT'));
  assert.equal(br.getCase(c.case_id).field_sources.find(f=>f.comparisonRiskAddress===secondary).status,'matched');
 }finally{
  await as?.close();await bs?.close();adb.close();bdb.close();
  assert.equal(dirname(root),realpathSync(tmpdir()));
  rmSync(root,{recursive:true,force:true});
 }
});
