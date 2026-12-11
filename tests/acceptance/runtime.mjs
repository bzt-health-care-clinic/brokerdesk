import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {mkdir,mkdtemp,readFile,writeFile,access} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
export const root=fileURLToPath(new URL('../../',import.meta.url));
export const frontend='http://127.0.0.1:5183',backend='http://127.0.0.1:47841';
export const pack=resolve(root,'tests/fixtures/browser-repro');
export const fixture=name=>resolve(pack,'fixtures',name);
export const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
export const expected=JSON.parse(await readFile(resolve(pack,'expected/expected-results.json'),'utf8'));
export async function poll(fn,message,timeout=45000){const end=Date.now()+timeout;while(Date.now()<end){const value=await fn();if(value)return value;await new Promise(r=>setTimeout(r,150));}throw Error('Timed out: '+message);}
export async function api(path){const r=await fetch(backend+path);assert.equal(r.status,200,'GET '+path);return r.json();}
async function free(port){await new Promise((ok,fail)=>{const s=createServer();s.once('error',fail);s.listen(port,'127.0.0.1',()=>s.close(ok));});}
// Test-owned process only. A failed termination command is accepted solely after
// this child emits close and the owned endpoints are positively released.
export async function stopOwnedLauncher(child,closed,{terminate,verifyReleased,timeout=10000}){
 let terminationError,timer,exited;
 if(child.exitCode===null&&child.signalCode===null){try{terminate(child);}catch(error){terminationError=error;}}
 try{
  exited=await Promise.race([closed,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Owned launcher did not close')),timeout);})]);
  if(child.exitCode===null&&child.signalCode===null)throw Error('Owned launcher close did not establish exit');
  await verifyReleased();
 }catch(error){if(terminationError)throw new AggregateError([terminationError,error],'Owned launcher shutdown was not confirmed');throw error;}
 finally{clearTimeout(timer);}
 return {exitCode:exited[0],signal:exited[1],terminationError:terminationError?{name:terminationError.name,code:terminationError.code??null,status:terminationError.status??null}:null};
}
export async function createRuntime(){
 for(const file of ['.env','.env.local','.env.development','.env.development.local']){
  try{await access(resolve(root,file));throw Error('Use a clean synthetic checkout without environment files');}catch(e){if(e.code!=='ENOENT')throw e;}
 }
 for(const f of expected.fixtures)assert.equal(sha(await readFile(resolve(pack,f.file))),f.sha256,'Fixture integrity: '+f.file);
 for(const port of [5183,47841])await free(port);
 const base=resolve(root,'tests/.acceptance-runs');await mkdir(base,{recursive:true});
 const run=await mkdtemp(resolve(base,'ae-')),artifacts=resolve(run,'artifacts');await mkdir(artifacts);
 const calls=[],cloudCalls=[],logs=[];let launcher,launcherClosed,data,failNext=false;
 const allowed=['PATH','Path','SystemRoot','WINDIR','TEMP','TMP','COMSPEC','PATHEXT','USERPROFILE','APPDATA','LOCALAPPDATA','BROKERDESK_LOCAL_OCR_PROVIDER','BROKERDESK_RAPIDOCR_PYTHON','BROKERDESK_RAPIDOCR_MODELS'];
 const env=Object.fromEntries(allowed.filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
 async function stop(){
  if(!launcher)return;
  const result=await stopOwnedLauncher(launcher,launcherClosed,{
   terminate:child=>{if(process.platform==='win32')execFileSync('taskkill',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});else child.kill('SIGTERM');},
   verifyReleased:()=>poll(async()=>{try{await free(5183);await free(47841);return true;}catch(error){if(error.code!=='EADDRINUSE')throw error;return false;}},'closed owned launcher endpoints released',10000)
  });
  console.log('OWNED_LAUNCHER_STOP '+JSON.stringify(result));launcher=undefined;launcherClosed=undefined;
 }
 async function start(){
  await poll(async()=>{try{await free(5183);await free(47841);return true;}catch(e){if(e.code!=='EADDRINUSE')throw e;return false;}},'owned launcher ports released',10000);
  for(const port of [5183,47841])await free(port);
  const record={pid:null,text:''};logs.push(record);
  launcher=spawn(process.execPath,['scripts/run-local.mjs'],{cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...env,BROKERDESK_DATA_DIR:data,BROKERDESK_LOCAL_FRONTEND_PORT:'5183',BROKERDESK_LOCAL_API_PORT:'47841',BROKERDESK_LOCAL_FRONTEND_ORIGIN:frontend,NEXT_PUBLIC_BROKERDESK_LOCAL_API_URL:backend,NEXT_TELEMETRY_DISABLED:'1'}});
  launcherClosed=once(launcher,'close');launcherClosed.catch(()=>{});
  record.pid=launcher.pid;launcher.stdout.on('data',b=>record.text+=b);launcher.stderr.on('data',b=>record.text+=b);
  await poll(async()=>{if(launcher.exitCode!==null)throw Error('Ordinary synthetic launcher exited');try{return(await fetch(backend+'/health')).ok&&(await fetch(frontend)).ok;}catch{return false;}},'ordinary launcher ready',90000);
  const health=await(await fetch(backend+'/local-ocr/health')).json();
  assert.equal(health.state,'ONLINE','Real approved local RapidOCR required; no skip');
  assert.equal(health.provider,'rapidocr_onnx');
  return launcher.pid;
 }
 return{run,artifacts,calls,cloudCalls,get data(){return data;},
  async start(){},
  async reset(name){await stop();failNext=false;data=resolve(run,'data-'+name);await start();assert.deepEqual(await api('/cases'),[]);},
  async restart(){const old=launcher.pid;await stop();const next=await start();assert.notEqual(old,next);return{oldPid:old,newPid:next,osRestart:false,wholeLauncher:true};},
  failProviderOnce(){failNext=true;},
  observeLocalOcr(payload){assert(payload.bytes>0&&payload.bytes<=8*1024*1024);assert(payload.width>0&&payload.height>0);calls.push({...payload,mode:'REAL_LOCAL_RAPIDOCR'});},
  async handleLocalOcr(route){if(failNext&&route.request().method()==='POST'){failNext=false;if(calls.length)calls.at(-1).expectedFailure=true;await route.fulfill({status:502,contentType:'application/json',body:JSON.stringify({error:'Declared synthetic local OCR failure',code:'OCR_LOCAL_PROCESS_FAILED'})});}else await route.continue();},
  async close(){await stop();for(const log of logs)await writeFile(resolve(artifacts,'launcher-'+log.pid+'.log'),log.text);}
 };
}
