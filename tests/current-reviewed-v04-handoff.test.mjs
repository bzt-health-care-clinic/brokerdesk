// Current code at both ends; v0.4 package opt-in only for this disposable Broker process.
import test from'node:test';import assert from'node:assert/strict';import{spawn}from'node:child_process';import{once}from'node:events';import{createServer}from'node:net';import{mkdtempSync,realpathSync,rmSync,readFileSync}from'node:fs';import{join,dirname}from'node:path';import{tmpdir}from'node:os';import{createHash}from'node:crypto';
import{openDatabase}from'../local-server/database.mjs';import{resolveDataPaths}from'../local-server/paths.mjs';import{LocalRepositories}from'../local-server/repositories.mjs';import{createBlankPolicyChangeCase}from'../lib/case-factories.ts';import{readBdzip}from'../local-server/bdzip.mjs';import{makePdf}from'./helpers/p0-v1-pdf.mjs';
const actor='PILOT-BROKER-1',hash=b=>createHash('sha256').update(b).digest('hex');
async function api(paths,mode,on){const r=createServer();await new Promise(done=>r.listen(0,'127.0.0.1',done));const port=r.address().port;await new Promise(done=>r.close(done));const origin='http://127.0.0.1:'+port,child=spawn(process.execPath,['--experimental-transform-types','--disable-warning=ExperimentalWarning','local-server/server.mjs'],{cwd:process.cwd(),windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,BROKERDESK_DATA_DIR:paths.base,BROKERDESK_LOCAL_API_PORT:String(port),BROKERDESK_MODE:mode,BROKERDESK_REVIEWED_KEYIN_V04:on?'1':'0'}});let log='';child.stdout.on('data',b=>log+=b);child.stderr.on('data',b=>log+=b);const closed=once(child,'close');for(let n=0;n<100;n++){if(child.exitCode!==null)throw Error(log);try{if((await fetch(origin+'/health')).ok)return{origin,async close(){if(child.exitCode===null){child.kill();await closed;}}};}catch{}await new Promise(done=>setTimeout(done,100));}child.kill();await closed;throw Error('Isolated API unavailable: '+log);}
const send=(api,path,body,method='POST')=>fetch(api.origin+path,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
async function json(response,status=200){assert.equal(response.status,status, response.status===status?'':await response.text());return response.json();}

test('current opt-in v0.4 HTTP handoff preserves Broker reviewed provenance/history and keeps changed evidence under live workflow',async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'brokerdesk-v04-joint-'))),bp=resolveDataPaths({BROKERDESK_DATA_DIR:join(root,'broker')}),ap=resolveDataPaths({BROKERDESK_DATA_DIR:join(root,'auditor')}),db=openDatabase(bp.database),br=new LocalRepositories(db,bp);let adb=openDatabase(ap.database),ar=new LocalRepositories(adb,ap),broker,auditor;
 try{
  const item=createBlankPolicyChangeCase(),day='2026-12-01';item.insured.name='SYNTHETIC POLICY PERSON';Object.assign(item.policy,{company:'Intact',client_code:'SYNV04',policy_number:'SYNTHETIC-POLICY-04',effective_date:'2026-11-30'});Object.assign(item.policy_change,{transaction_types:['CANCELLATION'],requested_action:'Cancellation',change_effective_date:day,requested_changes:[{id:'synthetic-change',type:'CANCELLATION',subject_name:'Whole policy',effective_date:day,new_value:'Cancel on requested effective date'}],notes:'Hi U/W,\nAs insured request, please cancel the auto policy.\nEffective date: '+day+'.'});br.upsertCase({case:item},'CREATE_CASE');
  const bytes=makePdf([{lines:['SYNTHETIC ONLY - NOT A REAL POLICY','Cancellation Request','SYNTHETIC POLICY PERSON','Requested cancellation effective: '+day,'Manual original checked for fixture only']}]);
  br.saveDocument(item.case_id,{id:'SYN_REQUEST_V04',fileName:'synthetic-cancellation.pdf',mimeType:'application/pdf',size:bytes.length,documentType:'CANCELLATION_REQUEST',state:'UPLOADED',classification:{documentType:'CANCELLATION_REQUEST',confidence:1,reason:'Synthetic manual request'},logicalDocuments:[{id:'SYN_SECTION_V04',physicalFileId:'SYN_REQUEST_V04',documentType:'CANCELLATION_REQUEST',title:'Synthetic request',presenceStatus:'FOUND',parseStatus:'NOT_EVALUATED',validationStatus:'NOT_EVALUATED',classificationSource:'MANUAL',startPage:1,endPage:1}]},bytes,'synthetic-cancellation.pdf');br.saveTransactionAuthorization(item.case_id,{verified:true,documentId:'SYN_REQUEST_V04',logicalDocumentId:'SYN_SECTION_V04',signers:[{name:item.insured.name,documentId:'SYN_REQUEST_V04',logicalDocumentId:'SYN_SECTION_V04',signaturePage:1,verified:true}]});
  broker=await api(bp,'broker',true);auditor=await api(ap,'auditor',false);const path='/cases/'+item.case_id,reviewPath=path+'/broker-review',exportPath=path+'/bdzip';
  const brokerRevoked=await json(await send(broker,path+'/change-authorization',{verified:false,documentId:'SYN_REQUEST_V04'}));
  assert(!brokerRevoked.transaction_authorization);
  const brokerProof=await json(await send(broker,path+'/change-authorization',{verified:true,documentId:'SYN_REQUEST_V04',logicalDocumentId:'SYN_SECTION_V04',signers:[{name:item.insured.name,documentId:'SYN_REQUEST_V04',logicalDocumentId:'SYN_SECTION_V04',signaturePage:1,verified:true}]}));
  assert.equal(brokerProof.transaction_authorization.verified_by,'Local Broker');
  assert(brokerProof.transaction_authorization.signers.every(s=>s.verified_by==='Local Broker'));
  await broker.close();broker=null;broker=await api(bp,'broker',true);
  const brokerReopened=await json(await fetch(broker.origin+path));
  assert.equal(brokerReopened.transaction_authorization.verified_by,'Local Broker');
  assert(brokerReopened.transaction_authorization.signers.every(s=>s.verified_by==='Local Broker'));
  const pending=await send(broker,exportPath,{broker:{id:actor,name:'Synthetic Broker'}});assert.equal(pending.status,422);await pending.arrayBuffer();
  let state=await json(await send(broker,reviewPath,{actor}),201);assert.equal(state.ready,false);
  const changed={...br.getCase(item.case_id),policy:{...br.getCase(item.case_id).policy,client_code:'SYNV04-UPDATED'}};await json(await send(broker,path,{case:changed},'PUT'));
  const stale=await send(broker,reviewPath+'/sections',{actor,expectedRevision:state.review.revision,sectionId:state.review.sections[0].id});assert.equal(stale.status,409);await stale.arrayBuffer();
  state=await json(await send(broker,reviewPath+'/rebuild',{actor,expectedRevision:state.review.revision}));
  const before=br.getCase(item.case_id),corrected=before.policy_change.notes+'\nBroker reviewed correction for this submission.';
  state=await json(await send(broker,reviewPath+'/fields',{actor,expectedRevision:state.review.revision,fieldId:'remarks.text',value:corrected},'PATCH'));
  assert.equal(br.getCase(item.case_id).policy_change.notes,before.policy_change.notes);
  for(const section of state.review.sections)state=await json(await send(broker,reviewPath+'/sections',{actor,expectedRevision:state.review.revision,sectionId:section.id}));
  assert.equal(state.ready,true);const response=await send(broker,exportPath,{broker:{id:actor,name:'Synthetic Broker'}});assert.equal(response.status,200,response.status===200?'':await response.text());const archive=Buffer.from(await response.arrayBuffer()),parts=readBdzip(archive),manifest=JSON.parse(parts.get('manifest.json')),original=JSON.parse(parts.get('reviewed-keyin.json')),packedCase=JSON.parse(parts.get('case.json'));assert.equal(manifest.package_version,'0.4-reviewed-keyin');assert.equal(manifest.transaction_authorization.verified_by,'Local Broker');assert(manifest.transaction_authorization.signers.every(s=>s.verified_by==='Local Broker'));assert.equal(manifest.reviewed_keyin.sha256,hash(parts.get('reviewed-keyin.json')));assert.equal(original.review_status,'BROKER_CONFIRMED');assert.equal(original.finalized_by,actor);assert.equal(packedCase.transaction_authorization.verified_by,'Local Broker');assert.equal(packedCase.policy_change.notes,corrected);assert.equal(br.getCase(item.case_id).policy_change.notes,before.policy_change.notes);
  const imported=await json(await fetch(auditor.origin+'/submissions/import?filename=synthetic-auto-v04.bdzip',{method:'POST',body:archive}),201),id=imported.case_id;
  const getSheet=()=>fetch(auditor.origin+'/cases/'+id+'/reviewed-keyin').then(r=>json(r));const received=await getSheet();assert.equal(received.brokerId,actor);assert.equal(received.packageId,manifest.package_id);assert.equal(received.finalizedAt,original.finalized_at);assert.equal(received.reviewedHash,original.snapshot_sha256);assert.equal(received.sheet.sourceCaseId,id);assert.equal(received.sheet.brokerReview,'BROKER_CONFIRMED');const field=original.fields.find(f=>f.id==='remarks.text'),row=received.sheet.sections.flatMap(s=>s.rows).find(r=>r.id==='remarks.text');assert.equal(row.originalValue,corrected);assert.equal(row.source,field.origin);assert(row.source);
  const localBinding=async()=> (await json(await fetch(auditor.origin+'/cases/'+id+'/change-authorization'))).local;
  assert.equal(await localBinding(),null,'Broker review is not a local audit');
  const stored=adb.prepare('SELECT * FROM imported_reviewed_keyin WHERE imported_case_id=?').get(id),view=JSON.parse(stored.auditor_view_json);assert.deepEqual(JSON.parse(stored.original_snapshot_json),original);assert(view.source_files.every(s=>s.id!=='SYN_REQUEST_V04'&&s.sha256===hash(bytes)));const docs=ar.listDocuments(id);assert.equal(docs.length,1);assert.equal(docs[0].sourceHash,hash(bytes));assert.deepEqual(readFileSync(ar.documentPath(docs[0].id).path),bytes);assert.equal(ar.getCase(id).transaction_authorization.verified_by,'Local Broker');assert.equal(ar.getCase(id).policy_change.notes,corrected);assert.equal(ar.getCase(id).status,'in_review');assert.equal(adb.prepare('SELECT status FROM inbox_tasks WHERE package_id=?').get(manifest.package_id).status,'pending');assert.equal(adb.prepare('SELECT count(*) AS n FROM keyin_reviews WHERE case_id=?').get(id).n,0);assert.equal(adb.prepare("SELECT count(*) AS n FROM audit_events WHERE case_id=? AND action='TRANSACTION_AUTH_VERIFIED'").get(id).n,0);
  const local=ar.getCase(id);await json(await send(auditor,'/cases/'+id,{case:{...local,policy_change:{...local.policy_change,notes:'Auditor local working note differs from received Broker remarks.'}}},'PUT'));assert.equal(ar.getCase(id).policy_change.notes,'Auditor local working note differs from received Broker remarks.');assert.deepEqual(await getSheet(),received,'received Broker snapshot is immutable history, not silently overwritten by local edits');assert.equal(ar.getCase(id).status,'in_review');
  const replacement=makePdf([{lines:['SYNTHETIC revised cancellation source - review required']}]);ar.saveDocument(id,{id:'SYN_LOCAL_REPLACEMENT',fileName:'synthetic-cancellation.pdf',mimeType:'application/pdf',size:replacement.length,documentType:'CANCELLATION_REQUEST',state:'UPLOADED',classification:{documentType:'CANCELLATION_REQUEST',confidence:1,reason:'Normal source replacement'},logicalDocuments:[{id:'SYN_LOCAL_SECTION',physicalFileId:'SYN_LOCAL_REPLACEMENT',documentType:'CANCELLATION_REQUEST',title:'Changed request',presenceStatus:'FOUND',parseStatus:'NOT_EVALUATED',validationStatus:'NOT_EVALUATED',classificationSource:'MANUAL',startPage:1,endPage:1}]},replacement,'synthetic-cancellation.pdf','REPLACE_DOCUMENT',docs[0].id);assert(!ar.getCase(id).transaction_authorization);const preflight=await json(await fetch(auditor.origin+'/cases/'+id+'/preflight'));assert.equal(preflight.passed,false);assert(preflight.blockers.length);assert.deepEqual(await getSheet(),received);assert.notEqual(ar.getCase(id).status,'keyed');assert.equal(adb.prepare('SELECT status FROM inbox_tasks WHERE package_id=?').get(manifest.package_id).status,'pending');// Missing regression: close BOTH Auditor process and connection, then open the same isolated store.
  const waiting=ar.getCase(id);waiting.documents=waiting.documents.map(d=>d.category==='payment_authorization'?{...d,required:true,received:false}:d);
  await json(await send(auditor,'/cases/'+id,{case:waiting},'PUT'));
  await auditor.close();auditor=null;adb.close();
  adb=openDatabase(ap.database);ar=new LocalRepositories(adb,ap);auditor=await api(ap,'auditor',false);
  const reopened=await json(await fetch(auditor.origin+'/cases/'+id));
  assert(!reopened.transaction_authorization,'old imported authorization must not revive on reopen');
  assert.equal(reopened.status,'in_review');assert.deepEqual(await getSheet(),received);
  const beforeConfirm=await json(await fetch(auditor.origin+'/cases/'+id+'/preflight'));
  assert(beforeConfirm.blockers.some(b=>b.code==='INTAKE_CHANGE_AUTHORIZATION'));
  assert(beforeConfirm.blockers.some(b=>b.code==='INTAKE_REQUIRED_DOCUMENT'&&b.field==='document:payment_authorization'));
  assert.equal(adb.prepare("SELECT count(*) AS n FROM audit_events WHERE case_id=? AND action='TRANSACTION_AUTH_VERIFIED'").get(id).n,0);
  const pendingSections=ar.logicalDocuments('SYN_LOCAL_REPLACEMENT');
  const confirmed=await json(await send(auditor,'/cases/'+id+'/change-authorization',{verified:true,documentId:'SYN_LOCAL_REPLACEMENT',logicalDocumentId:'SYN_LOCAL_SECTION',signers:[{name:reopened.insured.name,documentId:'SYN_LOCAL_REPLACEMENT',logicalDocumentId:'SYN_LOCAL_SECTION',signaturePage:1,verified:true}]}));
  assert.equal(confirmed.transaction_authorization.verified_by,'Local Auditor','Auditor HTTP confirmation must record the configured local role');
  assert(confirmed.transaction_authorization.signers.every(s=>s.verified_by==='Local Auditor'));
  assert.equal(confirmed.transaction_authorization.document_id,'SYN_LOCAL_REPLACEMENT');
  assert.equal(confirmed.transaction_authorization.source_sha256,hash(replacement));
  assert.equal(adb.prepare("SELECT count(*) AS n FROM audit_events WHERE case_id=? AND action='TRANSACTION_AUTH_VERIFIED'").get(id).n,1);
  assert.deepEqual(ar.logicalDocuments('SYN_LOCAL_REPLACEMENT'),pendingSections,'one manual authorization must not upgrade parse/validation state');
  assert.deepEqual(await localBinding(),{document_id:'SYN_LOCAL_REPLACEMENT',logical_document_id:'SYN_LOCAL_SECTION',
    verified_at:confirmed.transaction_authorization.verified_at,source_sha256:hash(replacement)});
  const afterConfirm=await json(await fetch(auditor.origin+'/cases/'+id+'/preflight'));
  assert(!afterConfirm.blockers.some(b=>b.code==='INTAKE_CHANGE_AUTHORIZATION'));
  assert(afterConfirm.blockers.some(b=>b.code==='INTAKE_REQUIRED_DOCUMENT'&&b.field==='document:payment_authorization'));
  assert.equal(afterConfirm.passed,false);assert.equal(confirmed.status,'in_review');assert.deepEqual(await getSheet(),received);
  await auditor.close();auditor=null;adb.close();adb=openDatabase(ap.database);ar=new LocalRepositories(adb,ap);auditor=await api(ap,'auditor',false);
  assert.equal(ar.getCase(id).transaction_authorization.document_id,'SYN_LOCAL_REPLACEMENT');
  assert.equal(ar.getCase(id).documents.find(d=>d.category==='payment_authorization').received,false);
  assert.equal(ar.getCase(id).status,'in_review');assert.deepEqual(await getSheet(),received);
  assert.equal(adb.prepare('SELECT count(*) AS n FROM keyin_reviews WHERE case_id=?').get(id).n,0);
  assert.equal(adb.prepare('SELECT status FROM inbox_tasks WHERE package_id=?').get(manifest.package_id).status,'pending');

  // Ordinary handoff gaps: an older package replay and A -> B -> A byte restoration
  // must not turn Broker history or a retired local confirmation into current proof.
  const snapshotBeforeReplay=ar.getCase(id),historyBeforeReplay=await getSheet();
  const replay=await fetch(auditor.origin+'/submissions/import?filename=synthetic-auto-v04.bdzip',{method:'POST',body:archive});
  const replayResult=await json(replay,201);assert.equal(replayResult.duplicate,true);assert.equal(replayResult.imported,false);assert.equal(replayResult.case_id,id);
  assert.deepEqual(ar.getCase(id),snapshotBeforeReplay);
  assert.deepEqual(await getSheet(),historyBeforeReplay);
  assert.equal(adb.prepare('SELECT count(*) AS n FROM imported_packages WHERE package_id=?').get(manifest.package_id).n,1);
  assert.equal(adb.prepare('SELECT count(*) AS n FROM inbox_tasks WHERE package_id=?').get(manifest.package_id).n,1);
  assert.equal(adb.prepare("SELECT count(*) AS n FROM audit_events WHERE case_id=? AND action='TRANSACTION_AUTH_VERIFIED'").get(id).n,1);
  const upload=async(route,docId,content,type='CANCELLATION_REQUEST')=>{
   const file=new File([content],'synthetic-cancellation.pdf',{type:'application/pdf'});
   const record={id:docId,fileName:file.name,mimeType:file.type,size:file.size,documentType:type,state:'UPLOADED',classification:{documentType:type,confidence:1,reason:'Synthetic current source'},logicalDocuments:[{id:docId+'S',physicalFileId:docId,documentType:type,title:'Synthetic current section',presenceStatus:'FOUND',parseStatus:'NOT_EVALUATED',validationStatus:'NOT_EVALUATED',classificationSource:'MANUAL',startPage:1,endPage:1}]};
   const form=new FormData();form.append('file',file);form.append('record',JSON.stringify(record));
   return json(await fetch(auditor.origin+route,{method:'POST',body:form}),201);
  };
  const unrelated=await upload('/cases/'+id+'/documents','SYN_UNRELATED',makePdf([{lines:['SYNTHETIC unrelated working attachment']}]),'OTHER');
  assert.equal(ar.getCase(id).transaction_authorization.document_id,'SYN_LOCAL_REPLACEMENT');
  assert.equal(ar.getCase(id).transaction_authorization.source_sha256,hash(replacement));
  assert.equal(ar.listDocuments(id).find(d=>d.id===unrelated.id).state,'UPLOADED');
  const restored=await upload('/documents/SYN_LOCAL_REPLACEMENT/replace','SYN_RETURN_A',bytes);
  assert.equal(restored.sourceHash,docs[0].sourceHash,'returned A has the original exact bytes');
  assert(!ar.getCase(id).transaction_authorization,'B confirmation cannot transfer to restored A');
  assert.equal(ar.getCase(id).status,'in_review');
  assert((await json(await fetch(auditor.origin+'/cases/'+id+'/preflight'))).blockers.some(b=>b.code==='INTAKE_CHANGE_AUTHORIZATION'));
  assert.deepEqual(await getSheet(),received);
  await auditor.close();auditor=null;adb.close();adb=openDatabase(ap.database);ar=new LocalRepositories(adb,ap);auditor=await api(ap,'auditor',false);
  assert(!ar.getCase(id).transaction_authorization,'A remains unconfirmed after full process/database reopen');
  assert.deepEqual(await getSheet(),received);
  const localA=await json(await send(auditor,'/cases/'+id+'/change-authorization',{verified:true,documentId:restored.id,logicalDocumentId:restored.id+'S',signers:[{name:ar.getCase(id).insured.name,documentId:restored.id,logicalDocumentId:restored.id+'S',signaturePage:1,verified:true}]}));
  assert.equal(localA.transaction_authorization.document_id,restored.id);
  assert.equal(localA.transaction_authorization.source_sha256,hash(bytes));
  assert.equal(ar.getCase(id).documents.find(d=>d.category==='payment_authorization').received,false);
  assert.equal(ar.listDocuments(id).find(d=>d.id===unrelated.id).state,'UPLOADED');
  const endpoint='/cases/'+id+'/change-authorization';
  const binding=async()=>json(await fetch(auditor.origin+endpoint));
  const undoRequest=async()=>{
    const {local,undoVersion}=await binding();
    assert(Number.isSafeInteger(undoVersion));
    return {verified:false,undoVersion,documentId:local.document_id,logicalDocumentId:local.logical_document_id,sourceHash:local.source_sha256};
  };
  const beforeReplace=await undoRequest();
  const sameBytes=await upload('/documents/'+restored.id+'/replace','SYN_RETURN_A_NEW',bytes);
  assert.equal(sameBytes.sourceHash,restored.sourceHash);
  assert(!ar.getCase(id).transaction_authorization,'same-name same-byte new file cannot inherit local confirmation');
  assert.deepEqual(ar.listDocuments(id).filter(d=>d.documentType==='CANCELLATION_REQUEST').map(d=>d.id),[sameBytes.id]);
  assert.equal(adb.prepare('SELECT replaced_by FROM documents WHERE id=?').get(docs[0].id).replaced_by,'SYN_LOCAL_REPLACEMENT');
  assert.equal(adb.prepare('SELECT replaced_by FROM documents WHERE id=?').get('SYN_LOCAL_REPLACEMENT').replaced_by,restored.id);
  assert.equal(adb.prepare('SELECT replaced_by FROM documents WHERE id=?').get(restored.id).replaced_by,sameBytes.id);
  await auditor.close();auditor=null;adb.close();adb=openDatabase(ap.database);ar=new LocalRepositories(adb,ap);auditor=await api(ap,'auditor',false);
  const afterSameBytes=await json(await fetch(auditor.origin+'/cases/'+id));
  assert.equal(await localBinding(),null);
  assert(!afterSameBytes.transaction_authorization,'identical bytes cannot revive a prior review after server restart');
  assert.deepEqual(await getSheet(),received);
  const noRevival=await fetch(auditor.origin+'/submissions/import?filename=synthetic-auto-v04.bdzip',{method:'POST',body:archive});
  const repeated=await json(noRevival,201);assert.equal(repeated.duplicate,true);assert.equal(repeated.imported,false);assert.equal(repeated.case_id,id);
  assert(!ar.getCase(id).transaction_authorization);
  assert.equal(adb.prepare("SELECT count(*) AS n FROM audit_events WHERE case_id=? AND action='TRANSACTION_AUTH_VERIFIED'").get(id).n,2);
  assert.deepEqual(await getSheet(),received);
  const localPreflight=await json(await fetch(auditor.origin+'/cases/'+id+'/preflight'));
  assert(localPreflight.blockers.some(b=>b.code==='INTAKE_CHANGE_AUTHORIZATION'));
  assert(localPreflight.blockers.some(b=>b.code==='INTAKE_REQUIRED_DOCUMENT'&&b.field==='document:payment_authorization'));
  for(const status of ['ready_to_key_in','keyed']){
   const denied=await send(auditor,'/cases/'+id,{case:{...ar.getCase(id),status}},'PUT');assert.equal(denied.status,409);await denied.arrayBuffer();
  }
  assert.equal(ar.getCase(id).status,'in_review');
  const currentSource=ar.listDocuments(id).find(d=>d.id===sameBytes.id);assert.equal(currentSource.sourceHash,hash(bytes));assert.equal(currentSource.logicalDocuments[0].startPage,1);assert.equal(currentSource.logicalDocuments[0].endPage,1);assert.deepEqual(readFileSync(ar.documentPath(sameBytes.id).path),bytes);
  assert.equal(adb.prepare('SELECT count(*) AS n FROM keyin_reviews WHERE case_id=?').get(id).n,0);
  const fresh=await json(await send(auditor,'/cases/'+id+'/change-authorization',{verified:true,documentId:sameBytes.id,logicalDocumentId:sameBytes.id+'S',signers:[{name:afterSameBytes.insured.name,documentId:sameBytes.id,logicalDocumentId:sameBytes.id+'S',signaturePage:1,verified:true}]}));
  assert.equal(fresh.transaction_authorization.verified_by,'Local Auditor');
  assert.equal(fresh.transaction_authorization.document_id,sameBytes.id);
  assert.equal((await localBinding()).document_id,sameBytes.id);
  assert((await json(await fetch(auditor.origin+'/cases/'+id+'/preflight'))).blockers.some(b=>b.field==='document:payment_authorization'));
  assert.equal(fresh.status,'in_review');
  assert.deepEqual(await getSheet(),received);
  const undo=await undoRequest();
  const rejectUndo=async request=>{await json(await send(auditor,endpoint,request),409);};
  const checkState=async verified=>{
    assert.equal(Boolean((await binding()).local),verified);
    assert.equal(ar.getCase(id).status,'in_review');
    assert.deepEqual(await getSheet(),received);
    const preflight=await json(await fetch(auditor.origin+'/cases/'+id+'/preflight'));
    assert.equal(preflight.passed,false);
    assert(preflight.blockers.some(b=>b.field==='document:payment_authorization'));
    assert.equal(preflight.blockers.some(b=>b.code==='INTAKE_CHANGE_AUTHORIZATION'),!verified);
  };
  const restart=async()=>{
    await auditor.close();auditor=null;adb.close();adb=openDatabase(ap.database);
    ar=new LocalRepositories(adb,ap);auditor=await api(ap,'auditor',false);
  };
  await rejectUndo(beforeReplace);
  await rejectUndo({...undo,documentId:beforeReplace.documentId});
  await rejectUndo({...undo,logicalDocumentId:beforeReplace.logicalDocumentId});
  await rejectUndo({...undo,undoVersion:undefined});
  await checkState(true);
  const browserAction=async action=>{
    const {exerciseForm}=await import('./auditor-undo.browser.mjs');
    await exerciseForm(auditor.origin,ar.getCase(id),ar.listDocuments(id),action);
    return ar.getCase(id);
  };
  const withBrowser=Boolean(process.env.BD_TEST_PLAYWRIGHT);
  const undone=withBrowser ? await browserAction('undo') : await json(await send(auditor,endpoint,undo));
  assert(!undone.transaction_authorization);
  await rejectUndo(undo);
  await restart();await checkState(false);
  const confirmedAgain=withBrowser ? await browserAction("confirm") : await json(await send(auditor,endpoint,{verified:true,documentId:sameBytes.id,
    logicalDocumentId:sameBytes.id+'S',signers:[{name:fresh.insured.name,documentId:sameBytes.id,
      logicalDocumentId:sameBytes.id+'S',signaturePage:1,verified:true}]}));
  assert.equal(confirmedAgain.transaction_authorization.verified_by,'Local Auditor');
  await restart();await checkState(true);
  const latest=await undoRequest();
  // Isolate the status guard without marking a blocked synthetic case as completed.
  for(const status of ['keyed','ready_to_key_in','new']){
    const stored={...ar.getCase(id),status};
    const guard=Object.create(ar);
    guard.getCase=()=>stored;
    guard.upsertCase=()=>assert.fail('must reject before any case write');
    assert.throws(()=>guard.saveTransactionAuthorization(id,latest,'Local Auditor'),/no longer available to undo/);
    assert.equal(stored.status,status);
    assert(stored.transaction_authorization);
  }
  assert.notEqual(latest.undoVersion,undo.undoVersion);
  await rejectUndo(undo);
  await checkState(true);
  await json(await send(auditor,'/cases/'+id,{case:{...ar.getCase(id),status:'incomplete'}},'PUT'));
  assert.equal((await binding()).undoVersion,null);
  await rejectUndo(latest);
  assert.equal(ar.getCase(id).status,'incomplete');
  assert.equal((await localBinding()).document_id,sameBytes.id);
  if(withBrowser)await browserAction("readonly");
  const revokes=adb.prepare("SELECT details_json FROM audit_events WHERE case_id=? AND action='TRANSACTION_AUTH_REVOKED'").all(id);
  assert.equal(revokes.length,1);
  const details=JSON.parse(revokes[0].details_json);
  assert.equal(details.actor,'Local Auditor');assert.equal(details.undoneEventId,undo.undoVersion);
  assert.deepEqual(await getSheet(),received);
  console.log('PASS current-only Auditor undo, duplicate and stale rejection, reopens, independent hold and audit');
  console.log('PASS gap: exact old package replay twice creates no extra import/confirmation; current source and pending requirements remain authoritative');
  console.log('PASS gap: HTTP same-name A-B-A and same-byte replacement stay unconfirmed after reopen; one explicit local confirmation binds only its current file');

  console.log('PASS reopen twice: old Broker history stays historical; exactly one current local authorization, other missing evidence and unparsed sections remain pending');
  console.log('PASS reviewed v0.4: HTTP confirmation/export/import, Broker origins and immutable history; changed live source remains blocked and pending');
 }finally{await broker?.close();await auditor?.close();db.close();adb.close();assert.equal(dirname(root),realpathSync(tmpdir()));assert(root.split(/[\\/]/).at(-1).startsWith('brokerdesk-v04-joint-'));rmSync(root,{recursive:true,force:true});}
});
