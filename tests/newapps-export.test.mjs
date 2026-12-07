import test from 'node:test';import assert from 'node:assert/strict';import{spawn}from'node:child_process';import{once}from'node:events';import{createServer}from'node:net';
import{newAppsFixture,seedNewApps,addPdf,hash}from'./helpers/newapps.mjs';
import{previewNewApps,exportNewApps}from'../local-server/newapps-export.mjs';import{newAppsSubject}from'../lib/newapps-export.ts';import{readBdzip}from'../local-server/bdzip.mjs';
async function fixture(t){const f=newAppsFixture();t.after(async()=>{await f.stop?.();f.close();});return f;}
for(const kind of ['NB','PCH','CANC'])test(kind+' NewApps original signed source prefill and confirmed English subject',async t=>{
 const f=await fixture(t),{item,document}=await seedNewApps(f,kind),before=f.repo.getCase(item.case_id),p=previewNewApps(f.repo,item.case_id),row=p.rows[0];
 assert.equal(row.draft.effectiveDate,'2026-12-10',JSON.stringify(p));assert.equal(row.draft.insurer,'Intact');assert.equal(row.draft.clientCode,'SYNEXPORT');
 assert(row.sources.some(s=>s.includes(document.id)&&s.includes('p.1-1')&&s.includes('current manual')));
 assert.equal(row.draft.policyNumbers,kind==='NB'?'':'FORMAL-100');assert.equal(row.draft.kind,kind);assert.equal(row.draft.confirmed,false);assert.equal(newAppsSubject(row.draft).subject,'');
 const d={...row.draft,confirmed:true},subject=newAppsSubject(d).subject;
 assert.equal(subject,'['+kind+'] Intact 12/10/2026 SYNEXPORT'+(kind==='NB'?' Tenant':kind==='PCH'?' / FORMAL-100 OPCF 16':' / FORMAL-100 Auto Only'));
 assert.equal(newAppsSubject(d,true).subject,'URGENT '+subject);assert.equal(newAppsSubject(d,false).subject,subject);assert(!subject.includes('QUOTE-NOT-POLICY'));assert(!subject.includes('12/01/2026'));
 assert.deepEqual(f.repo.getCase(item.case_id),before);
});
for(const line of ['Auto Only','Home Only','Home & Auto'])test('CANC signed form explicitly prefills '+line+' without cancellation rating terms',async t=>{
 const f=await fixture(t),{item}=await seedNewApps(f,'CANC',{line}),p=previewNewApps(f.repo,item.case_id),d=p.rows[0].draft;
 assert.equal(d.line,line);assert(newAppsSubject({...d,confirmed:true}).subject.endsWith(line));assert(!/Flat|Short|Pro Rata/.test(newAppsSubject({...d,confirmed:true}).subject));
});
test('CANC distinct signed source dates produce separate subjects; no policy-number line inference',async t=>{
 const f=await fixture(t),{item,document}=await seedNewApps(f,'CANC');
 const home=await addPdf(f,item,'SYN_CANCEL_HOME','CANCELLATION_REQUEST',['Cancellation Request','Carrier: Intact','Client Code: SYNEXPORT','Home Policy Number: HOME-FORMAL-200','Requested Cancellation Effective Date: 12/12/2026','Line of Business: Home Only']);
 f.repo.saveTransactionAuthorization(item.case_id,{verified:true,documentId:document.id,logicalDocumentId:document.logicalDocuments[0].id,signers:[{name:item.insured.name,documentId:home.id,logicalDocumentId:home.logicalDocuments[0].id,signaturePage:1,verified:true}]});
 const p=previewNewApps(f.repo,item.case_id);assert.equal(p.rows.length,2);assert(p.issues.some(s=>s.includes('different transaction')));
 assert.deepEqual(p.rows.map(r=>[r.draft.effectiveDate,r.draft.line,r.draft.policyNumbers]),[['2026-12-10','Auto Only','FORMAL-100'],['2026-12-12','Home Only','HOME-FORMAL-200']]);
 for(const r of p.rows)assert(newAppsSubject({...r.draft,confirmed:true}).subject);
 const changed=await addPdf(f,item,'SYN_CANCEL_UNKNOWN','CANCELLATION_REQUEST',['Cancellation Request','Policy Number: AUTO-LOOKING-123','Requested Cancellation Effective Date: 12/10/2026'],document.id);
 const p2=previewNewApps(f.repo,item.case_id);assert(p2.issues.some(s=>s.includes('no current signing')));assert(p2.rows.some(r=>r.issues.some(s=>s.includes('sign')||s.includes('unverified'))));
});
test('NB bundled applications with different dates do not silently choose one; Quote is cross-check only',async t=>{
 const f=await fixture(t),{item}=await seedNewApps(f,'NB');
 await addPdf(f,item,'SYN_AUTO_APPLICATION','AUTO_APPLICATION',['Auto Application','Insurance Company: Intact','Effective Date: 2026-12-12','Quote: NEW-QUOTE']);
 await addPdf(f,item,'SYN_QUOTE','HAB_QUOTE',['HAB Quote','Carrier: Another Carrier','Effective Date: 2026-12-13','Quote Number: NEW-QUOTE']);
 const p=previewNewApps(f.repo,item.case_id);assert.equal(p.rows.length,2);assert(p.issues.some(s=>s.includes('different transaction')));assert.equal(p.rows[0].draft.effectiveDate,'2026-12-10');assert.equal(p.rows[1].draft.effectiveDate,'','unconfirmed second application cannot establish a verified date');
 assert(p.rows.every(r=>r.issues.some(s=>s.includes('Quote'))));assert(p.rows.every(r=>r.draft.policyNumbers===''));
});
test('missing/unreadable/conflicting source fields remain manual; no first conflicting date chosen',async t=>{
 const f=await fixture(t),{item,document}=await seedNewApps(f,'PCH');
 const changed=await addPdf(f,item,'SYN_CONFLICT_PCH','POLICY_CHANGE',['Policy Change','Carrier: Intact','Policy Number: FORMAL-100','Requested Effective Date: 2026-12-10','Change Effective Date: 2026-12-12','Requested Action: OPCF 16'],document.id);
 f.repo.saveTransactionAuthorization(item.case_id,{verified:true,documentId:changed.id,logicalDocumentId:changed.logicalDocuments[0].id});
 const p=previewNewApps(f.repo,item.case_id);assert(p.rows.every(r=>r.draft.effectiveDate===''));assert(p.rows.every(r=>!newAppsSubject({...r.draft,confirmed:true}).subject));
 f.repo.updateDocument(changed.id,{...changed,parsedSources:[],parsed:undefined,packagePages:[]});const unreadable=previewNewApps(f.repo,item.case_id);assert.equal(unreadable.rows[0].draft.effectiveDate,'');
 const manual={...unreadable.rows[0].draft,kind:'PCH',effectiveDate:'2026-12-10',detail:'OPCF 16',confirmed:true};assert(newAppsSubject(manual).subject);assert(!f.repo.getCase(item.case_id).signed,'manual subject correction never verifies signing');
});
test('NewApps HTTP exports only selected same-Case original bytes, excluding stale/banking defaults, preserving state; replacement invalidates preview',async t=>{
 const f=await fixture(t),{item,document}=await seedNewApps(f,'NB'),other=await seedNewApps(f,'PCH');
 const ownership=await addPdf(f,item,'SYN_OWN_EXPORT','OWNERSHIP',['Ownership','VIN: 1HGBH41JXMN109186']);
 await addPdf(f,item,'SYN_BANK','VOID_CHEQUE',['Void Cheque','Synthetic only']);const retired=await addPdf(f,item,'SYN_STALE','OTHER',['Unknown synthetic source']);f.repo.updateDocument(retired.id,{...retired,staleExtraction:true});
 const before=f.repo.getCase(item.case_id),audits=f.db.prepare('SELECT count(*) AS n FROM audit_events').get().n;
 const reservation=createServer();await new Promise(done=>reservation.listen(0,'127.0.0.1',done));const port=reservation.address().port;await new Promise(done=>reservation.close(done));
 const child=spawn(process.execPath,['--experimental-transform-types','--disable-warning=ExperimentalWarning','local-server/server.mjs'],{windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,BROKERDESK_DATA_DIR:f.paths.base,BROKERDESK_LOCAL_API_PORT:String(port),BROKERDESK_MODE:'broker'}});const closed=once(child,'close');child.stdout.resume();child.stderr.resume();f.stop=async()=>{if(child.exitCode===null)child.kill();await closed;};
 const base='http://127.0.0.1:'+port;let ready=false;for(let n=0;n<100;n++){try{if((await fetch(base+'/health')).ok){ready=true;break;}}catch{}await new Promise(done=>setTimeout(done,60));}assert(ready);
 const path=base+'/cases/'+item.case_id+'/newapps-export',preview=await(await fetch(path)).json();
 assert(!preview.files.some(d=>d.id===other.document.id));assert(!preview.files.find(d=>d.id==='SYN_BANK').selected);assert(!preview.files.find(d=>d.id==='SYN_STALE').eligible);
 const post=body=>fetch(path+'/zip',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
 const response=await post({snapshot:preview.snapshot,documentIds:preview.files.filter(d=>d.selected).map(d=>d.id)});assert.equal(response.status,200,await response.clone().text());assert.match(response.headers.get('content-disposition'),/NewApps-.*\.zip/);
 const parts=readBdzip(Buffer.from(await response.arrayBuffer()));assert.equal(parts.size,2);assert.deepEqual(parts.get('documents/'+document.fileName),f.originals.get(document.id));assert.deepEqual(parts.get('documents/'+ownership.fileName),f.originals.get(ownership.id));assert(!parts.has('manifest.json'));assert(!parts.has('case.json'));
 const wrong=await post({snapshot:preview.snapshot,documentIds:[other.document.id]});assert.equal(wrong.status,409);await wrong.arrayBuffer();
 assert.deepEqual(f.repo.getCase(item.case_id),before);assert.equal(f.db.prepare('SELECT count(*) AS n FROM audit_events').get().n,audits);
 await addPdf(f,item,'SYN_REPLACEMENT','HAB_APPLICATION',['HAB Application','Effective Date: 2026-12-11'],document.id);
 const stale=await post({snapshot:preview.snapshot,documentIds:[document.id]});assert.equal(stale.status,409);assert.match((await stale.json()).error,/changed/);
 const fresh=await(await fetch(path)).json();assert(!fresh.files.some(d=>d.id===document.id));assert(fresh.files.some(d=>d.id==='SYN_REPLACEMENT'));
});


test('Quote-number candidates never substitute for missing formal policy and missing CANC line stays manual',async t=>{
 const f=await fixture(t),{item,document}=await seedNewApps(f,'CANC');
 const replacement=await addPdf(f,item,'SYN_NO_LINE','CANCELLATION_REQUEST',['Cancellation Request','Carrier: Intact','Policy Number: QUOTE-NOT-POLICY','Requested Cancellation Effective Date: 12/10/2026'],document.id);
 f.repo.saveTransactionAuthorization(item.case_id,{verified:true,documentId:replacement.id,logicalDocumentId:replacement.logicalDocuments[0].id,signers:[{name:item.insured.name,documentId:replacement.id,logicalDocumentId:replacement.logicalDocuments[0].id,signaturePage:1,verified:true}]});
 const p=previewNewApps(f.repo,item.case_id),d=p.rows[0].draft;assert.equal(d.policyNumbers,'');assert.equal(d.line,'');assert(p.rows[0].issues.some(s=>s.includes('Quote number')));assert.equal(newAppsSubject({...d,confirmed:true}).subject,'');
 const nb=await seedNewApps(f,'NB');const data=f.repo.getCase(nb.item.case_id);data.policy.policy_number=data.policy.quote_number;f.repo.upsertCase({case:data});assert.equal(previewNewApps(f.repo,nb.item.case_id).rows[0].draft.policyNumbers,'');
});
test('CANC same-date signed Home and Auto forms retain both formal policy numbers in one explicit line',async t=>{
 const f=await fixture(t),{item,document}=await seedNewApps(f,'CANC');
 const home=await addPdf(f,item,'SYN_CANCEL_HOME_SAME','CANCELLATION_REQUEST',['Cancellation Request','Carrier: Intact','Client Code: SYNEXPORT','Home Policy Number: HOME-FORMAL-200','Requested Cancellation Effective Date: 12/10/2026','Line of Business: Home Only']);
 f.repo.saveTransactionAuthorization(item.case_id,{verified:true,documentId:document.id,logicalDocumentId:document.logicalDocuments[0].id,signers:[{name:item.insured.name,documentId:home.id,logicalDocumentId:home.logicalDocuments[0].id,signaturePage:1,verified:true}]});
 const p=previewNewApps(f.repo,item.case_id);assert.equal(p.rows.length,1);assert.equal(p.rows[0].draft.line,'Home & Auto');assert.equal(p.rows[0].draft.policyNumbers,'FORMAL-100 / HOME-FORMAL-200');
 assert.equal(newAppsSubject({...p.rows[0].draft,confirmed:true}).subject,'[CANC] Intact 12/10/2026 SYNEXPORT / FORMAL-100 / HOME-FORMAL-200 Home & Auto');
});


for(const kind of ['NB','PCH','CANC'])test(kind+' current signed form distinguishes effective, expiry/signature and formal/broker numbers',async t=>{
 const f=await fixture(t),{item,document}=await seedNewApps(f,kind);
 const type=document.documentType;
 const lines=[kind==='NB'?'HAB Application':kind==='PCH'?'Policy Change':'Cancellation Request','Carrier: Intact','Client Code: SYNEXPORT','Broker Number: BROKER-123','Broker Policy Number: BROKER-POLICY-999','Quote Number: QUOTE-222','Policy Number: FORMAL-100','Expiry Date: 2027-12-31','Signature Date: 2026-12-01',kind==='CANC'?'Requested Cancellation Effective Date: 12/10/2026':kind==='PCH'?'Requested Effective Date: 2026-12-10':'Effective Date: 2026-12-10','Requested Action: OPCF 16','Line of Business: Auto Only'];
 const current=await addPdf(f,item,'SYN_LABELS_'+kind,type,lines,document.id),logical=current.logicalDocuments.find(s=>s.documentType===type);
 if(kind==='NB')f.repo.saveSignedCase(item.case_id,{...f.repo.getCase(item.case_id),signed_document_id:current.id,signed_logical_document_id:logical.id},'SIGNED_VERIFIED');
 else f.repo.saveTransactionAuthorization(item.case_id,{verified:true,documentId:current.id,logicalDocumentId:logical.id,...(kind==='CANC'?{signers:[{name:item.insured.name,documentId:current.id,logicalDocumentId:logical.id,signaturePage:1,verified:true}]}:{})});
 const p=previewNewApps(f.repo,item.case_id),d=p.rows[0].draft;assert.equal(d.effectiveDate,'2026-12-10');assert.equal(d.policyNumbers,'FORMAL-100');assert(p.rows[0].sources.some(s=>s.includes(current.id)&&s.includes('p.1-1')));
 const subject=newAppsSubject({...d,confirmed:true}).subject;assert(subject.includes('12/10/2026'));assert(subject.includes('FORMAL-100'));for(const excluded of ['BROKER-123','BROKER-POLICY-999','QUOTE-222','2027','12/01/2026'])assert(!subject.includes(excluded));
});
test('PCH Broker-only reference and generic Policy heading do not become a formal policy number',async t=>{
 const f=await fixture(t),{item,document}=await seedNewApps(f,'PCH');
 const current=await addPdf(f,item,'SYN_BROKER_ONLY','POLICY_CHANGE',['Policy Change','Broker Policy Number: BROKER-ONLY-123','Requested Effective Date: 2026-12-10','Requested Action: OPCF 16'],document.id);
 f.repo.saveTransactionAuthorization(item.case_id,{verified:true,documentId:current.id,logicalDocumentId:current.logicalDocuments[0].id});const c=f.repo.getCase(item.case_id);c.policy.policy_number='';f.repo.upsertCase({case:c});
 assert(current.parsedSources.some(s=>s.data.policyNumber==='Change'),'retain existing parser observation; only NewApps adoption is narrowed');
 const p=previewNewApps(f.repo,item.case_id),d=p.rows[0].draft;assert.equal(d.effectiveDate,'2026-12-10','a policy-only problem must not turn the independent explicit date into a date conflict');assert.equal(d.policyNumbers,'');assert(p.rows[0].issues.some(s=>s.includes('not adopted')));assert.equal(newAppsSubject({...d,confirmed:true}).subject,'');
});
test('conflicting formal-policy labels in one signed change form stay manual rather than joining two candidates',async t=>{
 const f=await fixture(t),{item,document}=await seedNewApps(f,'PCH');
 const current=await addPdf(f,item,'SYN_POLICY_CONFLICT','POLICY_CHANGE',['Policy Change','Policy Number: FORMAL-A','Policy Number: FORMAL-B','Requested Effective Date: 2026-12-10','Requested Action: OPCF 16'],document.id);
 f.repo.saveTransactionAuthorization(item.case_id,{verified:true,documentId:current.id,logicalDocumentId:current.logicalDocuments[0].id});const p=previewNewApps(f.repo,item.case_id);
 assert.equal(p.rows[0].draft.policyNumbers,'');assert(p.rows[0].issues.some(s=>s.startsWith('Formal policy number conflict')));assert.equal(newAppsSubject({...p.rows[0].draft,confirmed:true}).subject,'');
});
test('normal attachment removal invalidates a confirmed preview and cannot export removed originals',async t=>{
 const f=await fixture(t),{item,document}=await seedNewApps(f,'NB'),p=previewNewApps(f.repo,item.case_id);
 f.repo.deleteDocument(document.id);assert.throws(()=>exportNewApps(f.repo,item.case_id,{snapshot:p.snapshot,documentIds:[document.id]}),/changed/);
 const fresh=previewNewApps(f.repo,item.case_id);assert(!fresh.files.some(r=>r.id===document.id));assert(fresh.rows.every(r=>!r.sources.some(s=>s.includes(document.id))));
});

// Ordinary current signed sources; subject corrections never write back to the Case.
test('NewApps same-line signed cancellation candidates require explicit correction, retaining each source',async t=>{
 const f=await fixture(t),{item,document}=await seedNewApps(f,'CANC');
 const second=await addPdf(f,item,'SYN_SECOND_AUTO_CANCEL','CANCELLATION_REQUEST',['Cancellation Request','Carrier: Intact','Client Code: SYNEXPORT','Policy Number: FORMAL-B','Requested Cancellation Effective Date: 12/10/2026','Line of Business: Auto Only']);
 f.repo.saveTransactionAuthorization(item.case_id,{verified:true,documentId:document.id,logicalDocumentId:document.logicalDocuments[0].id,signers:[{name:item.insured.name,documentId:second.id,logicalDocumentId:second.logicalDocuments[0].id,signaturePage:1,verified:true}]});
 const before=f.repo.getCase(item.case_id),row=previewNewApps(f.repo,item.case_id).rows[0];
 assert.equal(row.draft.policyNumbers,'','different same-line policies are not an automatically combined transaction');
 assert(row.issues.some(s=>s.includes('policy')&&s.includes('disagreement')));assert(row.sources.some(s=>s.includes(document.id)&&s.includes('FORMAL-100')));assert(row.sources.some(s=>s.includes(second.id)&&s.includes('FORMAL-B')));
 assert.equal(newAppsSubject({...row.draft,confirmed:true}).subject,'');
 assert.equal(newAppsSubject({...row.draft,policyNumbers:'FORMAL-B',confirmed:true}).subject,'[CANC] Intact 12/10/2026 SYNEXPORT / FORMAL-B Auto Only');
 assert.equal(newAppsSubject({...row.draft,policyNumbers:'FORMAL-100 / FORMAL-B',confirmed:true}).subject,'[CANC] Intact 12/10/2026 SYNEXPORT / FORMAL-100 / FORMAL-B Auto Only','operator may explicitly correct and confirm a legitimate multi-policy transaction');
 assert.deepEqual(f.repo.getCase(item.case_id),before);
});
for(const kind of ['NB','PCH','CANC'])test('NewApps '+kind+' final manual subject rejects a known Quote among formal numbers',async t=>{
 const f=await fixture(t),{item}=await seedNewApps(f,kind),p=previewNewApps(f.repo,item.case_id),d={...p.rows[0].draft,confirmed:true};
 for(const entered of ['QUOTE-NOT-POLICY','FORMAL-100 / quote-not-policy','QUOTE-NOT-POLICY, FORMAL-100','FORMAL-100; QUOTE-NOT-POLICY']){
  const result=newAppsSubject({...d,policyNumbers:entered},false,p.knownQuoteNumbers);
  assert.equal(result.subject,'',entered);assert(result.errors.some(s=>s.includes('Quote')));
 }
 assert(newAppsSubject({...d,policyNumbers:'FORMAL-QUOTE-NOT-POLICY-100'},false,p.knownQuoteNumbers).subject,'do not infer unrelated formal identifiers are quotes from a substring');
 assert.equal(Boolean(newAppsSubject({...d,policyNumbers:''},false,p.knownQuoteNumbers).subject),kind==='NB');
});

for(const kind of ['NB','PCH'])test('NewApps '+kind+' same-line formal candidates remain manual without changing transaction date',async t=>{
 const f=await fixture(t),{item,document}=await seedNewApps(f,kind),type=document.documentType;
 const current=await addPdf(f,item,'SYN_SAME_LINE_'+kind,type,[kind==='NB'?'HAB Application':'Policy Change','Carrier: Intact','Policy Number: FORMAL-A',kind==='NB'?'Home Policy Number: FORMAL-B':'Auto Policy Number: FORMAL-B',kind==='NB'?'Effective Date: 2026-12-10':'Requested Effective Date: 2026-12-10','Requested Action: OPCF 16','Line of Business: '+(kind==='NB'?'Home Only':'Auto Only')],document.id);
 if(kind==='NB')f.repo.saveSignedCase(item.case_id,{...f.repo.getCase(item.case_id),signed_document_id:current.id,signed_logical_document_id:current.logicalDocuments[0].id},'SIGNED_VERIFIED');
 else f.repo.saveTransactionAuthorization(item.case_id,{verified:true,documentId:current.id,logicalDocumentId:current.logicalDocuments[0].id});
 const row=previewNewApps(f.repo,item.case_id).rows[0];assert.equal(row.draft.effectiveDate,'2026-12-10');assert.equal(row.draft.policyNumbers,'');assert(row.issues.some(s=>s.includes('policy source disagreement')));assert(row.sources.some(s=>s.includes('FORMAL-A')&&s.includes('FORMAL-B')));
});
test('NewApps same-date duplicate same-line policy is equivalent; unscoped different policy is not a second confirmed transaction',async t=>{
 const f=await fixture(t),{item,document}=await seedNewApps(f,'CANC');
 const second=await addPdf(f,item,'SYN_SAME_AUTO_POLICY','CANCELLATION_REQUEST',['Cancellation Request','Policy Number: formal-100','Requested Cancellation Effective Date: 12/10/2026','Line of Business: Auto Only']);
 const bind=d=>f.repo.saveTransactionAuthorization(item.case_id,{verified:true,documentId:document.id,logicalDocumentId:document.logicalDocuments[0].id,signers:[{name:item.insured.name,documentId:d.id,logicalDocumentId:d.logicalDocuments[0].id,signaturePage:1,verified:true}]});bind(second);
 let row=previewNewApps(f.repo,item.case_id).rows[0];assert.equal(row.draft.policyNumbers.toUpperCase(),'FORMAL-100');assert(!row.issues.some(s=>s.includes('policy source disagreement')));
 const third=await addPdf(f,item,'SYN_UNSCOPED_OTHER','CANCELLATION_REQUEST',['Cancellation Request','Policy Number: FORMAL-B','Requested Cancellation Effective Date: 12/10/2026'],second.id);bind(third);row=previewNewApps(f.repo,item.case_id).rows[0];assert.equal(row.draft.policyNumbers,'');assert(row.issues.some(s=>s.includes('policy source disagreement')));assert(row.sources.some(s=>s.includes('FORMAL-B (line unverified)')));
});
test('NewApps final quote validation uses current same-Case quote sources and saved line-specific quote identifiers only',async t=>{
 const f=await fixture(t),{item}=await seedNewApps(f,'CANC'),other=await seedNewApps(f,'NB');
 await addPdf(f,other.item,'SYN_FOREIGN_QUOTE','HAB_QUOTE',['HAB Quote','Quote Number: FOREIGN-QUOTE-123']);
 const quote=await addPdf(f,item,'SYN_CURRENT_QUOTE','HAB_QUOTE',['HAB Quote','Quote Number: CURRENT-QUOTE-123','Prior Quote Number: PRIOR-QUOTE-123','Effective Date: 2026-12-10']);
 const c=f.repo.getCase(item.case_id);c.policy.auto_quote_number='CASE-AUTO-Q-123';c.policy.hab_quote_number='CASE-HOME-Q-456';f.repo.upsertCase({case:c});
 let p=previewNewApps(f.repo,item.case_id);for(const q of ['QUOTE-NOT-POLICY','CASE-AUTO-Q-123','CASE-HOME-Q-456','CURRENT-QUOTE-123']){assert(p.knownQuoteNumbers.includes(q));assert.equal(newAppsSubject({...p.rows[0].draft,policyNumbers:'FORMAL-100 / '+q,confirmed:true},false,p.knownQuoteNumbers).subject,'');}
 assert(!p.knownQuoteNumbers.includes('FOREIGN-QUOTE-123'));assert(!p.knownQuoteNumbers.includes('PRIOR-QUOTE-123'));
 const replacement=await addPdf(f,item,'SYN_CURRENT_QUOTE_REPLACEMENT','HAB_QUOTE',['HAB Quote','Quote Number: NEW-CURRENT-QUOTE-456'],quote.id);
 p=previewNewApps(f.repo,item.case_id);assert(!p.knownQuoteNumbers.includes('CURRENT-QUOTE-123'));assert(p.knownQuoteNumbers.includes('NEW-CURRENT-QUOTE-456'));
 f.repo.updateDocument(replacement.id,{...replacement,staleExtraction:true});p=previewNewApps(f.repo,item.case_id);assert(!p.knownQuoteNumbers.includes('NEW-CURRENT-QUOTE-456'));
});
test('NewApps explicit same-source Auto and Home labels remain distinct permitted policies',async t=>{
 const f=await fixture(t),{item,document}=await seedNewApps(f,'CANC');
 const current=await addPdf(f,item,'SYN_SCOPED_BUNDLE','CANCELLATION_REQUEST',['Cancellation Request','Auto Policy Number: AUTO-FORMAL-100','Home Policy Number: HOME-FORMAL-200','Requested Cancellation Effective Date: 12/10/2026','Line of Business: Home & Auto'],document.id);
 f.repo.saveTransactionAuthorization(item.case_id,{verified:true,documentId:current.id,logicalDocumentId:current.logicalDocuments[0].id,signers:[{name:item.insured.name,documentId:current.id,logicalDocumentId:current.logicalDocuments[0].id,signaturePage:1,verified:true}]});
 const row=previewNewApps(f.repo,item.case_id).rows[0];assert.equal(row.draft.policyNumbers,'AUTO-FORMAL-100 / HOME-FORMAL-200');assert.equal(row.draft.line,'Home & Auto');assert(!row.issues.some(s=>s.includes('policy source disagreement')));
});
