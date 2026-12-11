import test from 'node:test';
import assert from 'node:assert/strict';
import {CaseNoteWriter} from '../lib/case-note-writer.ts';
import {isIntactCarrier} from '../lib/carrier-identity.ts';
import {reviewKeyInDates} from '../lib/keyin-date-review.ts';
import {keyInCompletionBlockers} from '../lib/case-completion.ts';
import {inboxRecoveryFixture} from './helpers/inbox-recovery.mjs';
import {newAppsFixture,seedNewApps,addPdf} from './helpers/newapps.mjs';
import {openDatabase} from '../local-server/database.mjs';
import {LocalRepositories} from '../local-server/repositories.mjs';

test('note flush preserves origin and latest edit while a write is delayed',async()=>{
 const calls=[];let release;
 const writer=new CaseNoteWriter(async(id,type,text)=>{calls.push([id,type,text]);if(text==='first')await new Promise(r=>release=r);});
 writer.edit('A','portal','first',()=>{});const pending=writer.flush();
 writer.edit('A','portal','latest',()=>{});writer.edit('B','audit','B only',()=>{});
 release();await pending;await writer.flush();
 assert.deepEqual(calls,[['A','portal','first'],['A','portal','latest'],['B','audit','B only']]);
});
test('failed note stays pending for retry and does not silently permit navigation',async()=>{
 let fail=true;const saved=[];const writer=new CaseNoteWriter(async(...args)=>{if(fail)throw Error('Synthetic save unavailable');saved.push(args);});
 writer.edit('historically-keyed','portal','kept edit',()=>{});await assert.rejects(writer.flush());
 fail=false;await writer.flush();assert.deepEqual(saved,[['historically-keyed','portal','kept edit']]);
});
test('Intact canonical identity is exact and normalizes supported names only',()=>{
 for(const name of ['Intact',' intact insurance ','Intact Insurance Company','ＩＮＴＡＣＴ'])assert(isIntactCarrier(name));
 for(const name of ['Jevco','Intact Specialty','Another insurer',''])assert(!isIntactCarrier(name));
});
test('incomplete import isolated from ordinary repository and remains available to recovery',()=>{
 const f=inboxRecoveryFixture();try{
 const partial=f.pilot.recoverySnapshot(f.ids.partial)[0],id=partial.reserved_case_id;
 assert(!f.repo.listCases().some(r=>r.id===id));assert.equal(f.repo.getCase(id),null);
 const raw=JSON.parse(f.db.prepare('SELECT case_json FROM cases WHERE id=?').get(id).case_json);
 assert.throws(()=>f.repo.upsertCase({case:raw}),/incomplete/);
 assert(f.pilot.listInterruptedImports().some(r=>r.package_id===f.ids.partial));
 assert(f.pilot.inspectPackageRecovery(f.ids.partial));
 assert(f.pilot.listInbox().some(r=>r.package_id===f.ids.completed));
 const completed=f.pilot.listInbox().find(r=>r.package_id===f.ids.completed);assert(f.repo.getCase(completed.case_id));
 }finally{f.close();}
});
async function mixed(type){
 const f=newAppsFixture();const {item,document}=await seedNewApps(f,'NB',{homeType:type});
 const quote=await addPdf(f,item,'PROPQUOTE','HAB_QUOTE',['HAB Quote','Insurance Company: Intact','Effective Date: 2026-12-10']);
 f.repo.saveKeyInDateEvidence(item.case_id,{action:'verify',kind:'signature',date:'2026-12-09',same_policy:true,completed_signature:true,documentId:document.id,logicalDocumentId:document.logicalDocuments[0].id,evidence_page:1});
 f.repo.saveKeyInDateEvidence(item.case_id,{action:'verify',kind:'quote',date:'2026-12-09',same_policy:true,documentId:quote.id,logicalDocumentId:quote.logicalDocuments[0].id,evidence_page:1});
 const auto=await addPdf(f,item,'AUTOAPP','AUTO_APPLICATION',['Auto Application','Insurance Company: Intact','Effective Date: 2026-12-20']);
 const next=f.repo.getCase(item.case_id);next.drivers=[{id:'D1',name:'Synthetic Driver',licence_number:'SYNDRIVER1',telematics:{enabled:false,app:'',phone:'',email:'',discount_percent:0},convictions:[],claims:[]}];f.repo.upsertCase({case:next});
 const bytes=f.originals.get(auto.id);
 f.repo.saveDocument(item.case_id,{id:'MVR',fileName:'synthetic-mvr.pdf',mimeType:'application/pdf',state:'PARSED',documentType:'MVR',classification:{documentType:'MVR',confidence:1,reason:'Synthetic'},logicalDocuments:[{id:'MVRS',physicalFileId:'MVR',documentType:'MVR',title:'MVR',presenceStatus:'FOUND',parseStatus:'PARSED',validationStatus:'VALID',classificationSource:'MANUAL',startPage:1,endPage:1,subjectId:'D1',subjectType:'DRIVER'}]},bytes,'synthetic-mvr.pdf');
 const confirm=date=>f.repo.saveKeyInDateEvidence(item.case_id,{action:'verify',kind:'mvr',date,same_policy:true,driver_confirmed:true,driver_key:'D1',documentId:'MVR',logicalDocumentId:'MVRS',evidence_page:1});
 const review=()=>reviewKeyInDates(f.repo.getCase(item.case_id),f.repo.listDocuments(item.case_id));
 return {f,item,auto,confirm,review};
}
for(const type of ['HAB','CONDO','TENANT'])test(type+' combined Auto MVR uses Auto effective date, survives reopen, rejects 30 days',async()=>{
 const {f,item,auto,confirm,review}=await mixed(type);try{
 confirm('2026-11-21');assert.equal(review().findings.find(r=>r.kind==='mvr').days,29);assert.equal(review().findings.find(r=>r.kind==='mvr').status,'PASS');
 for(const date of ['2026-12-20','2026-12-21']){confirm(date);const fresh=review().findings.find(r=>r.kind==='mvr');assert.equal(fresh.status,'PASS');assert.equal(fresh.effective_date,'2026-12-20');assert.equal(fresh.actual_date,date);assert.doesNotMatch(fresh.message,/resolve the conflict/);}
 confirm('2026-11-20');const row=review().findings.find(r=>r.kind==='mvr');assert.equal(row.effective_date,'2026-12-20');assert.equal(row.days,30);assert.equal(row.status,'STOP');
 const current=f.repo.getCase(item.case_id),records=f.repo.listDocuments(item.case_id);
 assert(keyInCompletionBlockers(current,records).some(s=>s.includes('MVR AGE / STOP')));
 for(const status of ['ready_to_key_in','keyed'])assert.throws(()=>f.repo.upsertCase({case:{...current,status}}),/MVR AGE/);
 assert.equal(f.repo.upsertCase({case:{...current,label:'Synthetic draft edit'}}).label,'Synthetic draft edit');
 f.db.close();const db=openDatabase(f.paths.database);try{const repo=new LocalRepositories(db,f.paths);assert.equal(reviewKeyInDates(repo.getCase(item.case_id),repo.listDocuments(item.case_id)).findings.find(r=>r.kind==='mvr').status,'STOP');}finally{db.close();}
 }finally{f.close();}
});
test('property alone has no MVR; missing and conflicting Auto dates remain unverified/conflict',async()=>{
 const {f,item,auto,confirm,review}=await mixed('TENANT');try{
 confirm('2026-11-21');assert.equal(review().findings.find(r=>r.kind==='mvr').status,'PASS');
 const saved=f.repo.listDocuments(item.case_id).find(r=>r.id===auto.id);
 f.repo.updateDocument(auto.id,{...saved,parsed:undefined,parsedSources:[]});
 assert.equal(review().findings.find(r=>r.kind==='mvr').status,'UNVERIFIED');
 await addPdf(f,item,'AUTOQUOTE','AUTO_QUOTE',['Auto Quote','Effective Date: 2026-12-22']);
 f.repo.updateDocument(auto.id,saved);
 assert.equal(review().findings.find(r=>r.kind==='mvr').status,'CONFLICT');
 const simple={...f.repo.getCase(item.case_id),keyin_date_evidence:[]};
 const property=f.repo.listDocuments(item.case_id).filter(r=>!['AUTO_APPLICATION','AUTO_QUOTE','MVR'].includes(r.documentType));
 assert.equal(reviewKeyInDates(simple,property).findings.filter(r=>r.kind==='mvr').length,0);
 }finally{f.close();}
});
test('mixed Auto checks each driver and does not retain a result after source replacement',async()=>{
 const {f,item,auto,confirm,review}=await mixed('TENANT');try{
 confirm('2026-11-21');
 const current=f.repo.getCase(item.case_id);current.drivers.push({...current.drivers[0],id:'D2',name:'Synthetic Second',licence_number:'SYNDRIVER2'});f.repo.upsertCase({case:current});
 assert.deepEqual(review().findings.filter(r=>r.kind==="mvr").map(r=>r.status),["PASS","UNVERIFIED"]);
 await addPdf(f,item,'REPLACED_AUTO','AUTO_APPLICATION',['Auto Application','Insurance Company: Intact','Effective Date: 2026-12-20','Synthetic second version'],auto.id);
 assert.equal(review().findings.find(r=>r.id==="mvr:D1").status,"UNVERIFIED");
 const replaced=f.repo.listDocuments(item.case_id).find(r=>r.id==="REPLACED_AUTO");
 f.repo.updateDocument(replaced.id,{...replaced,parsed:undefined,parsedSources:[],logicalDocuments:[]});
 assert(review().findings.some(r=>r.kind==="mvr"&&r.status==="UNVERIFIED"),"Loss of previously reviewed Auto input never silently clears its review");
 }finally{f.close();}
});
