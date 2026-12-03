import {spawn} from 'node:child_process';import {once} from 'node:events';import {existsSync,writeFileSync} from 'node:fs';import {join} from 'node:path';import {pathToFileURL} from 'node:url';import assert from 'node:assert/strict';
const output=process.argv[2];const {chromium}=await import(pathToFileURL(process.argv[3]));let text='',browser,root,origin;const errors=[];
const child=spawn(process.execPath,['--experimental-transform-types','scripts/run-synthetic-saved-pdf.mjs','--enable-synthetic-saved-pdf'],{cwd:process.cwd(),windowsHide:true,stdio:['pipe','pipe','pipe']});
const closed=once(child,'close');child.stdout.on('data',b=>{text+=b;});child.stderr.on('data',b=>{text+=b;});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));let failure;
try{
 for(let i=0;i<120;i++){const m=text.match(/Synthetic saved-PDF development only: (http:\/\/127\.0\.0\.1:\d+); session [^;]+\. Temporary synthetic storage: (.+)/);if(m){origin=m[1];root=m[2].trim();break;}if(child.exitCode!==null)throw Error('Launcher exited '+text);await sleep(250);}
 assert(origin,'Launcher announcement missing');assert(existsSync(root));console.log('PASS exact launcher created fresh synthetic directory');
 let ready=false;for(let i=0;i<280;i++){try{ready=(await fetch(origin,{signal:AbortSignal.timeout(1000)})).ok;if(ready)break;}catch{}if(child.exitCode!==null)throw Error('Launcher stopped');await sleep(250);}assert(ready,'Full frontend unavailable');
 browser=await chromium.launch({channel:'chrome',headless:true});const page=await browser.newPage();page.on('pageerror',e=>errors.push(e.message));
 await page.goto(origin,{waitUntil:'networkidle',timeout:60000});
 const action=page.getByRole('button',{name:'Re-extract from saved PDF',exact:true});
 if(!await action.count()){writeFileSync(join(output,'full-app-dom.txt'),await page.locator('body').innerText());throw Error('Development panel absent');}
 await action.waitFor();await page.waitForFunction(()=>!document.querySelector('.saved-pdf-development-action button')?.disabled);
 console.log('PASS full frontend reached ingestion panel with enabled development action');
 await action.click();await page.waitForFunction(()=>document.querySelector('.saved-pdf-development-action [role=status]')?.textContent?.includes('Completed as unverified'),{},{timeout:30000});
 assert.equal(await page.getByRole('button',{name:'Reparse saved text (local)',exact:true}).count(),1);console.log('PASS full app action completed as unverified; original Reparse retained');
 assert.deepEqual(errors,[]);console.log('PASS no uncaught full-app browser error');
}catch(error){failure=error;console.error(error);}finally{
 await browser?.close();child.stdin.write('q\n');
 const result=await Promise.race([closed,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error('Orderly shutdown deadline exceeded')),20000);timer.unref();})]);
 writeFileSync(join(output,'launcher.log'),text);assert.equal(result[0],0);assert(root&&!existsSync(root));
 let refused=false;try{await fetch(origin,{signal:AbortSignal.timeout(1500)});}catch{refused=true;}assert(refused);console.log('PASS q orderly shutdown: exit0, frontend closed and owned synthetic directory removed');
 writeFileSync(join(output,'launcher-result.json'),JSON.stringify({origin,root,exit:result[0],removed:!existsSync(root),browserErrors:errors,failure:failure?.message},null,2));
}if(failure)throw failure;
