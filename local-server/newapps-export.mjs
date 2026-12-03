import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import {createBdzip,BDZIP_MAX_BYTES,BDZIP_MAX_FILE_BYTES} from "./bdzip.mjs";
import {buildNewAppsRows,newAppsFiles} from "../lib/newapps-export.ts";
const fail=(message,status=409)=>Object.assign(new Error(message),{status});
const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
export function previewNewApps(repo,caseId){
 const item=repo.getCase(caseId);if(!item)throw fail("Case not found.",404);
 const records=repo.listDocuments(caseId),bindings=[];
 if(item.signed&&repo.signedEvidenceStillValid(item))bindings.push({documentId:item.signed_document_id,logicalId:item.signed_logical_document_id});
 if(item.transaction_authorization&&repo.transactionAuthorizationStillValid(item)){
  const a=item.transaction_authorization;for(const ref of [a,...(a.signers??[])])bindings.push({documentId:ref.document_id,logicalId:ref.logical_document_id});
 }
 const files=newAppsFiles(records),content=buildNewAppsRows(item,records,bindings);
 return{caseId,snapshot:sha(JSON.stringify([item,records])),files,...content};
}
export function exportNewApps(repo,caseId,request){
 const preview=previewNewApps(repo,caseId);
 if(request?.snapshot!==preview.snapshot)throw fail("Case or attachments changed. Reopen the NewApps preview and confirm again.");
 const selected=request?.documentIds;
 if(!Array.isArray(selected)||!selected.length||selected.length>80||new Set(selected).size!==selected.length)throw fail("Select 1-80 current originals.",400);
 let total=0;const seen=new Set(),entries=[];
 for(const id of selected){
  const record=preview.files.find(f=>f.id===id&&f.eligible);if(!record)throw fail("A selected original is unavailable or is not in this current Case. Reopen the preview.");
  const row=repo.getDocument(id),file=repo.documentPath(id);if(!row||row.case_id!==caseId||!file)throw fail("Selected current original is unavailable.");
  if(row.size>BDZIP_MAX_FILE_BYTES||total+row.size>BDZIP_MAX_BYTES)throw fail("Selected originals exceed the local ZIP size limit.",413);
  const bytes=readFileSync(file.path);if(sha(bytes)!==record.sha256)throw fail("Selected original changed; reopen the preview.");
  total+=bytes.length;
  let name=record.name.normalize("NFKC").replace(/[^A-Za-z0-9_.()-]/g,"_").replace(/^\.+/,"").slice(0,145)||"original";
  const base=name;let i=2;while(seen.has(name.toLowerCase()))name=String(i++)+"-"+base;seen.add(name.toLowerCase());
  entries.push({path:"documents/"+name,bytes});
 }
 // The existing bounded ZIP writer is reused, but no BDZIP manifest, Case JSON or review metadata is included.
 return{filename:"NewApps-"+caseId+".zip",archive:createBdzip(entries)};
}
