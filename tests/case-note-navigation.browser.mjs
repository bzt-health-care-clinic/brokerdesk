// Real Windows headless Edge and ordinary launcher, disposable synthetic storage.
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {newAppsFixture,seedNewApps} from './helpers/newapps.mjs';
import {createBlankCaseForType} from '../lib/new-case.ts';
const f=newAppsFixture(),profile=mkdtempSync(join(tmpdir(),'brokerdesk-note-edge-'));
let launcher,edge,socket,serial=0;const waiting=new Map();let failNote=false;
async function port(){const s=createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const p=s.address().port;await new Promise(r=>s.close(r));return p;}
async function waitFor(fn){for(let n=0;n<180;n++){try{if(await fn())return;}catch{}await delay(150);}throw Error('Timed out waiting for synthetic app');}
function command(method,params={}){const id=++serial;return new Promise((resolve,reject)=>{waiting.set(id,{resolve,reject});socket.send(JSON.stringify({id,method,params}));});}
async function evaluate(expression){const result=await command('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(result.exceptionDetails)throw Error(JSON.stringify(result.exceptionDetails));return result.result.value;}
async function click(text){
 const value=JSON.stringify(text);
 await evaluate('(()=>{const b=Array.from(document.querySelectorAll("button")).find(b=>b.textContent.includes('+value+')||b.getAttribute("aria-label")==='+value+');if(!b)throw Error("Missing synthetic test control");b.click();})()');
}
async function fill(selector,text){
 await evaluate('document.querySelector('+JSON.stringify(selector)+').focus();document.querySelector('+JSON.stringify(selector)+').select()');
 await command('Input.insertText',{text});
}
const note='.notes-card textarea';const noteValue=()=>evaluate('document.querySelector(".notes-card textarea")?.value');
let checks=0;const pass=text=>{checks++;console.log('PASS '+text);};
try{
 const seeded=await seedNewApps(f,'NB');const a=f.repo.upsertCase({case:{...seeded.item,label:'Synthetic Notes A',status:'keyed'}},'IMPORT_CASE',{trustedSignature:true});
 const b=createBlankCaseForType('AUTO');b.label='Synthetic Notes B';f.repo.upsertCase({case:b},'CREATE_CASE');
 f.repo.saveNote(a.case_id,'portal','A original');f.repo.saveNote(b.case_id,'portal','B original');
 const partial=createBlankCaseForType('AUTO');partial.label='Synthetic incomplete import';f.repo.upsertCase({case:partial});
 const stamp=new Date().toISOString();f.db.prepare("INSERT INTO import_recovery VALUES(?,?,?,'pending',?,?)").run('SYN_PENDING','a'.repeat(64),partial.case_id,stamp,stamp);
 const fp=await port(),bp=await port(),dp=await port(),origin='http://127.0.0.1:'+fp,api='http://127.0.0.1:'+bp;
 launcher=spawn(process.execPath,['scripts/run-local.mjs'],{windowsHide:true,stdio:['pipe','pipe','pipe'],env:{...process.env,BROKERDESK_DATA_DIR:f.paths.base,BROKERDESK_LOCAL_FRONTEND_PORT:String(fp),BROKERDESK_LOCAL_API_PORT:String(bp),NEXT_PUBLIC_BROKERDESK_LOCAL_API_URL:api,BROKERDESK_LOCAL_FRONTEND_ORIGIN:origin,NEXT_TELEMETRY_DISABLED:'1'}});
 launcher.stdout.resume();launcher.stderr.resume();
 await waitFor(async()=> (await fetch(api+'/health')).ok&&(await fetch(origin)).ok);
 const bootstrap=await(await fetch(api+'/bootstrap?caseId='+partial.case_id)).json();
 assert(!bootstrap.cases.some(c=>c.id===partial.case_id));assert.notEqual(bootstrap.selected?.case_id,partial.case_id);
 for(const path of ['/cases/'+partial.case_id,'/cases/'+partial.case_id+'/notes','/cases/'+partial.case_id+'/documents'])assert.equal((await fetch(api+path)).status,409);
 assert.equal((await fetch(api+'/cases/'+partial.case_id,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({case:partial})})).status,409);
 pass('normal HTTP startup/list/open/edit excludes incomplete import and preserves recovery registration');
 edge=spawn('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',['--headless','--disable-gpu','--no-first-run','--remote-debugging-address=127.0.0.1','--remote-debugging-port='+dp,'--user-data-dir='+profile,'about:blank'],{windowsHide:true,stdio:'ignore'});
 let target;await waitFor(async()=>{const targets=await(await fetch('http://127.0.0.1:'+dp+'/json/list')).json();target=targets.find(t=>t.type==='page');return target;});
 socket=new WebSocket(target.webSocketDebuggerUrl);await once(socket,'open');
 socket.addEventListener('message',async e=>{const message=JSON.parse(e.data);if(message.id){const waiter=waiting.get(message.id);waiting.delete(message.id);if(message.error)waiter?.reject(Error(message.error.message));else waiter?.resolve(message.result);}
 if(message.method==='Fetch.requestPaused'){const p=message.params;if(failNote&&p.request.method==='PUT')await command('Fetch.fulfillRequest',{requestId:p.requestId,responseCode:503,responseHeaders:[{name:'Content-Type',value:'application/json'}],body:Buffer.from(JSON.stringify({error:'Synthetic save unavailable'})).toString('base64')});else await command('Fetch.continueRequest',{requestId:p.requestId});}});
 await command('Page.enable');await command('Page.addScriptToEvaluateOnNewDocument',{source:'localStorage.setItem("brokerdesk.lastCaseId",'+JSON.stringify(a.case_id)+')'});
 await command('Page.navigate',{url:origin});await waitFor(async()=>await noteValue()==='A original');await delay(900);
 await fill(note,'A quick edit');await click(b.label);await waitFor(async()=>await noteValue()==='B original');
 assert.equal(f.repo.getNotes(a.case_id).portal,'A quick edit');pass('quick switch flushes A notes while completed A remains editable');
 assert.equal(f.repo.getCase(a.case_id).status,'keyed');
 await click(a.label);await waitFor(async()=>await noteValue()==='A quick edit');
 await click('Import case JSON');await waitFor(()=>evaluate('Boolean(document.querySelector(".json-editor"))'));await fill('.json-editor',JSON.stringify(f.repo.getCase(b.case_id)));await click('Run validation');await waitFor(async()=>await noteValue()==='B original');await delay(900);
 assert.equal(f.repo.getNotes(b.case_id).portal,'B original');pass('Auditor mock import loads B notes without borrowing A');
 await command('Fetch.enable',{patterns:[{urlPattern:api+'/cases/'+b.case_id+'/notes',requestStage:'Request'}]});failNote=true;
 await fill(note,'B retained retry');await click(a.label);await delay(600);assert.equal(await noteValue(),'B retained retry');
 assert((await evaluate('document.querySelector(".case-title .eyebrow").textContent')).toUpperCase().includes(b.case_id.toUpperCase()));pass('failed outgoing save preserves B edit and prevents losing it by switching');
 failNote=false;await click(a.label);await waitFor(async()=>await noteValue()==='A quick edit');assert.equal(f.repo.getNotes(b.case_id).portal,'B retained retry');
 await command('Page.reload');await waitFor(async()=>await noteValue()==='A quick edit');await click(b.label);await waitFor(async()=>await noteValue()==='B retained retry');
 assert.equal(f.repo.getNotes(a.case_id).portal,'A quick edit');pass('retry then app reload/reopen preserves both independently stored notes');
 console.log(JSON.stringify({checks,fail:0,syntheticOnly:true,headlessWindows:true,launcher:'scripts/run-local.mjs'}));
} finally{
 socket?.close();
 if(edge?.pid&&edge.exitCode===null)try{execFileSync('taskkill',['/PID',String(edge.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});}catch{}
 if(launcher?.exitCode===null){const done=once(launcher,'close');launcher.stdin.write("q"+String.fromCharCode(10));await Promise.race([done,delay(5000)]);if(launcher.exitCode===null)try{execFileSync('taskkill',['/PID',String(launcher.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});}catch{}}
 f.close();if(!profile.startsWith(join(tmpdir(),'brokerdesk-note-edge-')))throw Error('Unexpected profile');rmSync(profile,{recursive:true,force:true});
}
