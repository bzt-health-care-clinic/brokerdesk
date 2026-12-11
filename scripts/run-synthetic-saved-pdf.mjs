// Deliberate standalone development command; never called by npm local/local:storage.
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {createSyntheticSavedPdfDevelopment} from '../local-server/development-saved-pdf.mjs';
if(process.argv.slice(2).join(' ')!=='--enable-synthetic-saved-pdf')throw new Error('Explicit --enable-synthetic-saved-pdf is required; creates a disposable synthetic store only.');
const reservation=createServer();await new Promise((done,reject)=>{reservation.once('error',reject);reservation.listen(0,'127.0.0.1',done);});
const port=reservation.address().port;await new Promise(done=>reservation.close(done));
const frontendOrigin=`http://127.0.0.1:${port}`;
const session=await createSyntheticSavedPdfDevelopment({enabled:true,synthetic:true,frontendOrigin});
let frontend,stopping,terminal;
async function stop(){return stopping??=(async()=>{if(frontend&&frontend.exitCode===null&&frontend.signalCode===null){const closed=once(frontend,'close');frontend.kill();await closed;}await session.close();terminal?.close();})();}
try{
  frontend=spawn(process.execPath,['scripts/run-framework.mjs','dev','--port',String(port),'--hostname','127.0.0.1'],{cwd:new URL('../',import.meta.url),windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,...session.environment,BROKERDESK_DATA_DIR:session.root,BROKERDESK_FAST_LOCAL:'true',NEXT_PUBLIC_BROKERDESK_MODE:'auditor',NEXT_TELEMETRY_DISABLED:'1'}});
  frontend.stdout.pipe(process.stdout);frontend.stderr.pipe(process.stderr);
  console.log('Synthetic frontend process: '+frontend.pid);
  frontend.on('error',()=>{void stop().then(()=>{process.exitCode=1;});});
  frontend.on('exit',code=>{if(!stopping&&code)process.exitCode=code;void stop();});
  for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{void stop();});
  console.log(`Synthetic saved-PDF development only: ${frontendOrigin}; session ${session.sessionId}. Temporary synthetic storage: ${session.root}`);
  terminal=createInterface({input:process.stdin});
  terminal.on('line',line=>{if(line.trim()==='q')void stop();});
  terminal.on('close',()=>{void stop();});
  console.log('Both app storage and protected parsing use this fresh disposable database. No existing database is selected. Stop with q + Enter (or Ctrl+C); no browser is opened.');
}catch(error){await stop();throw error;}
