"use client";

import { ImportLockRecovery } from "@/components/import-lock-recovery";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { pilotImport, pilotRecoverImportLock, type ImportLockRecoveryPreview, pilotInbox, pilotTaskAction, pilotInterruptedImports, pilotRetryInterruptedImport, pilotPreviewInterruptedDiscard, pilotDiscardInterruptedImport, type InterruptedDiscardPreview, type InboxCase, type InterruptedImport } from "@/lib/pilot-client";

const recoveryReasons: Record<InterruptedImport["reason"], string> = {
  EMPTY_PENDING: "No tracked Case, documents or archive found.",
  PARTIAL_IMPORT: "Saved import material remains.",
  LOCK_PRESENT: "An operation lock is recorded.",
  INCONSISTENT_STATE: "Import records are inconsistent.",
  STATE_UNCERTAIN: "Current import state could not be confirmed.",
  DATABASE_UNAVAILABLE: "Recovery status is unavailable. Refresh to check again.",
};
const caseTypeLabels: Record<string,string> = {
  new_auto:"Auto",new_home:"Home",new_condo:"Condo",new_tenant:"Tenant",
  auto_policy_change:"Auto Policy Change",home_policy_change:"Home Policy Change",
};
type Channel = "new-business" | "policy-change";
const available = process.env.NEXT_PUBLIC_BROKERDESK_MODE !== "broker";
function ImportRetry({packageId,busy,onRetry,onSelect}:{packageId:string;busy:boolean;onSelect:()=>void;onRetry:(id:string,file:File)=>Promise<void>}) {
  const [file,setFile]=useState<File>();
  const picker=useRef<HTMLInputElement>(null),pickerId=useId(),helpId=useId();
  return <div className="pilot-task-actions" style={{display:"grid",gap:8,width:300,maxWidth:"100%"}}>
    <label htmlFor={pickerId}>Original BDZIP</label>
    <input id={pickerId} ref={picker} aria-label={`Original BDZIP for ${packageId}`} aria-describedby={helpId}
      type="file" accept=".bdzip,.zip" hidden disabled={busy}
      onChange={event=>{const selected=event.currentTarget.files?.[0];setFile(selected);if(selected)onSelect();}}/>
    <button type="button" disabled={busy} aria-describedby={helpId} onClick={()=>picker.current?.click()}>
      Choose original BDZIP
    </button>
    <span role="status" aria-live="polite">{file?`Selected file: ${file.name}`:"No original BDZIP selected."}</span>
    <small id={helpId}>{busy?"An Inbox action is running. Please wait.":!file
      ?"Choose this interrupted import's original BDZIP to enable Retry import."
      :"The selected file will be rechecked against this interrupted import."}</small>
    <button type="button" style={{justifySelf:"start"}} disabled={busy||!file} aria-describedby={helpId}
      onClick={()=>{if(file&&!busy)void onRetry(packageId,file);}}>Retry import</button>
  </div>;
}
function ImportDiscard({packageId,busy,onDiscard}:{packageId:string;busy:boolean;
  onDiscard:(preview:InterruptedDiscardPreview)=>Promise<void>}) {
  const [preview,setPreview]=useState<InterruptedDiscardPreview>();
  const [acknowledged,setAcknowledged]=useState(false);
  const [loading,setLoading]=useState(false);
  const [error,setError]=useState("");
  async function prepare() {
    if(busy||loading)return;
    setLoading(true);setError("");setAcknowledged(false);
    try {setPreview(await pilotPreviewInterruptedDiscard(packageId));}
    catch(error){setError(error instanceof Error?error.message:"Discard details unavailable. Refresh Inbox.");}
    finally {setLoading(false);}
  }
  return <div style={{marginTop:12,width:300,maxWidth:"100%"}}>
    {!preview ? <button type="button" disabled={busy||loading} onClick={()=>void prepare()}>Discard empty interruption</button> :
      <div role="group" aria-label={`Confirm discard ${packageId}`}>
        <p><strong>Confirm discard: Package {preview.package_id}</strong></p>
        <p>Record updated {preview.updated_at.slice(0,16)} UTC.</p>
        <p>Remove only this empty interrupted-import registration. Cases, documents, successful tasks and audit history are kept.
          No files are deleted; untracked files are preserved. The original package can be imported again later.</p>
        <label style={{display:"block"}}><input type="checkbox" checked={acknowledged} disabled={busy}
          onChange={event=>setAcknowledged(event.currentTarget.checked)}/> I understand untracked files will be preserved.</label>
        <div className="pilot-task-actions" style={{marginTop:8}}>
          <button type="button" disabled={busy||!acknowledged} onClick={()=>{if(acknowledged&&!busy){setPreview(undefined);setAcknowledged(false);void onDiscard(preview);}}}>Confirm discard</button>
          <button type="button" disabled={busy} onClick={()=>{setPreview(undefined);setAcknowledged(false);setError("");}}>Cancel</button>
        </div>
      </div>}
    {error&&<p role="status">{error}</p>}
  </div>;
}
export default function PilotInbox() {
  const [newBusiness,setNewBusiness] = useState<InboxCase[]>([]);
  const [changes,setChanges] = useState<InboxCase[]>([]);
  const [interrupted,setInterrupted] = useState<InterruptedImport[]>([]);
  const [recoveryError,setRecoveryError] = useState("");
  const [channel,setChannel] = useState<Channel>("new-business");
  const [message,setMessage] = useState("");
  const [retryError,setRetryError] = useState<{packageId:string;text:string}>();
  const [busy,setBusy] = useState(false);
  const refresh=useCallback(async()=>{
    const [a,b,recovery]=await Promise.allSettled([
      pilotInbox("new-business"),pilotInbox("policy-change"),pilotInterruptedImports()
    ]);
    if(recovery.status==="fulfilled") {setInterrupted(recovery.value);setRecoveryError("");}
    else {setInterrupted([]);setRecoveryError("Interrupted imports could not be refreshed. Use Refresh to check again.");}
    if(a.status!=="fulfilled"||b.status!=="fulfilled")throw Error("Inbox could not be refreshed.");
    setNewBusiness(a.value);setChanges(b.value);
  },[]);
  useEffect(()=>{if(available)void refresh().catch(e=>setMessage(e instanceof Error?e.message:"Inbox unavailable."));},[refresh]);
  async function importFile(file:File|undefined) {
    if(!file)return;
    setBusy(true);setMessage("");setRetryError(undefined);
    try {const result=await pilotImport(file);
      setMessage(result.duplicate?`Already imported; existing Case ${result.case_id}. No duplicate was created.`:
        `Imported ${result.package_id}. Routed into ${result.system}.`);
      setChannel(result.system as Channel);
    }catch(e){setMessage(e instanceof Error?e.message:"Package import failed.");}
    finally{
      await refresh().catch(()=>setMessage(current=>`${current} Inbox refresh failed.`.trim()));
      setBusy(false);
    }
  }
  async function retryImport(packageId:string,file:File) {
    if(busy)return;
    setBusy(true);setMessage("");setRetryError(undefined);
    try {
      const result=await pilotRetryInterruptedImport(packageId,file);
      setMessage(`Recovered ${result.package_id}. Routed into ${result.system}.`);
      setChannel(result.system as Channel);
    } catch(error) {setRetryError({packageId,text:error instanceof Error?error.message:"Import retry failed."});}
    finally {
      await refresh().catch(()=>setMessage(current=>`${current} Inbox refresh failed.`.trim()));
      setBusy(false);
    }
  }
  async function recoverImportLock(preview:ImportLockRecoveryPreview) {
    if(busy)return;
    setBusy(true);setMessage("");setRetryError(undefined);
    try {await pilotRecoverImportLock(preview);setMessage("Exited-holder lock recovered and audited. Pending files and history were preserved. Review the refreshed import before selecting Retry.");}
    catch(error){setMessage(error instanceof Error?error.message:"Lock recovery was not confirmed. Refresh Inbox.");}
    finally{await refresh().catch(()=>setMessage(current=>current+" Inbox refresh failed."));setBusy(false);}
  }
  async function discardImport(preview:InterruptedDiscardPreview) {
    if(busy)return;
    setBusy(true);setMessage("");setRetryError(undefined);
    try {
      const result=await pilotDiscardInterruptedImport(preview);
      setMessage(`Discarded empty interruption ${result.package_id}. Untracked files and audit history were preserved.`);
    } catch(error) {setMessage(error instanceof Error?error.message:"Discard was not confirmed. Refresh Inbox.");}
    finally {
      await refresh().catch(()=>setMessage(current=>`${current} Inbox refresh failed.`.trim()));
      setBusy(false);
    }
  }
  async function takeAction(id:string,action:"claim"|"release"|"complete") {
    setBusy(true);setMessage("");setRetryError(undefined);
    try {await pilotTaskAction(id,action);await refresh();setMessage(`Task ${action} completed.`);}
    catch(e){setMessage(e instanceof Error?e.message:"Task action failed.");}
    finally{setBusy(false);}
  }
  function openCase(id:string){window.localStorage.setItem("brokerdesk.lastCaseId",id);window.location.assign("/");}
  const rows=channel==="new-business"?newBusiness:changes;
  if(!available)return <main className="pilot-inbox"><p>Auditor Inbox is unavailable in Broker mode.</p><a href="/">Back to BrokerDesk</a></main>;
  return <main className="pilot-inbox">
    <header className="pilot-inbox-head">
      <div><p className="eyebrow">BrokerDesk · Local Auditor Pilot</p><h1>Authoritative submission inbox</h1>
        <p>Single Auditor active · second Auditor disabled · loopback only (LAN server rollout later).</p></div>
      <a href="/">Return to Case review</a>
    </header>
    <section className="pilot-import">
      <h2>Import broker attachment</h2>
      <p>Select the original <code>.bdzip</code> downloaded from email. The local Auditor engine checks every SHA-256, Broker ID, and intake blocker.</p>
      <label>Choose BDZIP package
        <input aria-label="Import BDZIP package" type="file" accept=".bdzip,.zip"
          disabled={busy} onChange={e=>{const file=e.currentTarget.files?.[0];void importFile(file);e.currentTarget.value="";}}/>
      </label>
      <small>Allowed trial IDs: PILOT-BROKER-1 / PILOT-BROKER-2. Broker identity is self-reported during this pilot, not digitally signed.</small>
      {retryError&&<p role="status" className="pilot-inbox-result">{retryError.text}</p>}
      {message&&<p role="status" className="pilot-inbox-result">{message}</p>}
    </section>
    <section className="pilot-tasks" aria-label="Interrupted imports" aria-live="polite">
      <h2>Interrupted imports</h2>
      <p>Empty interruption candidates may be retried with the original package or explicitly discarded. Each action checks the current state again.</p>
      {recoveryError ? <p role="status">{recoveryError}</p> : !interrupted.length && <p>No interrupted imports.</p>}
      {interrupted.map((item,index)=><article className="pilot-task" key={item.package_id??`unknown-${index}`}>
        <div><strong>{item.package_id?`Package ${item.package_id}`:"Unidentified interrupted import"}</strong>
          <p>{recoveryReasons[item.reason]??recoveryReasons.STATE_UNCERTAIN}</p>
          {item.updated_at&&<small>Updated {item.updated_at.slice(0,16)} UTC</small>}
        </div>
        <div style={{minWidth:0}}>
          <p><strong>{item.handling==="RETRY_CANDIDATE"?"Retry candidate":"Manual inspection required"}</strong></p>
          {item.reason==="LOCK_PRESENT"&&item.package_id&&<ImportLockRecovery packageId={item.package_id} busy={busy} onRecover={recoverImportLock}/>}
          {item.handling==="RETRY_CANDIDATE"&&item.package_id&&<>
            <ImportRetry packageId={item.package_id} busy={busy} onRetry={retryImport}
              onSelect={()=>setRetryError(current=>current?.packageId===item.package_id?undefined:current)}/>
            <ImportDiscard packageId={item.package_id} busy={busy} onDiscard={discardImport}/>
          </>}
        </div>
      </article>)}
    </section>
    <nav className="pilot-channels" aria-label="Submission channels">
      <button aria-current={channel==="new-business"?"page":undefined} onClick={()=>setChannel("new-business")}>
        Remarket / New Business ({newBusiness.filter(item=>item.status!=="completed").length})
      </button>
      <button aria-current={channel==="policy-change"?"page":undefined} onClick={()=>setChannel("policy-change")}>
        Policy Change ({changes.filter(item=>item.status!=="completed").length})
      </button>
      <button type="button" disabled={busy} onClick={()=>void refresh().catch(e=>setMessage(String(e)))}>Refresh</button>
    </nav>
    <section aria-live="polite" className="pilot-tasks">
      <h2>{channel==="new-business"?"New Business":"Policy Change"} queue</h2>
      {!rows.length&&<p>No packages in this channel.</p>}
      {rows.map(task=><article className="pilot-task" key={task.package_id}>
        <div><strong>{task.label || task.insured_name || task.source_case_id}</strong>
          {task.case_type&&caseTypeLabels[task.case_type]&&<p>Submission type: <strong>{caseTypeLabels[task.case_type]}</strong></p>}
          <p>{task.carrier} · {task.broker_name} ({task.broker_id}) · Revision {task.revision}</p>
          <p>Submitted {task.submitted_at?.slice(0,16)} · Effective {task.effective_date || "not specified"}</p>
          {task.warnings?.length>0&&<div className="pilot-warning-list" aria-label={"Intake warnings for "+task.package_id}>
            <strong>Warnings ({task.warnings.length}) · package accepted for review</strong>
            {task.warnings.map((warning,index)=><p key={warning.code+"-"+index}><span>⚠</span> {warning.message}</p>)}
          </div>}
          <small>Case {task.case_id} · Package {task.package_id}</small>
        </div>
        <div><p><strong>{task.status}</strong>{task.assignee?` · ${task.assignee}`:""}</p>
          <div className="pilot-task-actions">
            {task.status==="pending"&&<button disabled={busy} onClick={()=>void takeAction(task.package_id,"claim")}>Take Case</button>}
            {task.status==="in_progress"&&<>
              <button onClick={()=>openCase(task.case_id)}>Open Case</button>
              <button disabled={busy} onClick={()=>void takeAction(task.package_id,"release")}>Release</button>
              <button disabled={busy} onClick={()=>{if(window.confirm("Mark completed only after you manually submitted to the insurer or finalized the intended action."))void takeAction(task.package_id,"complete");}}>Mark completed</button>
            </>}
            {task.status==="completed"&&<button onClick={()=>openCase(task.case_id)}>Review completed Case</button>}
          </div>
        </div>
      </article>)}
    </section>
    <footer>All source documents and package records are stored on this Auditor computer. Nothing is submitted automatically to an insurer.</footer>
  </main>;
}
