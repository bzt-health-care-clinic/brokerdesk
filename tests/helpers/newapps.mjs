import {createHash} from 'node:crypto';
import {inboxRecoveryFixture} from './inbox-recovery.mjs';
import {createBlankCaseForType} from '../../lib/new-case.ts';
import {makePdf,nodePdfAdapter} from './p0-v1-pdf.mjs';
import {analyzePdfPackage} from '../../lib/package-analysis.ts';
export const hash=b=>createHash('sha256').update(b).digest('hex');
export function newAppsFixture(){const f=inboxRecoveryFixture(false);return{...f,originals:new Map()};}
export async function addPdf(f,item,id,type,lines,replace){
 const bytes=makePdf([{lines:['SYNTHETIC TEST ONLY',...lines]}]),file=new File([bytes],id+'.pdf',{type:'application/pdf'});
 const record={id,fileName:file.name,mimeType:file.type,size:file.size,sourceHash:hash(bytes),documentType:type,state:'UPLOADED',classification:{documentType:type,confidence:1,reason:'Synthetic supported workflow'},logicalDocuments:[{id:id+'S',physicalFileId:id,documentType:type,title:type,presenceStatus:'FOUND',parseStatus:'NOT_EVALUATED',validationStatus:'NOT_EVALUATED',classificationSource:'MANUAL',startPage:1,endPage:1}]};
 f.repo.saveDocument(item.case_id,record,bytes,file.name,replace?'REPLACE_DOCUMENT':'UPLOAD_DOCUMENT',replace);
 const saved=f.repo.listDocuments(item.case_id).find(d=>d.id===id);
 const parsed=await analyzePdfPackage(saved,file,nodePdfAdapter,{async extract(){throw Error('Embedded synthetic text needs no OCR')}},{maxOcrBytes:8000000,concurrency:1});
 f.repo.updateDocument(id,parsed);f.originals.set(id,bytes);
 return f.repo.listDocuments(item.case_id).find(d=>d.id===id);
}
export async function seedNewApps(f,kind='NB',options={}){
 const item=createBlankCaseForType(kind==='NB'?(options.homeType||'TENANT'):'POLICY_CHANGE');
 item.label='SYNTHETIC NEWAPPS '+kind;item.insured.name='SYNTHETIC EXPORT PERSON';Object.assign(item.policy,{company:'Intact',client_code:'SYNEXPORT',policy_number:kind==='NB'?'':'FORMAL-100',quote_number:'QUOTE-NOT-POLICY',effective_date:'2026-12-10'});
 if(kind!=='NB')Object.assign(item.policy_change,{requested_action:kind==='CANC'?'Cancellation':'OPCF 16',transaction_types:[kind==='CANC'?'CANCELLATION':'ENDORSEMENT_CHANGE'],change_effective_date:'2026-12-10'});
 f.repo.upsertCase({case:item},'CREATE_CASE');
 const type=kind==='NB'?(options.homeType==='AUTO'?'AUTO_APPLICATION':'HAB_APPLICATION'):kind==='CANC'?'CANCELLATION_REQUEST':'POLICY_CHANGE';
 const lines=kind==='NB'?[type==='AUTO_APPLICATION'?'Auto Application':'HAB Application','Insurance Company: Intact','Named Insured: '+item.insured.name,'Effective Date: 2026-12-10','Policy Type: Tenant']:
 kind==='CANC'?['Cancellation Request','Carrier: Intact','Client Code: SYNEXPORT','Policy Number: FORMAL-100','Requested Cancellation Effective Date: 12/10/2026','Line of Business: '+(options.line||'Auto Only'),'Signature Date: 12/01/2026']:
 ['Policy Change','Carrier: Intact','Insured: '+item.insured.name,'Client Code: SYNEXPORT','Policy Number: FORMAL-100','Requested Effective Date: 2026-12-10','Requested Action: OPCF 16','Signature Date: 2026-12-01'];
 const document=await addPdf(f,item,'SYN_'+kind+'_'+item.case_id.slice(-6),type,lines);
 const logical=document.logicalDocuments.find(s=>s.documentType===type);
 if(!logical)throw Error('Expected current '+type+' section');
 if(kind==='NB')f.repo.saveSignedCase(item.case_id,{...f.repo.getCase(item.case_id),signed_document_id:document.id,signed_logical_document_id:logical.id},'SIGNED_VERIFIED');
 else f.repo.saveTransactionAuthorization(item.case_id,{verified:true,documentId:document.id,logicalDocumentId:logical.id,...(kind==='CANC'?{signers:[{name:item.insured.name,documentId:document.id,logicalDocumentId:logical.id,signaturePage:1,verified:true}]}:{})});
 return{item:f.repo.getCase(item.case_id),document};
}
