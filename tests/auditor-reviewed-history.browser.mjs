// Presentation-only regression: synthetic imported history and the ordinary current worksheet.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, realpathSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
const { chromium } = await import(pathToFileURL(process.argv[2]));
const root = realpathSync(mkdtempSync(join(tmpdir(), 'brokerdesk-history-label-')));
let browser;
const requests = [], checks = [];
const server = createServer((req, res) => {
  requests.push(req.url);
  if (req.url === '/bundle.js') {
    res.setHeader('Content-Type', 'text/javascript');
    res.end(readFileSync(join(root, 'bundle.js')));
  } else res.end('<div id="root"></div><script type="module" src="/bundle.js"></script>');
});
const check = text => { checks.push(text); console.log('PASS ' + text); };
try {
  const entry = join(root, 'entry.tsx');
  writeFileSync(entry, `
import React, {useState} from 'react';
import {createRoot} from 'react-dom/client';
import {AuditorWorksheetPanel} from ${JSON.stringify(resolve('components/auditor-worksheet-panel.tsx'))};
import {SubmissionPanel,ChangeAuthorizationPanel} from ${JSON.stringify(resolve('components/submission-panel.tsx'))};
import {createBlankPolicyChangeCase,createBlankAutoCase} from ${JSON.stringify(resolve('lib/case-factories.ts'))};
import {buildStructuredAuditorSheet, structuredSheetText} from ${JSON.stringify(resolve('lib/auditor-structured-sheet.mjs'))};
const sheet={sourceCaseId:'SYNTHETIC',sourceReviewHash:'synthetic-hash',brokerReview:'BROKER_CONFIRMED',sections:[{id:'policy',title:'Policy',rows:[{id:'policy.company',label:'Insurance company',value:'HISTORICAL-CARRIER',originalValue:'HISTORICAL-CARRIER',source:'Broker confirmed entry',evidencePresent:false},{id:'policy.number',label:'Policy #',value:'SYNTHETIC-POLICY',originalValue:'SYNTHETIC-POLICY',source:'Broker confirmed entry',evidencePresent:false}]}]};
const review={packageId:'SYNTHETIC-PACKAGE',brokerId:'SYNTHETIC-BROKER',finalizedAt:'2026-11-30T17:00:00Z',reviewedHash:'synthetic-hash',sheet};
window.calls=[];window.copies=[];window.expectedCopy=structuredSheetText(buildStructuredAuditorSheet(sheet));
window.fetch=async (url, options)=>{window.calls.push({url:String(url),method:options?.method??'GET'});if(String(url).endsWith('/cases/SYN_B/reviewed-keyin'))return new Promise(resolve=>{window.releaseOldHistory=()=>resolve(new Response(JSON.stringify({...review,brokerId:'LATE-B-HISTORY'}),{headers:{'Content-Type':'application/json'}}));});if(String(url).endsWith('/cases/SYN_C/reviewed-keyin'))return new Response(JSON.stringify({...review,brokerId:'CURRENT-C-HISTORY'}),{headers:{'Content-Type':'application/json'}});if(!String(url).endsWith('/cases/SYNTHETIC/reviewed-keyin'))throw Error('Unexpected request');return new Response(JSON.stringify(review),{headers:{'Content-Type':'application/json'}});};
Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copies.push(text);}},configurable:true});
function AuditorForm({id}){
 const data=createBlankPolicyChangeCase();
 data.insured.name='SYNTHETIC PERSON';data.policy_change.transaction_types=['CANCELLATION'];
 data.transaction_authorization={verified:true,verified_by:'Local Broker',document_id:'A'};
 const records=[{id,fileName:'same.pdf',sourceHash:'a'.repeat(64),currentSourceHash:'a'.repeat(64),logicalDocuments:[{id:id+'-1',documentType:'CANCELLATION_REQUEST',presenceStatus:'FOUND',startPage:1,endPage:1}]}];
 return <ChangeAuthorizationPanel auditor data={data} records={records} saveState="saved" onCaseSaved={()=>{throw Error('Unexpected write')}}/>;
}
function Harness(){const [attachment,setAttachment]=useState(null);window.changeFile=setAttachment;const [current,setCurrent]=useState(false);const [caseId,setCaseId]=useState('SYNTHETIC');const [role,setRole]=useState(null);window.showAuthorizationRole=value=>setRole(value);window.showCurrent=()=>setCurrent(true);window.showImported=id=>{setCurrent(false);setCaseId(id);};if(attachment)return <AuditorForm id={attachment}/>;if(role){const data=createBlankPolicyChangeCase();data.case_id='SYN_ROLE';data.policy_change.transaction_types=['CANCELLATION'];data.transaction_authorization={verified:true,authorization_type:'CANCELLATION_REQUEST',document_id:'SYN_ROLE_DOC',source_sha256:'a'.repeat(64),verified_at:'2026-12-01T17:00:00Z',verified_by:role};window.authorCase=data;return <SubmissionPanel data={data} records={[]} saveState="saved" onCaseSaved={()=>{throw Error('Unexpected case write')}} onNavigate={()=>{throw Error('Unexpected navigation')}}/>;}const data=createBlankAutoCase();data.case_id=caseId;data.policy.company='CURRENT-CARRIER';data.policy.policy_number='';window.currentCase=data;if(!current)data.submission_origin={package_id:'SYNTHETIC-PACKAGE'};return <AuditorWorksheetPanel data={data} records={[]}/>;}
createRoot(document.getElementById('root')).render(<Harness/>);
`);
  // File-open URL construction is outside this presentation test; fail if exercised.
  const repositoryStub = { name: 'unused-file-open', setup(build) {
    build.onResolve({filter: /^@\/lib\/local-repositories$/}, () => ({path: 'repository', namespace: 'presentation-test'}));
    build.onLoad({filter: /.*/, namespace: 'presentation-test'}, () => ({contents: 'export const localRepositories={documents:{openUrl(){throw Error("File opening is outside this presentation test")}}};', loader: 'js'}));
  }};
  await build({ plugins: [repositoryStub], entryPoints: [entry], outfile: join(root, 'bundle.js'), absWorkingDir: process.cwd(), bundle: true, format: 'esm', platform: 'browser', jsx: 'automatic', nodePaths: [resolve('node_modules')], tsconfig: resolve('tsconfig.json'), define: { 'process.env': '{}', 'process.env.NEXT_PUBLIC_BROKERDESK_MODE': '"auditor"' } });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('http://127.0.0.1:' + server.address().port);
  await page.getByRole('heading', { name: 'Broker-reviewed Key-in snapshot (history)', exact: true }).waitFor({timeout:8000}).catch(async error => { console.log(JSON.stringify({errors,body:await page.locator('body').innerText(),calls:await page.evaluate(()=>window.calls)})); throw error; });
  let text = await page.locator('body').innerText();
  assert(!text.includes('Ready-to-use'));
  assert(text.includes('Current local preflight is separate'));
  assert(text.includes('does not establish local verification or current readiness'));
  assert(text.includes('SYNTHETIC-BROKER') && text.includes('SYNTHETIC-PACKAGE'));
  check('imported snapshot is explicitly history with separate local preflight, not live readiness');
  await page.getByRole('button', { name: 'Copy all', exact: true }).click();
  await page.getByRole('button', { name: 'Copied', exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.copies[0]), await page.evaluate(() => window.expectedCopy));
  assert(text.includes('SYNTHETIC-POLICY'));
  assert((await page.evaluate(() => window.copies[0])).includes('HISTORICAL-CARRIER'));
  assert(!(await page.evaluate(() => window.copies[0])).includes('CURRENT-CARRIER'));
  await page.getByRole('button', {name:'Copy Policy #',exact:true}).click();
  assert.equal(await page.evaluate(() => window.copies.at(-1)), 'SYNTHETIC-POLICY');
  check('historical individual and bulk copy retain historical values rather than different or blank current fields');
  await page.evaluate(() => window.showCurrent());
  await page.getByRole('heading', { name: 'New Auto \u2014 Key-in data', exact: true }).waitFor({timeout:5000}).catch(async error => { console.log(JSON.stringify({errors,body:await page.locator('body').innerText()})); throw error; });
  text = await page.locator('body').innerText();
  assert(!text.includes('Broker-reviewed Key-in snapshot (history)'));
  assert(text.includes('no value is assumed verified merely because OCR found it'));
  await page.getByRole('button', { name: 'Copy key-in worksheet', exact: true }).waitFor();
  const policyRow=page.locator('article.auditor-worksheet-row').filter({has:page.locator('strong', {hasText:/^Policy #$/})});
  assert((await policyRow.innerText()).includes('NOT FOUND / CONFIRM'));
  assert(!text.includes('SYNTHETIC-POLICY') && !text.includes('HISTORICAL-CARRIER'));
  assert(text.includes('CURRENT-CARRIER'));
  assert.equal(await page.getByRole('button',{name:/^Copy /}).count(),1,'current worksheet exposes bulk copy only, not individual copy');
  await page.getByRole('button',{name:'Copy key-in worksheet',exact:true}).click();
  await page.getByRole('button',{name:'Copied',exact:true}).waitFor();
  const copied=await page.evaluate(()=>window.copies.at(-1));
  assert(copied.includes('CURRENT-CARRIER'));
  assert(!copied.includes('SYNTHETIC-POLICY') && !copied.includes('HISTORICAL-CARRIER'));
  assert(copied.includes('Policy #') && copied.includes('NOT FOUND / CONFIRM'));
  assert.equal(await page.evaluate(()=>window.currentCase.status),'new');
  assert.equal(await page.evaluate(()=>window.currentCase.policy.policy_number),'');
  check('current bulk copy uses only current values and preserves blank/missing field; no individual control or state write');
  const calls = await page.evaluate(() => window.calls);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
  assert.deepEqual(errors, []);
  assert(requests.every(path => ['/', '/bundle.js', '/favicon.ico'].includes(path)));
  check('render and copy issue no save, preflight or Ready/Keyed transitions');
  await page.evaluate(()=>window.showImported('SYN_B'));
  await page.waitForFunction(()=>typeof window.releaseOldHistory==='function');
  assert((await page.locator('body').innerText()).includes('Loading imported Auditor worksheet'));
  assert.equal(await page.getByRole('button',{name:'Copy all',exact:true}).count(),0);
  await page.evaluate(()=>window.showImported('SYN_C'));
  await page.getByText(/Broker CURRENT-C-HISTORY confirmed/).waitFor();
  await page.evaluate(async()=>{window.releaseOldHistory();await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));});
  assert((await page.locator('body').innerText()).includes('CURRENT-C-HISTORY'));
  assert(!(await page.locator('body').innerText()).includes('LATE-B-HISTORY'));
  assert.equal(await page.evaluate(()=>window.currentCase.case_id),'SYN_C');
  assert.equal(await page.evaluate(()=>window.currentCase.status),'new');
  assert((await page.evaluate(()=>window.calls)).every(call=>call.method==='GET'));
  check('case switch hides prior copy controls while loading; late history response cannot become another Case or confirmation');
  for(const role of ['Local Auditor','Local Broker']){
    await page.evaluate(role=>window.showAuthorizationRole(role),role);
    const label=page.getByText(/^Verified: CANCELLATION_REQUEST/);
    await label.waitFor();assert((await label.innerText()).includes(role));
    assert(!(await label.innerText()).includes(role==='Local Auditor'?'Local Broker':'Local Auditor'));
    assert.equal(await page.evaluate(()=>window.authorCase.status),'new');
  }
  assert.equal((await page.evaluate(()=>window.calls)).length,3);
  assert.deepEqual(errors,[]);
  await page.evaluate(()=>window.changeFile('A'));
  await page.getByText(/Previous record: Local Broker/).waitFor();
  assert.equal(await page.getByText(/^Verified:/).count(),0);
  const number=page.getByLabel('Signature page for SYNTHETIC PERSON');
  const checkbox=page.getByRole('checkbox',{name:/I visually verified SYNTHETIC PERSON/});
  await number.fill('1');await checkbox.check();
  for(const id of ['B','A']){
    await page.evaluate(id=>window.changeFile(id),id);
    await page.locator('a[href$="/documents/'+id+'/file"]').waitFor();
    assert.equal(await number.inputValue(),'');assert(!await checkbox.isChecked());
  }
  assert.equal((await page.evaluate(()=>window.calls)).length,3);
  assert.deepEqual(errors,[]);
  check('real authorization panel displays both stored role labels without case/status or network writes');


  console.log(JSON.stringify({ checks: checks.length, fail: 0, errors, calls: await page.evaluate(()=>window.calls) }));
} finally {
  await browser?.close();
  if (server.listening) await new Promise(done => server.close(done));
  assert.equal(dirname(root), realpathSync(tmpdir()));
  assert(root.split(/[\\/]/).at(-1).startsWith('brokerdesk-history-label-'));
  rmSync(root, { recursive: true, force: true });
}
