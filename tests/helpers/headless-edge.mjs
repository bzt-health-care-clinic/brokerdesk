// Existing Windows Edge only. Headless, private profile, loopback diagnostics.
import {spawn,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
export async function headlessEdge(url){
 const profile=mkdtempSync(join(tmpdir(),'brokerdesk-repro-edge-'));
 const edge=spawn('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',['--headless','--disable-gpu','--no-first-run','--remote-debugging-address=127.0.0.1','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{windowsHide:true,stdio:'ignore'});
 const {readFileSync}=await import('node:fs');let port;
 await waitFor(()=>{port=Number(readFileSync(join(profile,'DevToolsActivePort'),'utf8').split('\n')[0]);return port;});
 let target;await waitFor(async()=>{const tabs=await(await fetch('http://127.0.0.1:'+port+'/json/list')).json();target=tabs.find(t=>t.type==='page');return target;});
 const socket=new WebSocket(target.webSocketDebuggerUrl);await once(socket,'open');
 let serial=0;const waiting=new Map();
 socket.addEventListener('message',event=>{const m=JSON.parse(event.data),w=waiting.get(m.id);if(w){waiting.delete(m.id);m.error?w.reject(Error(m.error.message)):w.resolve(m.result);}});
 function command(method,params={}){const id=++serial;return new Promise((resolve,reject)=>{waiting.set(id,{resolve,reject});socket.send(JSON.stringify({id,method,params}));});}
 async function evaluate(expression){const r=await command('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result.value;}
 await command('Page.enable');await command('Page.navigate',{url});
 return {evaluate,async close(){socket.close();if(edge.exitCode===null)try{execFileSync('taskkill',['/PID',String(edge.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});}catch{}if(!profile.startsWith(join(tmpdir(),'brokerdesk-repro-edge-')))throw Error('Unexpected profile');rmSync(profile,{recursive:true,force:true,maxRetries:10,retryDelay:200});}};
}
export async function waitFor(fn){for(let n=0;n<240;n++){try{if(await fn())return;}catch{}await delay(200);}throw Error('Synthetic browser check timed out');}
