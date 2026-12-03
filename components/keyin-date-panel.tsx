"use client";
import {useState} from "react";
import type {InsuranceCase} from "@/lib/insurance-types";
import type {UploadedDocumentRecord} from "@/lib/extraction-types";
import {reviewKeyInDates,sameDaySignatureContext,keyInDateTypes,signerNameKey,type KeyInDateKind} from "@/lib/keyin-date-review";
import {pilotSaveKeyInDate} from "@/lib/pilot-client";

export function KeyInDatePanel({data,records,onSaved,saveState}:{data:InsuranceCase;records:UploadedDocumentRecord[];onSaved:(item:InsuranceCase)=>void;saveState:string}) {
  const review=reviewKeyInDates(data,records),[values,setValues]=useState<Record<string,{date:string;source:string;page:string;confirmed:boolean;auditConfirmed:boolean}>>({}),[error,setError]=useState(""),[busy,setBusy]=useState(false);
  if(!review.applicable)return null;
  async function save(request:Record<string,unknown>){setBusy(true);setError("");try{onSaved(await pilotSaveKeyInDate(data.case_id,request));}catch(e){setError(e instanceof Error?e.message:"Date confirmation failed.");}finally{setBusy(false);}}
  return <section aria-label="New business Key-in date review" style={{margin:"12px 16px",padding:16,maxHeight:"50vh",overflowY:"auto",flexShrink:0,border:"2px solid "+(review.status==="STOP"?"#b91c1c":"#b45309"),background:review.status==="STOP"?"#fef2f2":"#fffbeb",color:"#1f2937"}}>
    <h2 style={{fontWeight:800}}>{review.status==="STOP"?"Key-in date review / STOP":"Key-in date review: "+review.status}</h2>
    <p>Business calendar: {review.time_zone}. {review.can_continue?"Date review permits continuing; age warnings still require review.":"Dates are not cleared for Key-in. You may save, correct and inspect this Case."} BrokerDesk does not bind insurance.</p>
    {error&&<p role="alert">{error}</p>}
    {review.findings.map(row=>{
      const kind=row.kind as KeyInDateKind,driverKey=kind==="mvr"?row.id.slice(4):undefined;
      const choices=records.filter(record=>record.sourceHash&&!record.staleExtraction&&(!record.currentSourceHash||record.currentSourceHash===record.sourceHash)).flatMap(record=>(record.logicalDocuments??[])
        .filter(section=>section.presenceStatus==="FOUND"&&keyInDateTypes(data,kind).includes(section.documentType)&&
          (kind!=="signature"||(record.id===data.signed_document_id&&section.id===data.signed_logical_document_id)||section.documentType==="OTHER")&&
          (kind!=="mvr"||!section.subjectId||section.subjectId===driverKey))
        .map(section=>({key:record.id+"::"+section.id,record,section})));
      const current=values[row.id]??{date:"",source:"",page:"1",confirmed:false,auditConfirmed:false};
      const chosen=choices.find(choice=>choice.key===current.source);
      const change=(patch:Partial<typeof current>)=>setValues(old=>({...old,[row.id]:{...current,...patch}}));
      return <div key={data.case_id+row.id} style={{padding:"10px 0",borderTop:"1px solid #d1d5db"}}>
        <p role={row.status==="STOP"?"alert":undefined} style={{fontWeight:row.status==="STOP"?800:400}}>{row.message}</p>
        {row.same_day_acknowledgment_required&&<button type="button" disabled={busy||saveState!=="saved"} onClick={()=>{
          const reason=window.prompt("The signature and effective dates are the same. Enter the reason for overriding this warning. This does not override other checks.");
          if(reason?.trim())void save({action:"override_same_day",reason,context:sameDaySignatureContext(data)});
        }}>Override same-day signature warning</button>}
        <details><summary>Verify {row.label} from the original</summary>
          <p>Enter the actual quote issue / completed signature / MVR pull date. Never use printing, upload, review time, a draft or a planned signature. Calendar dates use YYYY-MM-DD; signed timestamps must include Z or a UTC offset.</p>
          <label>Actual {row.label}<input aria-label={row.id+" actual date"} value={current.date} onChange={event=>change({date:event.target.value})} placeholder="YYYY-MM-DD"/></label>
          <label>Source<select aria-label={row.id+" date source"} value={current.source} onChange={event=>{const choice=choices.find(c=>c.key===event.target.value);change({source:event.target.value,page:String(choice?.section.startPage??1),confirmed:false,auditConfirmed:false});}}><option value="">Select this policy's original</option>{choices.map(choice=><option key={choice.key} value={choice.key}>{choice.record.fileName} - {choice.section.title}</option>)}</select></label>
          <label>Page<input aria-label={row.id+" evidence page"} type="number" min={1} value={current.page} onChange={event=>change({page:event.target.value})}/></label>
          <label><input type="checkbox" aria-label={row.id+" actual date confirmed"} checked={current.confirmed} onChange={event=>change({confirmed:event.target.checked})}/>I checked the actual date in this policy's original{kind==="signature"?" and that signing was completed":kind==="mvr"?" for this driver (identity checked)":"; it is the issue date, not the printing date"}.</label>
          {kind==="signature"&&chosen?.section.documentType==="OTHER"&&<label><input type="checkbox" aria-label={row.id+" audit matches signed application"} checked={current.auditConfirmed} onChange={event=>change({auditConfirmed:event.target.checked})}/>This audit trail matches the current verified signed application and records completed signing for this policy.</label>}
          {kind==="signature"&&!data.signed&&<p>Verify the signed application before recording its completion date.</p>}
          <button type="button" disabled={busy||saveState!=="saved"||!chosen||!current.date||!current.confirmed||(kind==="mvr"&&!driverKey)||(kind==="signature"&&(!data.signed||(chosen?.section.documentType==="OTHER"&&!current.auditConfirmed)))} onClick={()=>void save({action:"verify",kind,date:current.date,documentId:chosen?.record.id,logicalDocumentId:chosen?.section.id,evidence_page:Number(current.page),same_policy:current.confirmed,completed_signature:kind==="signature"&&current.confirmed,signature_audit_confirmed:current.auditConfirmed,driver_key:driverKey,driver_confirmed:kind==="mvr"&&current.confirmed})}>Record date evidence</button>
          {kind==="signature"&&<RequiredSignerDateEntry key={data.case_id+":"+(data.signed_document_id??"")} data={data} records={records} busy={busy} saveState={saveState} onSave={save}/>}
          {(data.keyin_date_evidence??[]).filter(entry=>entry.kind===kind&&(kind!=="mvr"||entry.driver_key===driverKey)).map(entry=><p key={entry.id}>{entry.required_signers?"Required signer roster: "+entry.required_signers.names.join(", "):entry.date} - {records.find(record=>record.id===entry.document_id)?.fileName??"Source unavailable"} p.{entry.evidence_page} <button type="button" disabled={busy||saveState!=="saved"} onClick={()=>void save({action:"revoke",id:entry.id})}>Revoke date confirmation</button></p>)}
        </details>
      </div>;
    })}
  </section>;
}

type SignerInput={completed:boolean;date:string;source:string;page:string;confirmed:boolean};
function RequiredSignerDateEntry({data,records,busy,saveState,onSave}:{data:InsuranceCase;records:UploadedDocumentRecord[];busy:boolean;saveState:string;onSave:(request:Record<string,unknown>)=>Promise<void>}) {
  const previous=(data.keyin_date_evidence??[]).find(row=>row.required_signers&&(!data.signed||row.document_id===data.signed_document_id));
  const [namesText,setNamesText]=useState(previous?.required_signers?.names.join("\n")??""),[application,setApplication]=useState(previous?previous.document_id+"::"+previous.logical_document_id:""),
    [rosterPage,setRosterPage]=useState(String(previous?.evidence_page??1)),[rosterConfirmed,setRosterConfirmed]=useState(false),
    [values,setValues]=useState<Record<string,SignerInput>>(()=>Object.fromEntries((previous?.required_signers?.entries??[]).map(entry=>[signerNameKey(entry.name),{completed:entry.completed,date:entry.date,source:entry.document_id?entry.document_id+"::"+entry.logical_document_id:"",page:String(entry.evidence_page??1),confirmed:false}])));
  const names=namesText.split(/\r?\n/).map(name=>name.trim()).filter(Boolean);
  const appType=data.case_type==="new_auto"?"AUTO_APPLICATION":"HAB_APPLICATION";
  const sources=records.filter(record=>record.sourceHash&&!record.staleExtraction&&(!record.currentSourceHash||record.currentSourceHash===record.sourceHash)).flatMap(record=>(record.logicalDocuments??[])
    .filter(section=>section.presenceStatus==="FOUND"&&(section.documentType===appType||section.documentType==="OTHER"))
    .map(section=>({key:record.id+"::"+section.id,record,section})));
  const apps=sources.filter(choice=>choice.section.documentType===appType&&(!data.signed||(choice.record.id===data.signed_document_id&&choice.section.id===data.signed_logical_document_id)));
  const app=apps.find(choice=>choice.key===application);
  const proofs=sources.filter(choice=>choice.key===application||choice.section.documentType==="OTHER");
  const value=(name:string):SignerInput=>values[signerNameKey(name)]??{completed:false,date:"",source:"",page:"1",confirmed:false};
  const change=(name:string,patch:Partial<SignerInput>)=>setValues(old=>({...old,[signerNameKey(name)]:{...value(name),...patch}}));
  const valid=Boolean(app)&&rosterConfirmed&&names.length>0&&names.length<=16&&new Set(names.map(signerNameKey)).size===names.length&&
    names.every(name=>{const entry=value(name);return !entry.completed||!entry.date||(entry.confirmed&&proofs.some(proof=>proof.key===entry.source));});
  return <details aria-label="Required signer completion dates"><summary>Record dates for all required signers</summary>
    <p>Check the complete required-signer list in this application. Do not guess from Case names or optional signatures. Completion uses the last required signer's actual Toronto calendar day only after every required signer has finished with reliable date evidence. A whole-application completion certificate can still be recorded above.</p>
    <label>Application / required-signer list source<select aria-label="Required signer application" value={application} onChange={event=>{setApplication(event.target.value);setRosterConfirmed(false);const choice=apps.find(candidate=>candidate.key===event.target.value);setRosterPage(String(choice?.section.startPage??1));}}><option value="">Select application</option>{apps.map(choice=><option key={choice.key} value={choice.key}>{choice.record.fileName} - {choice.section.title}</option>)}</select></label>
    <label>Required-signer list page<input aria-label="Required signer roster page" type="number" min={1} value={rosterPage} onChange={event=>{setRosterPage(event.target.value);setRosterConfirmed(false);}}/></label>
    <label>All required signers, one name per line<textarea aria-label="All required signer names" value={namesText} onChange={event=>{setNamesText(event.target.value);setRosterConfirmed(false);}}/></label>
    <label><input type="checkbox" aria-label="Required signer roster confirmed" checked={rosterConfirmed} onChange={event=>setRosterConfirmed(event.target.checked)}/>I checked that this is the complete required-signer list for this application; optional signatures are excluded.</label>
    {names.map((name,index)=>{const entry=value(name),label="Required signer "+(index+1);return <fieldset key={index} style={{padding:8,border:"1px solid #d1d5db",margin:"8px 0"}}><legend>{name}</legend>
      <label><input aria-label={label+" actually signed"} type="checkbox" checked={entry.completed} onChange={event=>change(name,{completed:event.target.checked,confirmed:false})}/>Actual signing completed</label>
      <label>Actual signature date<input aria-label={label+" actual date"} value={entry.date} onChange={event=>change(name,{date:event.target.value,confirmed:false})} placeholder="YYYY-MM-DD or offset-qualified timestamp"/></label>
      <label>Original / signing audit<select aria-label={label+" date source"} value={entry.source} onChange={event=>{const proof=proofs.find(candidate=>candidate.key===event.target.value);change(name,{source:event.target.value,page:String(proof?.section.startPage??1),confirmed:false});}}><option value="">Select original</option>{proofs.map(proof=><option key={proof.key} value={proof.key}>{proof.record.fileName} - {proof.section.title}</option>)}</select></label>
      <label>Page<input aria-label={label+" evidence page"} type="number" min={1} value={entry.page} onChange={event=>change(name,{page:event.target.value,confirmed:false})}/></label>
      <label><input aria-label={label+" source confirmed"} type="checkbox" checked={entry.confirmed} onChange={event=>change(name,{confirmed:event.target.checked})}/>I checked this person's actual completion date in the original and that it belongs to the selected application.</label>
      {(!entry.completed||!entry.date)&&<p>Not cleared: incomplete signing or unknown actual date remains unverified. Saving this list does not verify the application as signed.</p>}
    </fieldset>;})}
    {!data.signed&&<p>This list may be saved as unverified. Verify the current signed application separately before the completion date can be cleared.</p>}
    <button type="button" disabled={busy||saveState!=="saved"||!valid} onClick={()=>void onSave({action:"verify",kind:"signature",same_policy:true,documentId:app?.record.id,logicalDocumentId:app?.section.id,evidence_page:Number(rosterPage),required_signers:{roster_confirmed:rosterConfirmed,names,entries:names.map(name=>{const entry=value(name),proof=proofs.find(candidate=>candidate.key===entry.source);return {name,completed:entry.completed,date:entry.date,documentId:proof?.record.id,logicalDocumentId:proof?.section.id,evidence_page:Number(entry.page),same_application:entry.confirmed};})}})}>Record required signer dates</button>
  </details>;
}
