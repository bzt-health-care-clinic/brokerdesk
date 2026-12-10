import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {spawn,spawnSync} from "node:child_process";
import {createServer} from "node:net";
import {inboxRecoveryFixture} from "./helpers/inbox-recovery.mjs";
import {openDatabase} from "../local-server/database.mjs";
import {LocalRepositories} from "../local-server/repositories.mjs";
import {SubmissionPilotService} from "../local-server/submission-service.mjs";
import {createBlankCaseForType} from "../lib/new-case.ts";
import {compareKeyInDate,businessDate,reviewKeyInDates,sameDaySignatureContext,datePolicyIdentity} from "../lib/keyin-date-review.ts";
import {evaluateIntakeProfile} from "../lib/intake-profile.ts";
import {deriveStatus} from "../lib/rule-engine.ts";
import {keyInCompletionBlockers,markCaseComplete,markCaseIncomplete} from "../lib/case-completion.ts";
const effective="2026-12-01",bytes=readFileSync(new URL("./fixtures/p0-v1/application.pdf",import.meta.url));
const before=(day,n)=>new Date(Date.parse(day+"T00:00:00Z")-n*86400000).toISOString().slice(0,10);
function fixture(t,type="HAB"){
  const f=inboxRecoveryFixture(false);let db=f.db,repo=f.repo;const item=createBlankCaseForType(type);
  item.insured.name="SYNTHETIC DATE PERSON";Object.assign(item.policy,{effective_date:effective,company:"Pembridge",client_code:"SYNDATE"});
  if(type==="AUTO")item.drivers=[{id:"D-1",name:"SYNTHETIC FIRST",licence_number:"SYN-D1"},{id:"D-2",name:"SYNTHETIC SECOND",licence_number:"SYN-D2"}];
  else item.habitational_risk.risk_address="1 Synthetic date street";
  for(const driver of item.drivers)Object.assign(driver,{telematics:{enabled:false,app:"",phone:"",email:"",discount_percent:0},convictions:[],mvr_received:"2026-11-30",relationship:"Insured",principal:true,percentage_use:50,g1_date:"",g2_date:"",g_date:""});
  // Keep this synthetic Case focused on date transitions, not unrelated checklist items.
  item.documents=item.documents.map(row=>({...row,received:true}));
  repo.upsertCase({case:item},"CREATE_CASE");
  const add=(id,documentType,subjectId)=>repo.saveDocument(item.case_id,{id,fileName:id+".pdf",mimeType:"application/pdf",size:bytes.length,documentType,state:"PARSED",classification:{documentType,confidence:1,reason:"Synthetic manual date evidence"},logicalDocuments:[{id:id+"S",physicalFileId:id,documentType,title:id,presenceStatus:"FOUND",parseStatus:"PARSED",validationStatus:"VALID",classificationSource:"MANUAL",startPage:1,endPage:2,...(subjectId?{subjectType:"DRIVER",subjectId}:{})}]},bytes,id+".pdf");
  add("APP",type==="AUTO"?"AUTO_APPLICATION":"HAB_APPLICATION");add("QUOTE",type==="AUTO"?"AUTO_QUOTE":"HAB_QUOTE");
  if(type==="AUTO"){add("MVR1","MVR","D-1");add("MVR2","MVR","D-2");}
  repo.saveSignedCase(item.case_id,{...repo.getCase(item.case_id),signed_document_id:"APP",signed_logical_document_id:"APPS"},"SIGNED_VERIFIED");
  repo.saveNamedInsuredComparison(item.case_id,{verified:true,applicationDocumentId:"APP",applicationLogicalDocumentId:"APPS",quoteDocumentId:"QUOTE",quoteLogicalDocumentId:"QUOTES",applicationNames:[item.insured.name],quoteNames:[item.insured.name]});
  t.after(async()=>{await f.stop?.();if(db.isOpen)db.close();f.close();});
  const request=(kind,date,driver_key,page=1)=>({action:"verify",kind,date,same_policy:true,completed_signature:kind==="signature",driver_confirmed:kind==="mvr",driver_key,documentId:kind==="signature"?"APP":kind==="quote"?"QUOTE":driver_key==="D-2"?"MVR2":"MVR1",logicalDocumentId:kind==="signature"?"APPS":kind==="quote"?"QUOTES":driver_key==="D-2"?"MVR2S":"MVR1S",evidence_page:page});
  const confirm=(kind,date,driver,page)=>repo.saveKeyInDateEvidence(item.case_id,request(kind,date,driver,page));
  const review=()=>reviewKeyInDates(repo.getCase(item.case_id),repo.listDocuments(item.case_id));
  const reopen=()=>{db.close();db=openDatabase(f.paths.database);repo=new LocalRepositories(db,f.paths);return repo.getCase(item.case_id);};
  return {f,id:item.case_id,paths:f.paths,get repo(){return repo;},get db(){return db;},request,confirm,review,reopen,add};
}
for(const kind of ["signature","quote","mvr"])for(const days of [0,1,29,30,31])test(kind+" natural-day threshold "+days,()=>{
  const result=compareKeyInDate(kind,before(effective,days),effective);
  assert.equal(result.days,days);assert.equal(result.status,kind==="mvr"&&days>=30?"STOP":(kind==="signature"&&days===0)||days>=30?"REVIEW":"PASS");
});
for(const type of ["AUTO","HAB","CONDO","TENANT"])for(const days of [0,1,29,30,31])test(type+" actual preflight/readiness and reopened date evidence / "+days,t=>{
  const f=fixture(t,type);f.confirm("signature",before(effective,days));f.confirm("quote",before(effective,days));
  if(type==="AUTO"){f.confirm("mvr",before(effective,days),"D-1");f.confirm("mvr",before(effective,days),"D-2");}
  f.reopen();const item=f.repo.getCase(f.id),records=f.repo.listDocuments(f.id),result=evaluateIntakeProfile(item,records);
  assert.deepEqual(result.keyin_dates,f.review());assert.equal(result.keyin_dates.status,type==="AUTO"&&days>=30?"STOP":days===0||days>=30?"REVIEW":"PASS");
  assert.equal(result.keyin_dates.findings.length,type==="AUTO"?4:2);assert.equal(result.keyin_dates.can_continue,days!==0&&!(type==="AUTO"&&days>=30));
  for(const row of result.keyin_dates.findings){assert.equal(row.days,days);assert(row.message.includes(effective));assert(row.message.includes("calendar days"));assert(row.sources.some(s=>s.includes(".pdf")&&s.includes("p.1")));}
  assert.equal(deriveStatus({...item,status:"in_review"},[],result.keyin_dates),days===0||(type==="AUTO"&&days>=30)?"needs_confirmation":"ready_to_key_in");
  if(type!=="AUTO"){
    assert.equal(result.passed,true,"date STOP/age never becomes an intake import/export blocker");
    if(days===0){assert.throws(()=>f.repo.upsertCase({case:{...item,status:"ready_to_key_in"}}),/SAME-DAY SIGNATURE \/ WARNING/);assert.throws(()=>f.repo.upsertCase({case:{...item,status:"keyed"}}),/SAME-DAY SIGNATURE \/ WARNING/);}
    else {assert.equal(f.repo.upsertCase({case:{...item,status:"ready_to_key_in"}}).status,"ready_to_key_in");assert.equal(f.repo.upsertCase({case:{...f.repo.getCase(f.id),status:"keyed"}}).status,"keyed");}
  }
});
test("unassigned MVR with an extracted licence cannot verify another driver; prior proof becomes invalid on conflict",t=>{
  const f=fixture(t,"AUTO");const data=f.repo.getCase(f.id);
  data.drivers[0].licence_number="D00001000240316";
  data.drivers[1].licence_number="S00001000160417";
  f.repo.upsertCase({case:data});
  const unassigned=f.repo.listDocuments(f.id).find(r=>r.id==="MVR2");
  const logicalDocuments=unassigned.logicalDocuments.map(({subjectType,subjectId,...section})=>section);
  const legacy={...unassigned,logicalDocuments};
  f.repo.updateDocument("MVR2",legacy);
  const wrong={...f.request("mvr","2026-11-02","D-1"),documentId:"MVR2",logicalDocumentId:"MVR2S"};
  f.repo.saveKeyInDateEvidence(f.id,wrong); // Manual path, before any readable licence.
  const parsedSources=[{documentId:"MVR2",logicalDocumentId:"MVR2S",documentType:"MVR",parsedAt:"2099-01-01T00:00:00Z",
    data:{licenceNumber:"s0000-10001-60417"},fieldEvidence:{licenceNumber:[{page:1,text:"S0000-10001-60417"}]},warnings:[]}];
  f.repo.updateDocument("MVR2",{...legacy,parsedSources});
  f.reopen();
  assert.equal(f.review().findings.find(r=>r.id==="mvr:D-1").status,"UNVERIFIED");
  assert.throws(()=>f.repo.saveKeyInDateEvidence(f.id,wrong),/different driver.*conflicting licence/);
  f.confirm("mvr","2026-11-02","D-2");
  assert.equal(f.review().findings.find(r=>r.id==="mvr:D-2").status,"PASS");
});
test("missing or invalid dates never pass; reversed signature and quote conflict; inspection time is not signature date",t=>{
  const f=fixture(t);assert.equal(f.review().status,"UNVERIFIED");assert.equal(f.repo.getCase(f.id).signed,true);assert(f.repo.getCase(f.id).signed_verified_at);
  const sameInspectionDay=f.repo.getCase(f.id);sameInspectionDay.policy.effective_date=businessDate(sameInspectionDay.signed_verified_at,"signature");f.repo.upsertCase({case:sameInspectionDay});assert.equal(f.review().findings[0].status,"UNVERIFIED","same-day inspection time is never a completed-signature date");sameInspectionDay.policy.effective_date=effective;f.repo.upsertCase({case:sameInspectionDay});
  for(const value of ["","2026-02-30","2026-12-01T10:00:00","draft","planned 2026-11-30"]){assert.equal(businessDate(value,"signature"),undefined);assert.throws(()=>f.confirm("signature",value));}
  for(const kind of ["signature","quote"]){const row=compareKeyInDate(kind,"2026-12-02",effective);assert.equal(row.status,"CONFLICT");assert.equal(row.days,-1);}
  assert.deepEqual(compareKeyInDate("mvr","2026-12-02",effective),{status:"PASS",days:-1});
  f.confirm("signature","2026-12-02");f.confirm("quote","2026-11-30");const row=f.review().findings[0];assert.equal(row.status,"CONFLICT");assert.match(row.message,/-1 calendar days.*later than/);
});
test("offset-qualified signing times use Toronto's day across midnight and DST",()=>{
  assert.equal(businessDate("2026-12-01T02:30:00Z","signature"),"2026-11-30");
  assert.equal(compareKeyInDate("signature","2026-12-01T02:30:00Z",effective).days,1);
  assert.equal(compareKeyInDate("signature","2026-12-01T05:00:00Z",effective).status,"REVIEW");
  assert.equal(compareKeyInDate("signature","2026-03-08T23:30:00-04:00","2026-03-09").days,1);
  assert.equal(businessDate("2026-03-08T03:00:00Z","quote"),undefined);assert.equal(businessDate("2026-03-08","quote"),"2026-03-08");
});
test("each policy uses its own effective day, and each applicable Auto driver has an independent MVR",t=>{
  const auto=fixture(t,"AUTO"),home=fixture(t,"TENANT");auto.confirm("signature","2026-11-30");auto.confirm("quote","2026-11-30");auto.confirm("mvr","2026-11-01","D-1");auto.confirm("mvr","2026-11-02","D-2");
  const rows=auto.review().findings.filter(r=>r.kind==="mvr");assert.deepEqual(rows.map(r=>[r.id,r.days,r.status]),[["mvr:D-1",30,"STOP"],["mvr:D-2",29,"PASS"]]);
  let h=home.repo.getCase(home.id);h.policy.effective_date="2026-12-02";home.repo.upsertCase({case:h});home.confirm("signature","2026-12-01");home.confirm("quote","2026-12-01");home.reopen();assert.equal(home.review().findings[0].days,1);assert(!home.review().findings.some(r=>r.kind==="mvr"));
  auto.confirm("mvr","2026-12-02","D-1");const later=auto.review().findings.find(r=>r.id==="mvr:D-1");assert.equal(later.status,"PASS");assert.doesNotMatch(later.message,/resolve the conflict/);assert.equal(later.days,-1);assert.match(later.message,/Driver 1.*2026-12-02.*2026-12-01.*-1 calendar days/);
  assert.throws(()=>home.confirm("mvr","2026-11-01","D-1"),/does not apply/);
});
test("signature/quote source disagreement, invalid evidence and unresolved effective-date conflict stay unverified",t=>{
  const f=fixture(t);f.confirm("signature","2026-11-29",undefined,1);f.confirm("signature","2026-11-30",undefined,2);f.confirm("quote","2026-11-30");
  f.confirm("quote","2026-11-29",undefined,2);
  let result=f.review();assert.equal(result.findings[1].status,"CONFLICT");
  f.repo.saveKeyInDateEvidence(f.id,{action:"revoke",id:f.repo.getCase(f.id).keyin_date_evidence.find(row=>row.kind==="quote"&&row.evidence_page===2).id});
  assert.equal(result.findings[0].status,"CONFLICT");assert.match(result.findings[0].message,/2 calendar days.*1 calendar days/);
  f.repo.saveKeyInDateEvidence(f.id,{action:"revoke",id:f.repo.getCase(f.id).keyin_date_evidence.find(row=>row.kind==="signature"&&row.evidence_page===1).id});assert.equal(f.review().status,"PASS");
  const item=f.repo.getCase(f.id);item.field_sources=[{field:"effectiveDate",status:"conflict",values:[],resolved_value:null}];f.repo.upsertCase({case:item});assert.equal(f.review().status,"CONFLICT");
  item.field_sources=[];f.repo.upsertCase({case:item});const doc=f.repo.listDocuments(f.id).find(r=>r.id==="QUOTE");f.repo.updateDocument("QUOTE",{...doc,staleExtraction:true});assert.equal(f.review().status,"UNVERIFIED");
});
test("only current signed completion and this policy/driver's original can be confirmed",t=>{
  const f=fixture(t,"AUTO"),other=fixture(t,"HAB");
  assert.throws(()=>f.repo.saveKeyInDateEvidence(f.id,{...f.request("signature","2026-11-30"),completed_signature:false}),/completed/);
  assert.throws(()=>f.repo.saveKeyInDateEvidence(f.id,{...f.request("quote","2026-11-30"),same_policy:false}),/this policy/);
  assert.throws(()=>f.repo.saveKeyInDateEvidence(f.id,{...f.request("mvr","2026-11-30","D-1"),documentId:"MVR2",logicalDocumentId:"MVR2S"}),/different driver/);
  f.confirm("mvr","2026-11-30","D-1");const item=f.repo.getCase(f.id);item.drivers[0].licence_number="SYN-NEW";f.repo.upsertCase({case:item});assert.equal(f.review().findings.find(r=>r.id==="mvr:D-1").status,"UNVERIFIED");
  assert.equal(other.review().status,"UNVERIFIED");
});
test("same-day sources preserve draft save, normal BDZIP import and historical correction",t=>{
  const f=fixture(t);f.confirm("signature",effective);f.confirm("quote","2026-11-30");
  f.repo.saveKeyInDateEvidence(f.id,{action:"override_same_day",reason:"Synthetic local-only acknowledgment",context:sameDaySignatureContext(f.repo.getCase(f.id))});
  assert.equal(f.review().can_continue,true);
  const pilot=new SubmissionPilotService(f.db,f.paths,f.repo,{reviewedV04:false});const sent=pilot.exportCase(f.id,{id:"PILOT-BROKER-1",name:"Synthetic Broker"});
  assert.equal(sent.manifest.preflight.keyin_dates.status,"REVIEW");const imported=pilot.importArchive(sent.archive,sent.filename);assert.equal(imported.imported,true);
  assert.equal(reviewKeyInDates(f.repo.getCase(imported.case_id),f.repo.listDocuments(imported.case_id)).status,"REVIEW");
  assert.equal(sent.manifest.preflight.keyin_dates.can_continue,false);
  assert.equal(f.repo.getCase(imported.case_id).same_day_signature_override,undefined);
  let item=f.repo.getCase(f.id);item.policy.effective_date="2026-12-02";f.repo.upsertCase({case:item});assert.equal(f.review().status,"PASS");
  f.repo.upsertCase({case:{...f.repo.getCase(f.id),status:"keyed"}});item=f.repo.getCase(f.id);item.policy.effective_date=effective;f.repo.upsertCase({case:item});assert.equal(f.repo.getCase(f.id).policy.effective_date,effective);assert.equal(f.review().status,"REVIEW");
});
test("legacy unbound quote/MVR values and import/verification timestamps do not clear dates or duplicate quote-age rules",t=>{
  const f=fixture(t,"AUTO");f.repo.saveIntakeWarningFacts(f.id,{quote_issued_date:"2026-11-01",quote_bound:false});
  const item=f.repo.getCase(f.id);item.drivers[0].mvr_reply_date="2026-11-30";f.repo.upsertCase({case:item});
  const profile=evaluateIntakeProfile(f.repo.getCase(f.id),f.repo.listDocuments(f.id));assert.equal(profile.keyin_dates.status,"UNVERIFIED");assert(!profile.warnings.some(r=>r.code==="INTAKE_QUOTE_AGE"));
});
test("real Node HTTP date entry and readiness PUT require same-day acknowledgment but allow correction and 30-day warnings",async t=>{
  const f=fixture(t);const reservation=createServer();await new Promise(r=>reservation.listen(0,"127.0.0.1",r));const port=reservation.address().port;await new Promise(r=>reservation.close(r));
  const child=spawn(process.execPath,["local-server/server.mjs"],{windowsHide:true,stdio:["ignore","pipe","pipe"],env:{...process.env,BROKERDESK_DATA_DIR:f.paths.base,BROKERDESK_LOCAL_API_PORT:String(port),BROKERDESK_MODE:"auditor"}});child.stdout.resume();child.stderr.resume();const closed=new Promise(r=>child.once("close",r));f.f.stop=async()=>{if(child.exitCode===null)spawnSync("taskkill",["/PID",String(child.pid),"/T","/F"],{windowsHide:true,stdio:"ignore"});await closed;};
  const base="http://127.0.0.1:"+port;let ready=false;for(let i=0;i<100;i++){try{if((await fetch(base+"/health")).ok){ready=true;break;}}catch{}await new Promise(r=>setTimeout(r,50));}assert(ready);
  const post=(suffix,body,method="POST")=>fetch(base+"/cases/"+f.id+suffix,{method,headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
  assert.equal((await post("/keyin-date-evidence",f.request("signature",effective))).status,200);assert.equal((await post("/keyin-date-evidence",f.request("quote","2026-11-30"))).status,200);
  const review=await(await fetch(base+"/cases/"+f.id+"/keyin-date-review")).json();assert.equal(review.status,"REVIEW");assert.equal(review.can_continue,false);
  assert.equal((await post("",{case:{...f.repo.getCase(f.id),status:"ready_to_key_in"}},"PUT")).status,409);
  assert.equal((await post("",{case:{...f.repo.getCase(f.id),label:"SYNTHETIC CORRECTABLE DRAFT"}},"PUT")).status,200);
  const override={action:"override_same_day",reason:"Synthetic reviewed case",context:sameDaySignatureContext(f.repo.getCase(f.id))};
  assert.equal((await post("/keyin-date-evidence",override)).status,200);assert.equal(f.review().can_continue,true);
  f.reopen();assert.equal(f.review().can_continue,true);
  const held=f.repo.getCase(f.id);held.uw_referral_pending=true;f.repo.upsertCase({case:held});
  const rejected=await post("",{case:{...f.repo.getCase(f.id),status:"ready_to_key_in"}},"PUT");assert.equal(rejected.status,409);assert.match((await rejected.json()).error,/Underwriting referral/);
  held.uw_referral_pending=false;f.repo.upsertCase({case:held});
  assert.equal((await post("/keyin-date-evidence",f.request("signature","2026-11-01"))).status,200);
  assert.equal((await(await fetch(base+"/cases/"+f.id+"/keyin-date-review")).json()).status,"REVIEW");
  assert.equal(f.repo.getCase(f.id).same_day_signature_override,undefined);
  assert.equal((await post("",{case:{...f.repo.getCase(f.id),status:"ready_to_key_in"}},"PUT")).status,200);
});


test("ordinary edits to an existing ready Case clear readiness without blocking correction; invalid effective day stays unverified",t=>{
  const f=fixture(t);f.confirm("signature","2026-11-30");f.confirm("quote","2026-11-30");
  f.repo.upsertCase({case:{...f.repo.getCase(f.id),status:"ready_to_key_in"}});
  let item=f.repo.getCase(f.id);item.policy.effective_date="2026-11-30";item=f.repo.upsertCase({case:item});
  assert.equal(item.status,"needs_confirmation");assert.equal(f.review().status,"REVIEW");
  item.policy.effective_date="2026-02-30";f.repo.upsertCase({case:item});assert.equal(f.review().status,"UNVERIFIED");
  item.policy.effective_date=effective;f.repo.upsertCase({case:item});assert.equal(f.review().status,"PASS");
});
test("a source saved under another policy cannot become this policy's date, even with the same business line",t=>{
  const f=fixture(t);const other=createBlankCaseForType("HAB");f.repo.upsertCase({case:other});
  f.repo.saveDocument(other.case_id,{id:"OTHER_QUOTE",fileName:"other-policy.pdf",mimeType:"application/pdf",size:bytes.length,documentType:"HAB_QUOTE",state:"PARSED",classification:{documentType:"HAB_QUOTE",confidence:1,reason:"Synthetic other policy"},logicalDocuments:[{id:"OTHER_S",physicalFileId:"OTHER_QUOTE",documentType:"HAB_QUOTE",title:"Other policy",presenceStatus:"FOUND",parseStatus:"PARSED",validationStatus:"VALID",classificationSource:"MANUAL",startPage:1,endPage:1}]},bytes,"other-policy.pdf");
  assert.throws(()=>f.repo.saveKeyInDateEvidence(f.id,{...f.request("quote","2026-11-30"),documentId:"OTHER_QUOTE",logicalDocumentId:"OTHER_S"}),/this Case's active/);
  assert.equal(f.review().status,"UNVERIFIED");assert.equal((f.repo.getCase(f.id).keyin_date_evidence??[]).length,0);
});


test("Auto with unidentified drivers cannot silently treat all MVR dates as not applicable",t=>{
  const f=fixture(t,"AUTO");f.confirm("signature","2026-11-30");f.confirm("quote","2026-11-30");
  const item=f.repo.getCase(f.id);item.drivers=[];f.repo.upsertCase({case:item});f.reopen();
  const dates=f.review();assert.equal(dates.status,"UNVERIFIED");assert.equal(dates.can_continue,false);
  assert(dates.findings.some(row=>row.kind==="mvr"&&row.status==="UNVERIFIED"&&/not yet identified/.test(row.label)));
});


test("changing this Case's carrier/policy/quote identity cannot reuse an old date attestation",t=>{
  const f=fixture(t);let item=f.repo.getCase(f.id);item.policy.quote_number="SYN-Q1";f.repo.upsertCase({case:item});f.confirm("signature","2026-11-30");f.confirm("quote","2026-11-30");assert.equal(f.review().status,"PASS");
  item=f.repo.getCase(f.id);item.policy.quote_number="SYN-Q2";f.repo.upsertCase({case:item});f.reopen();assert.equal(f.review().status,"UNVERIFIED");
  f.confirm("signature","2026-11-30");f.confirm("quote","2026-11-30");assert.equal(f.review().status,"PASS");
  item=f.repo.getCase(f.id);item.policy.company="  pembridge  ";f.repo.upsertCase({case:item});assert.equal(f.review().status,"PASS","format-only insurer differences do not change identity");
});


test("an explicitly linked signing audit supplies completion time but never verifies the application itself",t=>{
  const f=fixture(t);f.add("AUDIT","OTHER");const request={...f.request("signature","2026-12-01T05:00:00Z"),documentId:"AUDIT",logicalDocumentId:"AUDITS"};
  assert.throws(()=>f.repo.saveKeyInDateEvidence(f.id,request),/Confirm this signing audit/);
  f.repo.saveKeyInDateEvidence(f.id,{...request,signature_audit_confirmed:true});f.confirm("quote","2026-11-30");f.reopen();
  let item=f.repo.getCase(f.id);const date=item.keyin_date_evidence.find(row=>row.kind==="signature");assert.equal(date.document_type,"OTHER");assert.equal(date.signature_application.document_id,"APP");assert.equal(f.review().status,"REVIEW");assert.equal(f.review().can_continue,false);assert.match(f.review().findings[0].message,/AUDIT.pdf/);
  f.repo.saveSignedCase(f.id,item,"SIGNED_UNVERIFIED");assert.equal(f.review().findings[0].status,"UNVERIFIED");
  assert.throws(()=>f.repo.saveKeyInDateEvidence(f.id,{...request,signature_audit_confirmed:true}),/current signed application/);
  assert.equal(f.repo.getCase(f.id).signed,false);assert.equal(f.repo.listDocuments(f.id).length,3);
});

const requiredNames=["SYNTHETIC REQUIRED FIRST","SYNTHETIC REQUIRED SECOND"];
const signerEntry=(name,date,overrides={})=>({name,completed:true,date,documentId:"APP",logicalDocumentId:"APPS",evidence_page:1,same_application:true,...overrides});
const signerRequest=(f,entries,names=requiredNames)=>({...f.request("signature",""),required_signers:{roster_confirmed:true,names,entries}});
const saveSigners=(f,entries,names)=>f.repo.saveKeyInDateEvidence(f.id,signerRequest(f,entries,names));
function supportAuto(f){
  let item=f.repo.getCase(f.id);const vin="SYNTHETICVIN00001";
  item.vehicles=[{id:"V-1",vin,year:2026,make:"SYNTHETIC",model:"TEST",owned:true,leased:false,ownership:{received:true,vin,year:2026,make:"SYNTHETIC",model:"TEST",registered_owner:item.insured.name,address:"1 Synthetic Test Way",leased:false,lessor:null,lienholder:null}}];
  f.repo.upsertCase({case:item});f.add("OWN","OWNERSHIP");f.add("DASH","DASH");
  const own=f.repo.listDocuments(f.id).find(row=>row.id==="OWN");f.repo.updateDocument("OWN",{...own,parsedSources:[{documentId:"OWN",logicalDocumentId:"OWNS",documentType:"OWNERSHIP",parsedAt:new Date().toISOString(),confidence:1,data:{vin},warnings:[],fieldEvidence:{}}]});
}
for(const type of ["AUTO","HAB","CONDO","TENANT"])for(const gap of [0,1])test(type+" required signers use the last actual Toronto day after save/reopen / "+gap,t=>{
  const f=fixture(t,type);f.confirm("quote","2026-11-30");
  if(type==="AUTO")supportAuto(f);
  if(type==="AUTO"){f.confirm("mvr","2026-11-30","D-1");f.confirm("mvr","2026-11-30","D-2");}
  saveSigners(f,[signerEntry(requiredNames[0],"2026-11-28"),signerEntry(requiredNames[1],gap?"2026-12-01T02:30:00Z":"2026-12-01T05:00:00Z")]);
  f.reopen();const row=f.review().findings[0];assert.equal(row.days,gap);assert.equal(row.actual_date,gap?"2026-11-30":effective);assert.equal(row.status,gap?"PASS":"REVIEW");
  assert(row.sources.some(value=>value.includes(requiredNames[0])&&value.includes("2026-11-28")));assert(row.sources.some(value=>value.includes(requiredNames[1])&&value.includes("APP.pdf")));
  for(const status of ["ready_to_key_in","keyed"]){
    if(!gap){assert.throws(()=>f.repo.upsertCase({case:{...f.repo.getCase(f.id),status}}),/SAME-DAY SIGNATURE \/ WARNING/);assert.notEqual(f.repo.getCase(f.id).status,status);}
    else assert.equal(f.repo.upsertCase({case:{...f.repo.getCase(f.id),status}}).status,status);
  }
});
test("required-signer progress, missing dates and unsigned application never infer completion",t=>{
  const f=fixture(t);f.confirm("quote","2026-11-30");
  saveSigners(f,[signerEntry(requiredNames[0],"2026-11-29"),signerEntry(requiredNames[1],"2026-12-01",{completed:false})]);f.reopen();assert.equal(f.review().status,"UNVERIFIED");
  let stored=f.repo.getCase(f.id).keyin_date_evidence.find(row=>row.required_signers);assert.equal(stored.required_signers.entries[1].date,"","an unfinished person's date is not actual signing evidence");
  saveSigners(f,[signerEntry(requiredNames[0],"2026-11-29"),signerEntry(requiredNames[1],"")]);assert.equal(f.review().status,"UNVERIFIED");
  saveSigners(f,[signerEntry(requiredNames[0],"2026-11-29")]);assert.equal(f.review().status,"UNVERIFIED","a missing required signer is not inferred signed");
  f.repo.saveSignedCase(f.id,f.repo.getCase(f.id),"SIGNED_UNVERIFIED");
  saveSigners(f,[signerEntry(requiredNames[0],"2026-11-29"),signerEntry(requiredNames[1],"2026-11-30")]);f.reopen();assert.equal(f.repo.getCase(f.id).signed,false);assert.equal(f.review().status,"UNVERIFIED");
  f.repo.saveSignedCase(f.id,{...f.repo.getCase(f.id),signed_document_id:"APP",signed_logical_document_id:"APPS"},"SIGNED_VERIFIED");assert.equal(f.review().status,"PASS");
});
test("optional signatures never set completion; conflicting signer or whole-application dates are not maximized",t=>{
  const f=fixture(t);f.confirm("quote","2026-11-30");const entries=[signerEntry(requiredNames[0],"2026-11-29"),signerEntry(requiredNames[1],"2026-11-30")];
  saveSigners(f,[...entries,signerEntry("SYNTHETIC OPTIONAL WITNESS","2026-12-02",{required:false})]);f.reopen();assert.equal(f.review().findings[0].days,1);assert.equal(f.review().status,"PASS");
  assert.deepEqual(f.repo.getCase(f.id).keyin_date_evidence.find(row=>row.required_signers).required_signers.optional_names,["SYNTHETIC OPTIONAL WITNESS"]);
  saveSigners(f,[...entries,signerEntry(requiredNames[1],effective,{evidence_page:2})]);assert.equal(f.review().status,"CONFLICT");assert.notEqual(f.review().status,"STOP");
  saveSigners(f,entries);f.confirm("signature",effective);assert.equal(f.review().status,"CONFLICT","a conflicting whole-application date cannot be resolved by maximum");
  const whole=f.repo.getCase(f.id).keyin_date_evidence.find(row=>row.kind==="signature"&&!row.required_signers);f.repo.saveKeyInDateEvidence(f.id,{action:"revoke",id:whole.id});assert.equal(f.review().status,"PASS");
  f.repo.saveKeyInDateEvidence(f.id,{...signerRequest(f,[entries[0],signerEntry("SYNTHETIC ALTERNATE REQUIRED","2026-11-30")],[requiredNames[0],"SYNTHETIC ALTERNATE REQUIRED"]),evidence_page:2});assert.equal(f.review().status,"CONFLICT");assert.match(f.review().findings[0].message,/Required-signer lists disagree/);
});
test("ordinary replacement of signer audit and application invalidates the old completion sources",t=>{
  const f=fixture(t);f.add("AUDIT","OTHER");f.confirm("quote","2026-11-30");
  const entries=[signerEntry(requiredNames[0],"2026-11-29"),signerEntry(requiredNames[1],"2026-11-30",{documentId:"AUDIT",logicalDocumentId:"AUDITS"})];saveSigners(f,entries);assert.equal(f.review().status,"PASS");
  const replace=(old,id,type)=>f.repo.saveDocument(f.id,{id,fileName:id+".pdf",mimeType:"application/pdf",size:bytes.length,documentType:type,state:"PARSED",classification:{documentType:type,confidence:1,reason:"Ordinary synthetic replacement"},logicalDocuments:[{id:id+"S",physicalFileId:id,documentType:type,title:id,presenceStatus:"FOUND",parseStatus:"PARSED",validationStatus:"VALID",classificationSource:"MANUAL",startPage:1,endPage:2}]},bytes,id+".pdf","REPLACE_DOCUMENT",old);
  replace("AUDIT","AUDIT2","OTHER");f.reopen();assert.equal(f.review().status,"UNVERIFIED");
  saveSigners(f,[entries[0],{...entries[1],documentId:"AUDIT2",logicalDocumentId:"AUDIT2S"}]);assert.equal(f.review().status,"PASS");
  replace("APP","APP2","HAB_APPLICATION");assert.equal(f.repo.getCase(f.id).signed,false);f.repo.saveSignedCase(f.id,{...f.repo.getCase(f.id),signed_document_id:"APP2",signed_logical_document_id:"APP2S"},"SIGNED_VERIFIED");f.reopen();assert.equal(f.review().findings[0].status,"UNVERIFIED");assert(f.repo.getCase(f.id).keyin_date_evidence.some(row=>row.required_signers),"old confirmation remains history, never silently rebound");
});
test("historical keyed same-day warning reopens as history but cannot authorize a new completion",t=>{
  const f=fixture(t);f.confirm("quote","2026-11-30");const first=signerEntry(requiredNames[0],"2026-11-29");saveSigners(f,[first,signerEntry(requiredNames[1],"2026-11-30")]);
  f.repo.upsertCase({case:{...f.repo.getCase(f.id),status:"keyed"}});saveSigners(f,[first,signerEntry(requiredNames[1],effective)]);f.reopen();
  assert.equal(f.repo.getCase(f.id).status,"keyed");assert.equal(f.review().status,"REVIEW");
  f.repo.upsertCase({case:{...f.repo.getCase(f.id),label:"SYNTHETIC HISTORICAL CORRECTION"}});assert.equal(f.repo.getCase(f.id).status,"keyed");
  f.repo.upsertCase({case:markCaseIncomplete(f.repo.getCase(f.id))});assert.equal(f.repo.getCase(f.id).status,"incomplete");
  assert.throws(()=>f.repo.upsertCase({case:markCaseComplete(f.repo.getCase(f.id))}),/SAME-DAY SIGNATURE \/ WARNING/);assert.equal(f.repo.getCase(f.id).status,"incomplete");
  saveSigners(f,[first,signerEntry(requiredNames[1],"2026-11-30")]);assert.equal(f.repo.upsertCase({case:markCaseComplete(f.repo.getCase(f.id))}).status,"keyed");
});
test("Auto with one driver's MVR missing keeps that uncertainty through ordinary BDZIP transfer and reopen",t=>{
  const f=fixture(t,"AUTO");supportAuto(f);f.confirm("quote","2026-11-30");f.confirm("mvr","2026-11-30","D-1");saveSigners(f,[signerEntry(requiredNames[0],"2026-11-29"),signerEntry(requiredNames[1],"2026-11-30")]);
  f.reopen();assert.deepEqual(f.review().findings.map(row=>row.status),["PASS","PASS","PASS","UNVERIFIED"]);assert.equal(f.review().can_continue,false);
  const pilot=new SubmissionPilotService(f.db,f.paths,f.repo,{reviewedV04:false});const sent=pilot.exportCase(f.id,{id:"PILOT-BROKER-1",name:"Synthetic Broker"});assert.equal(sent.manifest.preflight.passed,true);assert.equal(sent.manifest.preflight.keyin_dates.status,"UNVERIFIED");
  const imported=pilot.importArchive(sent.archive,sent.filename);f.reopen();const review=()=>reviewKeyInDates(f.repo.getCase(imported.case_id),f.repo.listDocuments(imported.case_id));
  assert.deepEqual(review().findings.map(row=>row.status),["PASS","PASS","PASS","UNVERIFIED"]);assert.equal(review().can_continue,false);assert.throws(()=>f.repo.upsertCase({case:{...f.repo.getCase(imported.case_id),status:"ready_to_key_in"}}),/DATE UNVERIFIED/);
  const mvr=f.repo.listDocuments(imported.case_id).find(row=>row.documentType==="MVR"&&row.logicalDocuments.some(section=>section.subjectId==="D-2"));
  f.repo.saveKeyInDateEvidence(imported.case_id,{...f.request("mvr","2026-11-30","D-2"),documentId:mvr.id,logicalDocumentId:mvr.logicalDocuments.find(section=>section.subjectId==="D-2").id});f.reopen();assert.equal(review().status,"PASS");
});
test("real Auto HTTP required-signer evidence requires a same-day override and blocks an Auto MVR at 30/31 days",async t=>{
  const f=fixture(t,"AUTO");supportAuto(f);f.confirm("quote","2026-11-30");f.confirm("mvr","2026-11-30","D-1");f.confirm("mvr","2026-11-30","D-2");
  const reservation=createServer();await new Promise(r=>reservation.listen(0,"127.0.0.1",r));const port=reservation.address().port;await new Promise(r=>reservation.close(r));
  const child=spawn(process.execPath,["local-server/server.mjs"],{windowsHide:true,stdio:["ignore","pipe","pipe"],env:{...process.env,BROKERDESK_DATA_DIR:f.paths.base,BROKERDESK_LOCAL_API_PORT:String(port),BROKERDESK_MODE:"auditor"}});child.stdout.resume();child.stderr.resume();const closed=new Promise(r=>child.once("close",r));f.f.stop=async()=>{if(child.exitCode===null)spawnSync("taskkill",["/PID",String(child.pid),"/T","/F"],{windowsHide:true,stdio:"ignore"});await closed;};
  const base="http://127.0.0.1:"+port;let ready=false;for(let i=0;i<100;i++){try{if((await fetch(base+"/health")).ok){ready=true;break;}}catch{}await new Promise(r=>setTimeout(r,50));}assert(ready);
  const post=(suffix,body,method="POST")=>fetch(base+"/cases/"+f.id+suffix,{method,headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
  const sendSigners=async gap=>{const response=await post("/keyin-date-evidence",signerRequest(f,[signerEntry(requiredNames[0],before(effective,gap+1)),signerEntry(requiredNames[1],before(effective,gap))]));assert.equal(response.status,200,await response.text());};
  await sendSigners(0);for(const status of ["ready_to_key_in","keyed"]){const response=await post("",{case:{...f.repo.getCase(f.id),status}},"PUT");assert.equal(response.status,409);assert.match((await response.json()).error,/SAME-DAY SIGNATURE \/ WARNING/);assert.notEqual(f.repo.getCase(f.id).status,status);}
  assert.equal((await post("",{case:{...f.repo.getCase(f.id),label:"SYNTHETIC AUTO DRAFT CORRECTION"}},"PUT")).status,200);
  const override={action:"override_same_day",reason:"Synthetic exception",context:sameDaySignatureContext(f.repo.getCase(f.id))};
  assert.equal((await post("/keyin-date-evidence",override)).status,200);
  assert.equal(f.review().can_continue,true);
  const auditRow=f.f.db.prepare("SELECT details_json FROM audit_events WHERE case_id=? AND action='KEYIN_SAME_DAY_OVERRIDE'").get(f.id);
  assert.deepEqual(JSON.parse(auditRow.details_json),{reason:override.reason,date:effective,effectiveDate:effective});
  for(const gap of [29,0,-1,-31]){
    const confirmed=await post("/keyin-date-evidence",f.request("mvr",before(effective,gap),"D-2"));assert.equal(confirmed.status,200);await confirmed.arrayBuffer();
    const review=await(await fetch(base+"/cases/"+f.id+"/keyin-date-review")).json();assert.equal(review.findings.find(row=>row.id==="mvr:D-2").status,"PASS");assert.equal(review.can_continue,true);
    for(const status of ["ready_to_key_in","keyed"]){const response=await post("",{case:{...f.repo.getCase(f.id),status}},"PUT");assert.equal(response.status,200,await response.text());}
    const reset=await post("",{case:{...f.repo.getCase(f.id),status:"in_review"}},"PUT");assert.equal(reset.status,200);await reset.arrayBuffer();
  }
  for(const gap of [30,31]){
    assert.equal((await post("/keyin-date-evidence",f.request("mvr",before(effective,gap),"D-2"))).status,200);
    assert.equal(f.review().status,"STOP");
    for(const status of ["ready_to_key_in","keyed"]){
      const response=await post("",{case:{...f.repo.getCase(f.id),status}},"PUT");
      assert.equal(response.status,409);assert.match((await response.json()).error,/MVR AGE \/ STOP/);
    }
  }
  assert.equal((await post("/keyin-date-evidence",f.request("mvr",before(effective,29),"D-2"))).status,200);
  assert.equal(f.review().can_continue,true);
  for(const status of ["ready_to_key_in","keyed"]){
    const response=await post("",{case:{...f.repo.getCase(f.id),status}},"PUT");
    assert.equal(response.status,200,await response.text());
  }
});


// Grace's 2026-12-02 Intact notice supersedes only this carrier's new-business same-day override.
for(const type of ["AUTO","HAB","CONDO","TENANT"])for(const gap of [0,1])test(type+" Intact new-business same-day is non-overridable after Toronto last-signer resolution / "+gap,t=>{
  const f=fixture(t,type);const current=f.repo.getCase(f.id);current.policy.company=gap?"Intact":"  intact insurance  ";f.repo.upsertCase({case:current});
  if(type==="AUTO"){supportAuto(f);f.confirm("mvr","2026-11-30","D-1");f.confirm("mvr","2026-11-30","D-2");}
  f.confirm("quote","2026-11-30");
  saveSigners(f,[signerEntry(requiredNames[0],"2026-11-29"),signerEntry(requiredNames[1],gap?"2026-12-01T02:30:00Z":"2026-12-01T05:00:00Z")]);
  f.reopen();const item=f.repo.getCase(f.id),records=f.repo.listDocuments(f.id),review=f.review(),row=review.findings[0];
  assert.equal(row.actual_date,gap?"2026-11-30":effective);assert.equal(row.days,gap);
  assert.equal(row.status,gap?"PASS":"STOP");assert.equal(review.can_continue,Boolean(gap));assert(!row.same_day_acknowledgment_required);
  assert.equal(evaluateIntakeProfile(item,records).keyin_dates.status,review.status);
  assert.equal(deriveStatus(item,[],review),gap?"ready_to_key_in":"needs_confirmation");
  const blockers=keyInCompletionBlockers(item,records);
  if(!gap){
    assert.match(row.message,/INTACT SAME-DAY SIGNATURE \/ STOP/);assert.match(row.message,/cannot be overridden/i);
    assert(blockers.some(message=>message.includes("INTACT SAME-DAY SIGNATURE / STOP")));
    const legacy={...item,same_day_signature_override:{context:sameDaySignatureContext(item),reason:"Urgent historical exception",verified_at:"2026-12-01T12:00:00Z",verified_by:"Synthetic Broker"}};
    assert.equal(reviewKeyInDates(legacy,records).can_continue,false,"a retained old override cannot clear the new Intact rule");
    const override={action:"override_same_day",reason:"Urgent synthetic request",context:sameDaySignatureContext(item)};
    assert.throws(()=>f.repo.saveKeyInDateEvidence(f.id,override),/INTACT SAME-DAY SIGNATURE \/ STOP/);
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM audit_events WHERE case_id=? AND action='KEYIN_SAME_DAY_OVERRIDE'").get(f.id).n,0);
    for(const status of ["ready_to_key_in","keyed"])assert.throws(()=>f.repo.upsertCase({case:{...item,status}}),/INTACT SAME-DAY SIGNATURE \/ STOP/);
    assert.equal(f.repo.upsertCase({case:{...item,label:"Synthetic correctable Intact draft"}}).status,"new");
    const pilot=new SubmissionPilotService(f.db,f.paths,f.repo,{reviewedV04:false}),sent=pilot.exportCase(f.id,{id:"PILOT-BROKER-1",name:"Synthetic Broker"}),received=pilot.importArchive(sent.archive,sent.filename);
    f.reopen();const imported=f.repo.getCase(received.case_id);assert.equal(imported.status,"in_review");
    assert.equal(reviewKeyInDates(imported,f.repo.listDocuments(received.case_id)).findings[0].status,"STOP");
    const old={...f.repo.getCase(f.id),status:"keyed"};f.repo.upsertCase({case:old},"IMPORT_CASE");
    assert.equal(f.repo.upsertCase({case:{...f.repo.getCase(f.id),label:"Synthetic historical correction"}}).status,"keyed");
    f.repo.upsertCase({case:markCaseIncomplete(f.repo.getCase(f.id))});
    assert.throws(()=>f.repo.upsertCase({case:markCaseComplete(f.repo.getCase(f.id))}),/INTACT SAME-DAY SIGNATURE \/ STOP/);
  }else{
    assert(!blockers.some(message=>message.includes("SAME-DAY")));
    for(const status of ["ready_to_key_in","keyed"])assert.equal(f.repo.upsertCase({case:{...f.repo.getCase(f.id),status}}).status,status);
  }
});
test("Intact rule is carrier and transaction specific, not a submission-day or missing-date inference",t=>{
  const f=fixture(t);f.confirm("quote","2026-11-30");f.confirm("signature",effective);
  const item=f.repo.getCase(f.id),records=f.repo.listDocuments(f.id);
  for(const company of ["Pembridge","Jevco","Intact Specialty","", "Other carrier"]){
    const candidate={...item,policy:{...item.policy,company}};
    // Rebind only the synthetic evidence policy identity to isolate carrier selection, not persistence trust.
    candidate.keyin_date_evidence=item.keyin_date_evidence.map(row=>({...row,policy_identity:datePolicyIdentity(candidate)}));
    const review=reviewKeyInDates(candidate,records);assert.equal(review.findings[0].status,"REVIEW",company);assert(review.findings[0].same_day_acknowledgment_required);
    candidate.same_day_signature_override={context:sameDaySignatureContext(candidate),reason:"Ordinary reviewed exception",verified_at:"2026-12-01T12:00:00Z",verified_by:"Synthetic Broker"};
    assert.equal(reviewKeyInDates(candidate,records).can_continue,true,company);
  }
  for(const case_type of ["auto_policy_change","home_policy_change"]){const candidate={...item,case_type,policy:{...item.policy,company:"Intact"}};assert.equal(reviewKeyInDates(candidate,records).status,"NOT_APPLICABLE");}
  const changed={...item,policy:{...item.policy,company:"Intact"}};f.repo.upsertCase({case:changed});
  assert.equal(f.review().findings[0].status,"UNVERIFIED","old other-carrier dates do not become Intact dates");
  f.confirm("signature","2026-11-30");f.confirm("quote","2026-11-30");assert.equal(f.review().status,"PASS","submission today is not a signature date");
});


test("Intact actual Auto HTTP rejects urgent override and Ready/Keyed but preserves draft and earlier valid signing",async t=>{
  const f=fixture(t,"AUTO");const current=f.repo.getCase(f.id);current.policy.company="Intact";f.repo.upsertCase({case:current});
  supportAuto(f);f.confirm("quote","2026-11-30");f.confirm("mvr","2026-11-30","D-1");f.confirm("mvr","2026-11-30","D-2");
  const reservation=createServer();await new Promise(done=>reservation.listen(0,"127.0.0.1",done));const port=reservation.address().port;await new Promise(done=>reservation.close(done));
  const child=spawn(process.execPath,["--experimental-transform-types","--disable-warning=ExperimentalWarning","local-server/server.mjs"],{windowsHide:true,stdio:["ignore","pipe","pipe"],env:{...process.env,BROKERDESK_DATA_DIR:f.paths.base,BROKERDESK_LOCAL_API_PORT:String(port),BROKERDESK_MODE:"auditor"}});
  let log="";child.stdout.on("data",b=>log+=b);child.stderr.on("data",b=>log+=b);const closed=new Promise(done=>child.once("close",done));
  f.f.stop=async()=>{if(child.exitCode===null)child.kill();await closed;};
  const base="http://127.0.0.1:"+port;let ready=false;
  for(let n=0;n<100;n++){if(child.exitCode!==null)throw Error(log);try{if((await fetch(base+"/health")).ok){ready=true;break;}}catch{}await new Promise(done=>setTimeout(done,50));}assert(ready,log);
  const post=(suffix,body,method="POST")=>fetch(base+"/cases/"+f.id+suffix,{method,headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
  const signed=await post("/keyin-date-evidence",signerRequest(f,[signerEntry(requiredNames[0],"2026-11-29"),signerEntry(requiredNames[1],"2026-12-01T05:00:00Z")]));assert.equal(signed.status,200);await signed.arrayBuffer();
  const review=await(await fetch(base+"/cases/"+f.id+"/keyin-date-review")).json();assert.equal(review.status,"STOP");assert.equal(review.can_continue,false);
  const override=await post("/keyin-date-evidence",{action:"override_same_day",reason:"Urgent synthetic",context:sameDaySignatureContext(f.repo.getCase(f.id))});assert.equal(override.status,409);assert.match((await override.json()).error,/INTACT SAME-DAY SIGNATURE \/ STOP/);
  for(const status of ["ready_to_key_in","keyed"]){const r=await post("",{case:{...f.repo.getCase(f.id),status}},"PUT");assert.equal(r.status,409);assert.match((await r.json()).error,/INTACT SAME-DAY SIGNATURE \/ STOP/);}
  const draft=await post("",{case:{...f.repo.getCase(f.id),label:"Synthetic Intact draft correction"}},"PUT");assert.equal(draft.status,200);await draft.arrayBuffer();assert.equal(f.repo.getCase(f.id).status,"new");
  const earlier=await post("/keyin-date-evidence",signerRequest(f,[signerEntry(requiredNames[0],"2026-11-29"),signerEntry(requiredNames[1],"2026-12-01T02:30:00Z")]));assert.equal(earlier.status,200);await earlier.arrayBuffer();
  for(const status of ["ready_to_key_in","keyed"]){const r=await post("",{case:{...f.repo.getCase(f.id),status}},"PUT");assert.equal(r.status,200,await r.clone().text());await r.arrayBuffer();}
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM audit_events WHERE case_id=? AND action='KEYIN_SAME_DAY_OVERRIDE'").get(f.id).n,0);
});


test("Intact date panel presents a hard STOP without an override control; other-carrier override remains",async t=>{
  const {build}=await import("esbuild"),{createRequire}=await import("node:module"),{pathToFileURL}=await import("node:url");
  const require=createRequire(import.meta.url);
  const built=await build({entryPoints:["components/keyin-date-panel.tsx"],bundle:true,write:false,platform:"node",format:"esm",jsx:"automatic",tsconfig:"tsconfig.json",plugins:[{name:"component-local-only",setup(b){
    b.onResolve({filter:/^react(?:\/.*)?$/},args=>({path:pathToFileURL(require.resolve(args.path)).href,external:true}));
    b.onResolve({filter:/^@\/lib\/pilot-client$/},()=>({path:"unused-date-save",namespace:"synthetic-test"}));
    b.onLoad({filter:/.*/,namespace:"synthetic-test"},()=>({contents:'export function pilotSaveKeyInDate(){throw Error("Rendering must not write state")}'}));
  }}]});
  const {KeyInDatePanel}=await import("data:text/javascript;base64,"+Buffer.from(built.outputFiles[0].text).toString("base64"));
  const {createElement}=await import("react"),{renderToStaticMarkup}=await import("react-dom/server");
  const f=fixture(t);const current=f.repo.getCase(f.id);current.policy.company="Intact";f.repo.upsertCase({case:current});f.confirm("signature",effective);f.confirm("quote","2026-11-30");
  const render=item=>renderToStaticMarkup(createElement(KeyInDatePanel,{data:item,records:f.repo.listDocuments(f.id),saveState:"saved",onSaved(){throw Error("Rendering must not save")}}));
  const item=f.repo.getCase(f.id),markup=render(item);
  assert(markup.includes("Key-in date review / STOP"));assert(markup.includes("INTACT SAME-DAY SIGNATURE / STOP"));assert(!markup.includes("Override same-day signature warning"));assert(!markup.includes("MVR AGE / STOP"));
  const other={...item,policy:{...item.policy,company:"Pembridge"}};other.keyin_date_evidence=item.keyin_date_evidence.map(row=>({...row,policy_identity:datePolicyIdentity(other)}));
  assert(render(other).includes("Override same-day signature warning"));assert.equal(f.repo.getCase(f.id).status,"new");
});

for(const type of ["AUTO","HAB","CONDO","TENANT"])test(type+" canonical Intact full company name obeys shared completion and server gates",t=>{
 const f=fixture(t,type),current=f.repo.getCase(f.id);current.policy.company="  Intact Insurance Company  ";f.repo.upsertCase({case:current});
 if(type==="AUTO"){supportAuto(f);f.confirm("mvr","2026-11-30","D-1");f.confirm("mvr","2026-11-30","D-2");}
 f.confirm("signature",effective);f.confirm("quote","2026-11-30");
 const item=f.reopen(),records=f.repo.listDocuments(f.id),review=reviewKeyInDates(item,records);
 assert.equal(review.findings[0].status,"STOP");assert(!review.can_continue);
 assert(keyInCompletionBlockers(item,records).some(s=>s.includes("INTACT SAME-DAY")));
 for(const status of ["ready_to_key_in","keyed"])assert.throws(()=>f.repo.upsertCase({case:{...item,status}}),/INTACT SAME-DAY/);
});

// Grace: MVR age is historical pull-to-Auto-effective age, not a reversed-date rule.
test("MVR on or after effective day passes age while reversed quote and signature remain conflicts",()=>{
  for(const gap of [0,-1,-31])assert.deepEqual(compareKeyInDate("mvr",before(effective,gap),effective),{status:"PASS",days:gap});
  for(const kind of ["signature","quote"])assert.equal(compareKeyInDate(kind,"2026-12-02",effective).status,"CONFLICT");
  for(const value of ["","invalid","2026-02-30"])assert.equal(compareKeyInDate("mvr",value,effective).status,"UNVERIFIED");
});

test("current Auto MVR age passes on-after, holds 30-31, and persists through actual Ready-Keyed transitions",t=>{
  const f=fixture(t,"AUTO");supportAuto(f);f.confirm("signature","2026-11-29");f.confirm("quote","2026-11-30");f.confirm("mvr","2026-12-02","D-1");
  for(const gap of [29,0,-1,-31,30,31]){
    f.repo.upsertCase({case:{...f.repo.getCase(f.id),status:"in_review"}});f.confirm("mvr",before(effective,gap),"D-2");f.reopen();
    const row=f.review().findings.find(r=>r.id==="mvr:D-2"),expected=gap>=30?"STOP":"PASS";assert.equal(row.status,expected);assert.equal(row.days,gap);assert.equal(row.effective_date,effective);assert.equal(row.actual_date,before(effective,gap));
    if(gap<0)assert.doesNotMatch(row.message,/resolve the conflict|DATE CONFLICT/);
    for(const status of ["ready_to_key_in","keyed"]){if(gap>=30)assert.throws(()=>f.repo.upsertCase({case:{...f.repo.getCase(f.id),status}}),/MVR AGE \/ STOP/);else assert.equal(f.repo.upsertCase({case:{...f.repo.getCase(f.id),status}}).status,status);}
    f.reopen();assert.equal(f.review().findings.find(r=>r.id==="mvr:D-2").status,expected);
  }
  f.repo.upsertCase({case:{...f.repo.getCase(f.id),status:"in_review"}});f.confirm("mvr","2026-12-02","D-2");
  const item=f.repo.getCase(f.id);item.field_sources=[{field:"pulledDate",subjectId:"D-2",status:"conflict",values:[],resolved_value:null}];f.repo.upsertCase({case:item});
  assert.equal(f.review().findings.find(r=>r.id==="mvr:D-2").status,"CONFLICT");for(const status of ["ready_to_key_in","keyed"])assert.throws(()=>f.repo.upsertCase({case:{...f.repo.getCase(f.id),status}}),/DATE CONFLICT/);
});
