"use client";
import {useEffect,useRef,useState} from "react";
import type {InsuranceCase} from "@/lib/insurance-types";
import type {UploadedDocumentRecord} from "@/lib/extraction-types";
import {newAppsSubject,type NewAppsPreview,type SubjectDraft} from "@/lib/newapps-export";
import {pilotNewAppsPreview,pilotNewAppsFresh,pilotNewAppsDownload,pilotNewAppsOriginal} from "@/lib/pilot-client";
export function NewAppsExportPanel({data,records,saveState}:{data:InsuranceCase;records:UploadedDocumentRecord[];saveState:string}){
 const [preview,setPreview]=useState<NewAppsPreview|null>(null),[drafts,setDrafts]=useState<SubjectDraft[]>([]),[selected,setSelected]=useState<string[]>([]),[urgent,setUrgent]=useState(false),[busy,setBusy]=useState(false),[message,setMessage]=useState("");
 const generation=useRef(0),caseId=useRef(data.case_id);caseId.current=data.case_id;
 useEffect(()=>{generation.current++;setPreview(null);setDrafts([]);setSelected([]);setUrgent(false);setBusy(false);setMessage("");return()=>{generation.current++;};},[data,records]);
 async function open(){const run=++generation.current,id=data.case_id;setBusy(true);setMessage("");try{const p=await pilotNewAppsPreview(id);if(run!==generation.current||caseId.current!==id)return;setPreview(p);setDrafts(p.rows.map(r=>({...r.draft})));setSelected(p.files.filter(f=>f.selected).map(f=>f.id));setUrgent(false);}catch(e){if(run===generation.current)setMessage(e instanceof Error?e.message:"NewApps preview unavailable.");}finally{if(run===generation.current)setBusy(false);}}
 async function act(fn:()=>Promise<void>){const run=generation.current;setBusy(true);setMessage("");try{await fn();}catch(e){if(run===generation.current)setMessage(e instanceof Error?e.message:"Preparation failed.");}finally{if(run===generation.current)setBusy(false);}}
 const change=(index:number,patch:Partial<SubjectDraft>)=>{setDrafts(rows=>rows.map((r,i)=>i===index?{...r,...patch,confirmed:false}:r));setMessage("");};
 return <section aria-label="NewApps email preparation" style={{padding:12,border:"1px solid #9ca3af",marginBottom:12}}>
  <h3>NewApps attachments + email subject</h3>
  <p>Prepare selected original files as an email-ready ZIP. No email is sent. This is separate from the Auditor BDZIP handoff and does not clear signing, Key-in or insurer binding requirements.</p>
  <button type="button" disabled={busy||saveState!=="saved"} onClick={()=>void open()}>Preview NewApps export</button>
  {message&&<p role="status">{message}</p>}
  {preview&&<div>
   <p>Current Case: {data.label||data.case_id}. Original PDFs are not rewritten. Unchecked files are excluded.</p>
   <label><input type="checkbox" aria-label="URGENT" checked={urgent} onChange={e=>{setUrgent(e.target.checked);setDrafts(rows=>rows.map(r=>({...r,confirmed:false})));setMessage("");}}/>URGENT</label>
   <fieldset><legend>Current case attachments</legend>{preview.files.map(file=><div key={file.id}>
    <label><input type="checkbox" aria-label={"Include "+file.name} disabled={busy||!file.eligible} checked={selected.includes(file.id)} onChange={e=>setSelected(ids=>e.target.checked?[...ids,file.id]:ids.filter(id=>id!==file.id))}/>{file.name} ({file.size} bytes)</label> <small>{file.notice}</small> {file.eligible&&<a href={pilotNewAppsOriginal(file.id)} target="_blank" rel="noreferrer">Preview original {file.name}</a>}
   </div>)}</fieldset>
   <button type="button" disabled={busy||saveState!=="saved"||!selected.length} onClick={()=>void act(async()=>{const name=await pilotNewAppsDownload(preview.caseId,preview.snapshot,selected);if(caseId.current===preview.caseId)setMessage(name+" downloaded. Attach it manually; nothing was sent.");})}>Download selected originals (.zip)</button>
   {preview.issues.map((issue,i)=><p role="note" key={i}>{issue}</p>)}
   {preview.rows.map((row,index)=>{const draft=drafts[index];if(!draft)return null;const result=newAppsSubject(draft,urgent,preview.knownQuoteNumbers),candidate=newAppsSubject({...draft,confirmed:true},urgent,preview.knownQuoteNumbers);return <fieldset key={row.id} style={{marginTop:12}}>
    <legend>English subject {preview.rows.length>1?index+1:""} - preview only</legend>
    <p>Check the signed transaction original. These are candidates, not automatic verification. Correct only subject fields here; the Case is not changed.</p>
    <details><summary>Sources and disagreements</summary>{row.sources.map((s,i)=><p key={i}>{s}</p>)}{row.issues.map((s,i)=><p key={"issue"+i}>{s}</p>)}</details>
    <label>Template<select aria-label={"Subject "+(index+1)+" template"} value={draft.kind} onChange={e=>change(index,{kind:e.target.value as SubjectDraft["kind"]})}><option value="">Confirm transaction</option><option value="NB">NB</option><option value="PCH">PCH</option><option value="CANC">CANC</option></select></label>
    {([['insurer','Insurer'],['effectiveDate','Transaction effective date'],['clientCode','Client Code'],['policyNumbers','Formal policy number(s) - never Quote #']] as const).map(([field,label])=><label key={field}>{label}<input aria-label={"Subject "+(index+1)+" "+label} type={field==="effectiveDate"?"date":"text"} value={draft[field]} onChange={e=>change(index,{[field]:e.target.value})}/></label>)}
    <small>For several formal policy numbers, separate them with " / ", commas or semicolons. Known Quote numbers cannot be used as formal policy numbers.</small>
    {draft.kind==="NB"&&<small>No formal policy number yet: leave it blank; Client Code is used without a slash.</small>}
    {draft.kind==="CANC"?<label>Cancellation line(s)<select aria-label={"Subject "+(index+1)+" cancellation lines"} value={draft.line} onChange={e=>change(index,{line:e.target.value})}><option value="">Confirm from cancellation form</option>{['Auto Only','Home Only','Home & Auto'].map(v=><option key={v}>{v}</option>)}</select></label>:<label>Short English change detail<input aria-label={"Subject "+(index+1)+" change detail"} value={draft.detail} onChange={e=>change(index,{detail:e.target.value})}/></label>}
    <p><output aria-label={"Subject "+(index+1)+" preview"}>{candidate.subject||"Complete the missing subject fields."}</output></p>
    <label><input type="checkbox" aria-label={"Confirm subject "+(index+1)} checked={draft.confirmed} onChange={e=>setDrafts(rows=>rows.map((r,i)=>i===index?{...r,confirmed:e.target.checked}:r))}/>I checked the current signed original(s), transaction date, insurer, Client Code, formal policy numbers and any corrections/disagreements. This is subject review only, not signature verification or approval.</label>
    {result.errors.map((s,i)=><small key={i} style={{display:"block"}}>{s}</small>)}
    <button type="button" disabled={busy||saveState!=="saved"||!result.subject} onClick={()=>void act(async()=>{const run=generation.current;await pilotNewAppsFresh(preview.caseId,preview.snapshot);if(run!==generation.current||caseId.current!==preview.caseId)return;await navigator.clipboard.writeText(result.subject);setMessage("English subject copied. Send manually after the required reviews.");})}>Copy English subject {preview.rows.length>1?index+1:""}</button>
   </fieldset>;})}
   <button type="button" disabled={busy} onClick={()=>{generation.current++;setPreview(null);setUrgent(false);setMessage("");}}>Close NewApps preview</button>
  </div>}
 </section>;
}
