// Complete, wholly fictitious ordinary Auto input for legacy signed-state gates.
// These are explicit manual test attestations, not automatic PDF/signature recognition.
import {createBlankAutoCase} from '../../lib/case-factories.ts';
import {makePdf} from './p0-v1-pdf.mjs';
export function prepareAutoCompletion(repo,caseId,{applicationId='APP',applicationSectionId=applicationId+'S',quoteId='FIXTURE_QUOTE',mvrId='FIXTURE_MVR'}={}){
 const current=repo.getCase(caseId),blank=createBlankAutoCase(),vin='SYNTHETCVN0000001';
 const driver={id:'D-1',name:'SYNTHETIC DRIVER',licence_number:'SYN-D1',relationship:'Insured',principal:true,percentage_use:100,telematics:{enabled:false,app:'',phone:'',email:'',discount_percent:0},convictions:[],mvr_received:'2026-11-30',g1_date:'',g2_date:'',g_date:'',...current.drivers?.[0]};
 const ownership={received:true,vin,year:2020,make:'SYNTHETIC',model:'TEST',registered_owner:current.insured.name,address:'1 Synthetic Fixture Way',leased:false,lessor:null,lienholder:null};
 const item={...blank,...current,policy:{...blank.policy,...current.policy,effective_date:current.policy.effective_date||'2026-12-01',quote_number:current.policy.quote_number||'SYNTHETIC-COMPLETION-QUOTE'},insured:{...blank.insured,...current.insured},drivers:[driver],ownership,vehicles:[{id:'V-1',vin,year:2020,make:'SYNTHETIC',model:'TEST',owned:true,leased:false,purchase_condition:'Used',ownership}]};
 repo.upsertCase({case:item});
 const add=(id,type,sectionId=id+'S',subjectId)=>{
  if(repo.listDocuments(caseId).some(r=>r.id===id))return;
  const bytes=makePdf([{lines:[type,'SYNTHETIC FIXTURE ONLY','Named Insured: '+item.insured.name,'Effective Date: '+item.policy.effective_date,'Actual reviewed date: 2026-11-30','VIN: '+vin]}]);
  repo.saveDocument(caseId,{id,fileName:id+'.pdf',mimeType:'application/pdf',size:bytes.length,documentType:type,state:'PARSED',classification:{documentType:type,confidence:1,reason:'Explicit synthetic manual review fixture'},logicalDocuments:[{id:sectionId,physicalFileId:id,documentType:type,title:id,startPage:1,endPage:1,presenceStatus:'FOUND',parseStatus:'PARSED',validationStatus:'VALID',classificationSource:'MANUAL',...(subjectId?{subjectType:'DRIVER',subjectId}:{})}]},bytes,id+'.pdf');
 };
 add(applicationId,'AUTO_APPLICATION',applicationSectionId);add(quoteId,'AUTO_QUOTE');add(mvrId,'MVR',mvrId+'S',driver.id);add('FIXTURE_OWN','OWNERSHIP');add('FIXTURE_DASH','DASH','FIXTURE_DASHS',driver.id);
 if(!repo.getCase(caseId).signed)repo.saveSignedCase(caseId,{...repo.getCase(caseId),signed_document_id:applicationId,signed_logical_document_id:applicationSectionId},'SIGNED_VERIFIED');
 for(const [kind,id,logicalDocumentId]of [['signature',applicationId,applicationSectionId],['quote',quoteId,quoteId+'S'],['mvr',mvrId,mvrId+'S']])repo.saveKeyInDateEvidence(caseId,{action:'verify',kind,date:'2026-11-30',same_policy:true,completed_signature:kind==='signature',driver_confirmed:kind==='mvr',driver_key:kind==='mvr'?driver.id:undefined,documentId:id,logicalDocumentId,evidence_page:1});
 return repo.getCase(caseId);
}