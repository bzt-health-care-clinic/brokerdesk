import test from 'node:test';
import assert from 'node:assert/strict';
import {readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {SavedPdfDevelopmentAction,savedPdfDevelopmentConfig} from '../lib/saved-pdf-development.ts';
import {createSyntheticSavedPdfDevelopment} from '../local-server/development-saved-pdf.mjs';
const sessionId='11111111-1111-1111-1111-111111111111',token='22222222-2222-2222-2222-222222222222';
const config={baseUrl:'http://127.0.0.1:48001',localApiOrigin:'http://127.0.0.1:48002',sessionId,token};
const environment={NODE_ENV:'development',NEXT_PUBLIC_BROKERDESK_SAVED_PDF_DEV:'true',NEXT_PUBLIC_BROKERDESK_SAVED_PDF_URL:config.baseUrl,NEXT_PUBLIC_BROKERDESK_LOCAL_API_URL:config.localApiOrigin,NEXT_PUBLIC_BROKERDESK_SAVED_PDF_SESSION:sessionId,NEXT_PUBLIC_BROKERDESK_SAVED_PDF_TOKEN:token,NEXT_PUBLIC_BROKERDESK_SAVED_PDF_FRONTEND:'http://127.0.0.1:48003'};
const session={session_id:sessionId,synthetic:true,local_api_origin:config.localApiOrigin};
const binding={status:'current',document_id:'DOC',publication_id:'PUB',version_id:'VERSION',state_revision:1,generation:1,business_evidence_eligible:false,execution_authorized:false};
const response=value=>Response.json(value);
function deferred(){let resolve;const promise=new Promise(done=>{resolve=done;});return{promise,resolve};}

test('development defaults: no session/store created, no frontend action request without explicit synthetic selection',async()=>{
 const before=readdirSync(tmpdir()).filter(n=>n.startsWith('brokerdesk-synthetic-pdf-'));
 assert.equal(await createSyntheticSavedPdfDevelopment(),null);assert.equal(await createSyntheticSavedPdfDevelopment({enabled:true}),null);
 assert.deepEqual(readdirSync(tmpdir()).filter(n=>n.startsWith('brokerdesk-synthetic-pdf-')),before);
 assert.equal(savedPdfDevelopmentConfig({},environment.NEXT_PUBLIC_BROKERDESK_SAVED_PDF_FRONTEND),null);
 assert.deepEqual(savedPdfDevelopmentConfig(environment,environment.NEXT_PUBLIC_BROKERDESK_SAVED_PDF_FRONTEND),config);
 assert.equal(savedPdfDevelopmentConfig({...environment,NODE_ENV:'production'},environment.NEXT_PUBLIC_BROKERDESK_SAVED_PDF_FRONTEND),null);
 assert.equal(savedPdfDevelopmentConfig({...environment,NEXT_PUBLIC_BROKERDESK_LOCAL_API_URL:undefined},environment.NEXT_PUBLIC_BROKERDESK_SAVED_PDF_FRONTEND),null);
 let requests=0;const states=[],action=new SavedPdfDevelopmentAction(null,state=>states.push(state),async()=>{requests++;});
 action.setContext('CASE','DOC','ordinary saved record',true);await action.run();assert.equal(requests,0);assert.equal(states.at(-1).status,'unavailable');
});

test('application action validates selected session, performs POST and current GET; synchronous duplicate click submits once',async()=>{
 const gate=deferred(),states=[],calls=[];
 const action=new SavedPdfDevelopmentAction(config,state=>states.push(state),async(url,init)=>{
   calls.push([url,init]);if(url.endsWith('/session'))return response(session);
   if(init.method==='POST'){await gate.promise;return response(binding);}return response(binding);
 });
 action.setContext('CASE','DOC','saved source',true);const first=action.run();await Promise.resolve();await action.run();
 assert.equal(states.at(-1).busy,true);gate.resolve();await first;
 assert.equal(calls.filter(([,i])=>i.method==='POST').length,1);assert.equal(calls.length,3);
 assert.equal(states.at(-1).status,'completed');assert.equal(states.at(-1).busy,false);
 assert(states.every(state=>Object.keys(state).sort().join(',')==='busy,status'));
 assert(calls.every(([,i])=>i.credentials==='omit'&&i.cache==='no-store'&&i.headers.Authorization===`Bearer ${token}`));
});

test('application action: newer generation at read-back leaves changed state, never completes from late saved response',async()=>{
 const states=[],action=new SavedPdfDevelopmentAction(config,state=>states.push(state),async(url,init)=>response(url.endsWith('/session')?session:init.method==='POST'?binding:{status:'pending',document_id:'DOC',business_evidence_eligible:false,execution_authorized:false}));
 action.setContext('CASE','DOC','saved',true);await action.run();assert.equal(states.at(-1).status,'changed');assert(!states.some(s=>s.status==='completed'));
});

for(const change of ['replacement','case navigation','away and back'])test('application action ignores delayed result after '+change,async()=>{
 const gate=deferred(),started=deferred(),states=[];
 const action=new SavedPdfDevelopmentAction(config,state=>states.push(state),async(url,init)=>{
   if(url.endsWith('/session'))return response(session);if(init.method==='POST'){started.resolve();await gate.promise;}return response(binding);
 });
 action.setContext('CASE','DOC','old',true);const running=action.run();await started.promise;
 if(change==='replacement')action.setContext('CASE','NEW_DOC','new',true);
 if(change==='case navigation')action.setContext('SECOND_CASE','SECOND_DOC','second',true);
 if(change==='away and back'){action.setContext('CASE','DOC','changed',true);action.setContext('CASE','DOC','old',true);}
 assert.equal(states.at(-1).busy,true);await action.run();gate.resolve();await running;
 assert.equal(states.at(-1).status,'changed');assert.equal(states.at(-1).busy,false);assert(!states.some(s=>s.status==='completed'));
});

test('application action disposal suppresses delayed completion without attempting to terminate server parsing',async()=>{
 const gate=deferred(),started=deferred(),states=[];
 const action=new SavedPdfDevelopmentAction(config,state=>states.push(state),async(url)=>{if(url.endsWith('/session'))return response(session);started.resolve();await gate.promise;return response(binding);});
 action.setContext('CASE','DOC','saved',true);const running=action.run();await started.promise;action.dispose();const count=states.length;gate.resolve();await running;assert.equal(states.length,count);assert(!states.some(s=>s.status==='completed'));
});

test('application action refuses ordinary misconfiguration selecting another local API before sending any parse request',async()=>{
 const calls=[],states=[],action=new SavedPdfDevelopmentAction({...config,localApiOrigin:'http://127.0.0.1:47831'},state=>states.push(state),async(url)=>{calls.push(url);return response(session);});
 action.setContext('CASE','DOC','synthetic saved source',true);await action.run();
 assert.equal(calls.length,1);assert(calls[0].endsWith('/session'));assert.equal(states.at(-1).status,'unavailable');assert(!states.some(s=>s.status==='completed'));
});
