// Current full app controls, using the documented disposable synthetic launcher.
// Internal protected-parser/controller tests remain independent from this UI.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {headlessEdge,waitFor} from './helpers/headless-edge.mjs';
const hash=b=>createHash('sha256').update(b).digest('hex');
let text='',browser,root,origin;const child=spawn(process.execPath,['--experimental-transform-types','scripts/run-synthetic-saved-pdf.mjs','--enable-synthetic-saved-pdf'],{windowsHide:true,stdio:['pipe','pipe','pipe']});
console.log('OWNED_SYNTHETIC_LAUNCHER_PID '+child.pid);
const closed=once(child,'close');child.stdout.on('data',b=>text+=b);child.stderr.on('data',b=>text+=b);
function snapshot(){const db=new DatabaseSync(join(root,'brokerdesk.db'),{readOnly:true});try{const doc=db.prepare('SELECT * FROM documents ORDER BY id LIMIT 1').get();return{doc,record:JSON.parse(doc.record_json),item:JSON.parse(db.prepare('SELECT case_json FROM cases WHERE id=?').get(doc.case_id).case_json)};}finally{db.close();}}
try{
 await waitFor(()=>{const m=text.match(/Synthetic saved-PDF development only: (http:\/\/127\.0\.0\.1:\d+); session [^;]+\. Temporary synthetic storage: (.+)/);if(m){origin=m[1];root=m[2].trim();return true;}if(child.exitCode!==null)throw Error('Synthetic launcher exited');});
 assert(existsSync(root));await waitFor(async()=>(await fetch(origin)).ok);
 console.log('PASS exact launcher starts isolated full app and synthetic storage');
 browser=await headlessEdge(origin);await waitFor(()=>browser.evaluate('Array.from(document.querySelectorAll("button")).some(b=>b.textContent.includes("Re-read file")&&!b.disabled)'));
 const controls=await browser.evaluate('Array.from(document.querySelectorAll("button")).map(b=>b.textContent.trim())');
 for(const label of ['Open','Re-read file','Replace'])assert(controls.some(t=>t===label));
 for(const label of ['Reparse saved text (local)','Re-extract from saved PDF'])assert(!controls.includes(label));
 assert(await browser.evaluate('Array.from(document.querySelectorAll("summary")).some(s=>s.textContent==="More")'));
 console.log('PASS current Open/Re-read/Replace/More controls, retired buttons absent');
 const before=snapshot(),sha=hash(readFileSync(join(root,before.doc.relative_path)));
 await browser.evaluate('Array.from(document.querySelectorAll("button")).find(b=>b.textContent.trim()==="Re-read file").click()');
 await waitFor(()=>{const now=snapshot().record;return now.packageProgress?.status==="COMPLETE"&&now.packagePages?.length===1;});
 const after=snapshot();assert.equal(hash(readFileSync(join(root,after.doc.relative_path))),sha);
 assert.equal(after.record.packagePages[0].page,1);assert.equal(after.record.packagePages[0].extractionProvider,'embedded_pdf_text');
 assert.equal(after.item.signed,before.item.signed);assert.equal(after.item.status,before.item.status);
 console.log('PASS real saved-PDF reread preserves bytes, physical page and Case status');
} catch(error){console.error('CONTROL_FAILURE',error);throw error;} finally{
 let browserCloseError;try{await browser?.close();}catch(error){browserCloseError=error;}
 if(child.exitCode===null)child.stdin.write('q'+String.fromCharCode(10));
 const result=await Promise.race([closed,new Promise((_,reject)=>{const t=setTimeout(()=>reject(Error('Synthetic launcher shutdown timed out')),20000);t.unref();})]);assert.equal(result[0],0);
 if(root)assert(!existsSync(root));if(origin){let refused=false;try{await fetch(origin,{signal:AbortSignal.timeout(1500)});}catch{refused=true;}assert(refused);}
 console.log('PASS q closes owned app and removes its synthetic store');
 if(browserCloseError)throw browserCloseError;
}
