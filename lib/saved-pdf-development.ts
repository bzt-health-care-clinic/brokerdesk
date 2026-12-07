// Observation-only development action. No document/Case writes or legacy parsed-source adoption.
export interface SavedPdfDevelopmentConfig { baseUrl:string; sessionId:string; token:string; localApiOrigin:string; }
export type SavedPdfActionStatus = 'unavailable'|'running'|'completed'|'changed';
export interface SavedPdfActionState { status:SavedPdfActionStatus; busy:boolean; }
type Environment=Record<string,string|undefined>;
function loopback(value:string|undefined){if(!value)return false;try{const u=new URL(value);return u.origin===value&&u.protocol==='http:'&&u.hostname==='127.0.0.1';}catch{return false;}}
export function savedPdfDevelopmentConfig(env:Environment,frontendOrigin:string):SavedPdfDevelopmentConfig|null{
  if(env.NODE_ENV!=='development'||env.NEXT_PUBLIC_BROKERDESK_SAVED_PDF_DEV!=='true'
    ||!loopback(frontendOrigin)||env.NEXT_PUBLIC_BROKERDESK_SAVED_PDF_FRONTEND!==frontendOrigin
    ||!loopback(env.NEXT_PUBLIC_BROKERDESK_SAVED_PDF_URL)||!loopback(env.NEXT_PUBLIC_BROKERDESK_LOCAL_API_URL)
    ||!/^[-0-9a-f]{36}$/.test(env.NEXT_PUBLIC_BROKERDESK_SAVED_PDF_SESSION??'')||!/^[-0-9a-f]{36}$/.test(env.NEXT_PUBLIC_BROKERDESK_SAVED_PDF_TOKEN??''))return null;
  return {baseUrl:env.NEXT_PUBLIC_BROKERDESK_SAVED_PDF_URL!,localApiOrigin:env.NEXT_PUBLIC_BROKERDESK_LOCAL_API_URL!,sessionId:env.NEXT_PUBLIC_BROKERDESK_SAVED_PDF_SESSION!,token:env.NEXT_PUBLIC_BROKERDESK_SAVED_PDF_TOKEN!};
}
export function configuredSavedPdfDevelopment(frontendOrigin:string){return savedPdfDevelopmentConfig({
  NODE_ENV:process.env.NODE_ENV,NEXT_PUBLIC_BROKERDESK_SAVED_PDF_DEV:process.env.NEXT_PUBLIC_BROKERDESK_SAVED_PDF_DEV,
  NEXT_PUBLIC_BROKERDESK_SAVED_PDF_URL:process.env.NEXT_PUBLIC_BROKERDESK_SAVED_PDF_URL,
  NEXT_PUBLIC_BROKERDESK_SAVED_PDF_FRONTEND:process.env.NEXT_PUBLIC_BROKERDESK_SAVED_PDF_FRONTEND,
  NEXT_PUBLIC_BROKERDESK_SAVED_PDF_SESSION:process.env.NEXT_PUBLIC_BROKERDESK_SAVED_PDF_SESSION,
  NEXT_PUBLIC_BROKERDESK_SAVED_PDF_TOKEN:process.env.NEXT_PUBLIC_BROKERDESK_SAVED_PDF_TOKEN,
  NEXT_PUBLIC_BROKERDESK_LOCAL_API_URL:process.env.NEXT_PUBLIC_BROKERDESK_LOCAL_API_URL},frontendOrigin);}
const invalid=()=>new Error('UNAVAILABLE');
function current(value:Record<string,unknown>,documentId:string){return value.status==='current'&&value.document_id===documentId
  &&typeof value.publication_id==='string'&&typeof value.version_id==='string'&&Number.isSafeInteger(value.generation)
  &&Number.isSafeInteger(value.state_revision)&&value.business_evidence_eligible===false&&value.execution_authorized===false;}
export class SavedPdfDevelopmentAction {
  private epoch=0;private alive=true;private context='';private caseId='';private documentId='';private pdf=false;
  private state:SavedPdfActionState={status:'unavailable',busy:false};
  constructor(private config:SavedPdfDevelopmentConfig|null,private notify:(state:SavedPdfActionState,context:string)=>void,private transport:typeof fetch=(...args)=>fetch(...args)){}
  private emit(status:SavedPdfActionStatus,busy=this.state.busy){this.state={status,busy};if(this.alive)this.notify(this.state,this.context);}
  setContext(caseId:string,documentId:string,fingerprint:string,pdf:boolean){const key=JSON.stringify([caseId,documentId,fingerprint,pdf]);if(key===this.context)return;
    const hadContext=Boolean(this.context);this.context=key;this.caseId=caseId;this.documentId=documentId;this.pdf=pdf;this.epoch++;
    this.emit(hadContext&&this.config?'changed':'unavailable');}
  dispose(){this.alive=false;this.epoch++;}
  async run(){
    if(!this.alive||!this.config||!this.pdf||this.state.busy)return;
    const epoch=++this.epoch,caseId=this.caseId,documentId=this.documentId,config=this.config;
    const valid=()=>this.alive&&this.epoch===epoch;
    const call=async(path:string,method='GET')=>{const response=await this.transport(config.baseUrl+path,{method,cache:'no-store',credentials:'omit',headers:{Authorization:`Bearer ${config.token}`,'X-BrokerDesk-Development-Session':config.sessionId}});
      const body=await response.json() as Record<string,unknown>;
      if(!response.ok)throw Object.assign(invalid(),{changed:response.status===409||response.status===404});return body;};
    this.emit('running',true);
    try{
      const session=await call('/development/saved-pdf/session');if(!valid())return;
      if(session.session_id!==config.sessionId||session.synthetic!==true||session.local_api_origin!==config.localApiOrigin)throw invalid();
      const path=`/development/saved-pdf/cases/${encodeURIComponent(caseId)}/documents/${encodeURIComponent(documentId)}`;
      const saved=await call(path,'POST');if(!valid())return;
      const read=await call(path);if(!valid())return;
      if(!current(saved,documentId)||!current(read,documentId)||['publication_id','version_id','state_revision','generation'].some(key=>saved[key]!==read[key])){this.emit('changed');return;}
      this.emit('completed');
    }catch(error){if(valid())this.emit((error as {changed?:boolean}).changed?'changed':'unavailable');}
    finally{if(this.alive){this.state={...this.state,busy:false};this.notify(this.state,this.context);}}
  }
}
export const savedPdfActionMessage:Record<SavedPdfActionStatus,string>={
  unavailable:'Unavailable — synthetic development setup only.',running:'Running — extracting saved PDF; no evidence activation.',
  completed:'Completed as unverified — saved snapshot only, not live approval or current business evidence.',
  changed:'Stale / changed — refresh the document and explicitly run again.'};
