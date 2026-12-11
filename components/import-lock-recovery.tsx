"use client";
import {useState} from 'react';
import {pilotInspectImportLock,type ImportLockRecoveryPreview} from '@/lib/pilot-client';
export function ImportLockRecovery({packageId,busy,onRecover}:{packageId:string;busy:boolean;onRecover:(preview:ImportLockRecoveryPreview)=>Promise<void>}){
 const [preview,setPreview]=useState<ImportLockRecoveryPreview>();
 const [loading,setLoading]=useState(false),[acknowledged,setAcknowledged]=useState(false),[error,setError]=useState('');
 async function inspect(){if(busy||loading)return;setLoading(true);setAcknowledged(false);setPreview(undefined);setError('');try{setPreview(await pilotInspectImportLock(packageId));}catch(e){setError(e instanceof Error?e.message:'Owner inspection unavailable. No lock removed.');}finally{setLoading(false);}}
 return <div aria-label={`Interrupted lock ${packageId}`} style={{maxWidth:420,marginTop:12}}>
  <button type="button" disabled={busy||loading} onClick={()=>void inspect()}>{loading?'Checking local holder…':'Inspect interrupted lock'}</button>
  {preview?.owner_state==='LIVE'&&<p role="status">The exact local holding process is still active. No lock can be recovered.</p>}
  {preview?.owner_state==='UNKNOWN'&&<p role="status">The holder or local storage identity cannot be verified. Legacy, remote or uncertain locks stay protected. No lock was removed.</p>}
  {preview?.owner_state==='TERMINATED'&&preview.confirmation_version&&<div role="group" aria-label={`Confirm lock recovery ${packageId}`}>
   <p>The recorded local process instance has exited. Recover only this unchanged lock for package {packageId}. Pending files, Case status and history stay unchanged. Retry remains a separate action.</p>
   <label><input type="checkbox" checked={acknowledged} disabled={busy} onChange={e=>setAcknowledged(e.currentTarget.checked)}/> I confirm recovery of this exited-holder lock only.</label>
   <div><button type="button" disabled={busy||!acknowledged} onClick={()=>{if(busy||!acknowledged)return;const current=preview;setPreview(undefined);setAcknowledged(false);void onRecover(current);}}>Recover exited-holder lock</button>
   <button type="button" disabled={busy} onClick={()=>{setPreview(undefined);setAcknowledged(false);setError('');}}>Cancel lock recovery</button></div>
  </div>}
  {error&&<p role="status">{error}</p>}
 </div>;
}
