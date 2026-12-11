import {sectionRevision} from "../../lib/active-evidence.ts";
import {EXTRACTION_PIPELINE_VERSION,PARSER_VERSION} from "../../lib/document-ingestion.ts";
import {applyDocumentPresence} from "../../lib/document-package.ts";
import {readFileSync} from 'node:fs';
import {inboxRecoveryFixture} from './inbox-recovery.mjs';
import {createBlankAutoCase} from '../../lib/case-factories.ts';
export function syntheticOpcf43Auto({condition='Used',selected=true,bos=true}={}){
 const f=inboxRecoveryFixture(false),item=createBlankAutoCase(),vin='SYNTHETCVN0000001';
 item.insured.name='SYNTHETIC BOS PERSON';Object.assign(item.policy,{effective_date:'2026-12-01',company:'Pembridge',client_code:'SYNBOS'});
 item.vehicles=[{id:'V-1',vin,year:2026,make:'SYNTHETIC',model:'TEST',purchase_condition:condition,owned:true,leased:false,ownership:{received:true,vin,year:2026,make:'SYNTHETIC',model:'TEST',registered_owner:item.insured.name,address:'1 Synthetic Test Way',leased:false,lessor:null,lienholder:null}}];
 item.drivers=[{id:'D-1',name:'SYNTHETIC DRIVER',licence_number:'SYN-D1',relationship:'Insured',principal:true,percentage_use:100,telematics:{enabled:false,app:'',phone:'',email:'',discount_percent:0},convictions:[],mvr_received:'2026-11-30',g1_date:'',g2_date:'',g_date:''}];
 item.coverage.endorsements=selected?['OPCF 43']:[];f.repo.upsertCase({case:item},'CREATE_CASE');f.id=item.case_id;
 const bytes=readFileSync(new URL('../fixtures/p0-v1/application.pdf',import.meta.url));
 for(const [id,type,subjectType,subjectId]of [['APP','AUTO_APPLICATION'],['QUOTE','AUTO_QUOTE'],['OWN','OWNERSHIP','VEHICLE','V-1'],['MVR','MVR','DRIVER','D-1'],['DASH','DASH','DRIVER','D-1'],['BOS','BILL_OF_SALE','VEHICLE','V-1']])f.repo.saveDocument(f.id,{id,fileName:id+'.pdf',mimeType:'application/pdf',size:bytes.length,documentType:type,state:'PARSED',classification:{documentType:type,confidence:1,reason:'Ordinary synthetic manual evidence'},logicalDocuments:[{id:id+'SEC',physicalFileId:id,documentType:type,title:id,presenceStatus:'FOUND',parseStatus:'PARSED',validationStatus:'VALID',classificationSource:'MANUAL',startPage:1,endPage:1,...(subjectType?{subjectType,subjectId}:{})}]},bytes,id+'.pdf');
 const own=f.repo.listDocuments(f.id).find(record=>record.id==='OWN');// Current-version synthetic legacy parse stub, not an OCR acceptance or F3B observation promotion.
 f.repo.updateDocument('OWN',{...own,extractionVersion:EXTRACTION_PIPELINE_VERSION,parserVersion:PARSER_VERSION,raw:{text:'Synthetic Ownership source: VIN '+vin+'; registered owner '+item.insured.name,metadata:{provider:'synthetic-test-stub'}},parsedSources:[{documentId:'OWN',logicalDocumentId:'OWNSEC',documentType:'OWNERSHIP',sourceRevision:sectionRevision(own.logicalDocuments[0]),parsedAt:new Date().toISOString(),confidence:1,data:{vin},warnings:[],fieldEvidence:{}}]});
 f.repo.saveSignedCase(f.id,{...f.repo.getCase(f.id),signed_document_id:'APP',signed_logical_document_id:'APPSEC'},'SIGNED_VERIFIED');
 f.repo.saveNamedInsuredComparison(f.id,{verified:true,applicationDocumentId:'APP',applicationLogicalDocumentId:'APPSEC',quoteDocumentId:'QUOTE',quoteLogicalDocumentId:'QUOTESEC',applicationNames:[item.insured.name],quoteNames:[item.insured.name]});
 for(const [kind,id]of [['signature','APP'],['quote','QUOTE'],['mvr','MVR']])f.repo.saveKeyInDateEvidence(f.id,{action:'verify',kind,date:'2026-11-30',same_policy:true,completed_signature:kind==='signature',driver_confirmed:kind==='mvr',driver_key:kind==='mvr'?'D-1':undefined,documentId:id,logicalDocumentId:id+'SEC',evidence_page:1});
 if(bos)f.repo.saveIntakeProof(f.id,{action:'verify',confirmed:true,purpose:'OPCF43',code:'43',subjectKey:'V-1',documentId:'BOS',logicalDocumentId:'BOSSEC'});
 f.repo.upsertCase({case:applyDocumentPresence(f.repo.getCase(f.id),f.repo.listDocuments(f.id))});
 return f;
}
