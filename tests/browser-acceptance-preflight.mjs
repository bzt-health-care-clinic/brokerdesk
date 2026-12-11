import assert from 'node:assert/strict';
import {createRuntime,frontend,backend} from './acceptance/runtime.mjs';
import {playwrightRuntime} from './helpers/playwright-runtime.mjs';
const rt=await createRuntime();let browser;
try{
 await rt.reset('preflight');
 const {chromium}=await playwrightRuntime();browser=await chromium.launch({channel:'msedge',headless:true});
 const page=await browser.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto(frontend);await page.getByRole('heading',{name:'No case selected'}).waitFor();assert.deepEqual(errors,[]);
 assert((await fetch(backend+'/bootstrap',{headers:{Origin:frontend}})).ok);
 console.log('PREFLIGHT_PASS real local RapidOCR, ordinary launcher and headless Windows Edge');
}finally{await browser?.close();await rt.close();}
