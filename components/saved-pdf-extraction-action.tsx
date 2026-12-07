"use client";
import {useEffect,useRef,useState} from 'react';
import {Button} from '@/components/ui/button';
import type {UploadedDocumentRecord} from '@/lib/extraction-types';
import {configuredSavedPdfDevelopment,SavedPdfDevelopmentAction,savedPdfActionMessage,type SavedPdfActionState} from '@/lib/saved-pdf-development';

export function SavedPdfExtractionAction({caseId,record,disabled=false}:{caseId:string;record:UploadedDocumentRecord;disabled?:boolean}){
  const optedIn=process.env.NODE_ENV==='development'&&process.env.NEXT_PUBLIC_BROKERDESK_SAVED_PDF_DEV==='true';
  const fingerprint=optedIn?JSON.stringify(record):record.id,key=JSON.stringify([caseId,record.id,fingerprint,record.mimeType==='application/pdf']);
  const action=useRef<SavedPdfDevelopmentAction|null>(null);

  const [view,setView]=useState<{key:string;state:SavedPdfActionState;enabled:boolean}>({key,state:{status:'unavailable',busy:false},enabled:false});
  useEffect(()=>{
    const config=configuredSavedPdfDevelopment(window.location.origin);
    const controller=new SavedPdfDevelopmentAction(config,(state,key)=>setView({key,state,enabled:Boolean(config)}));
    action.current=controller;
    return ()=>{controller.dispose();action.current=null;};
  },[]);
  useEffect(()=>{action.current?.setContext(caseId,record.id,fingerprint,record.mimeType==='application/pdf');},[caseId,record.id,record.mimeType,fingerprint]);
  const same=view.key===key,status=!view.enabled?'unavailable':same?view.state.status:'changed';
  return <div className="saved-pdf-development-action">
    <Button type="button" variant="outline" size="sm" disabled={disabled||!same||!view.enabled||view.state.busy||record.mimeType!=='application/pdf'} onClick={()=>void action.current?.run()}>Re-extract from saved PDF</Button>
    <p role="status" aria-live="polite">{savedPdfActionMessage[status]}</p>
  </div>;
}
