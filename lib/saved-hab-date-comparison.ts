import type {SavedPdfDevelopmentConfig} from "./saved-pdf-development.ts";

const fields=["effectiveDate","propertyInsuredSince","continuouslyInsuredSince","occupiedSince"];
interface Difference {field:string;previous_page:number;current_page:number;value_changed:boolean;source_page_changed:boolean;}
export interface HabDateComparison {
  status:"UNVERIFIED"|"REVIEW_DIFFERENCE"|"NO_DIFFERENCE_IN_CHECKED_FIELDS";
  differences:Difference[];unchecked_fields:string[];
}
const unavailable=():HabDateComparison=>({status:"UNVERIFIED",differences:[],unchecked_fields:[]});
const object=(value:unknown):value is Record<string,unknown>=>Boolean(value)&&typeof value==="object"&&!Array.isArray(value);
const isField=(value:unknown):value is string=>typeof value==="string"&&fields.includes(value);
const isPage=(value:unknown):value is number=>typeof value==="number"&&Number.isSafeInteger(value)&&value>0;
function isDifference(d:unknown):d is Difference{
  return object(d)&&isField(d.field)&&isPage(d.previous_page)&&isPage(d.current_page)&&
    typeof d.value_changed==="boolean"&&d.source_page_changed===(d.previous_page!==d.current_page)&&
    (d.value_changed||d.source_page_changed);
}

export async function compareSavedHabDates(config:SavedPdfDevelopmentConfig,caseId:string,documentId:string,signal:AbortSignal,transport:typeof fetch=fetch):Promise<HabDateComparison>{
  const call=async(path:string,method:string)=>{
    const response=await transport(config.baseUrl+path,{method,signal,cache:"no-store",credentials:"omit",
      headers:{Authorization:`Bearer ${config.token}`,"X-BrokerDesk-Development-Session":config.sessionId}});
    if(!response.ok)throw new Error("Comparison unavailable");
    const body:unknown=await response.json();
    if(!object(body))throw new Error("Invalid comparison response");
    return body;
  };
  try{
    const session=await call("/development/saved-pdf/session","GET");
    if(session.synthetic!==true||session.session_id!==config.sessionId||session.local_api_origin!==config.localApiOrigin)return unavailable();
    const result=await call(`/development/saved-pdf/cases/${encodeURIComponent(caseId)}/documents/${encodeURIComponent(documentId)}/compare-hab-dates`,"POST");
    if(result.document_id!==documentId||result.business_evidence_eligible!==false||
      result.execution_authorized!==false||result.historical_provenance_verified!==false)return unavailable();
    if(result.status!=="REVIEW_DIFFERENCE"&&result.status!=="NO_DIFFERENCE_IN_CHECKED_FIELDS")return unavailable();
    if(!Array.isArray(result.differences)||!Array.isArray(result.unchecked_fields)||
      !result.differences.every(isDifference)||!result.unchecked_fields.every(isField))return unavailable();
    if((result.status==="REVIEW_DIFFERENCE")!==Boolean(result.differences.length))return unavailable();
    return {status:result.status,differences:result.differences,unchecked_fields:result.unchecked_fields};
  }catch{return unavailable();}
}
