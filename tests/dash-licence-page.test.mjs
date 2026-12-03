import test from 'node:test';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {inboxRecoveryFixture} from './helpers/inbox-recovery.mjs';
import {makePdf} from './helpers/p0-v1-pdf.mjs';
import {createBlankHabCase} from '../lib/case-factories.ts';
import {extractSavedDocument} from '../local-server/saved-document-extraction.mjs';
import {enrichDriverReport} from '../lib/report-details.ts';
const prefix=['DASH AutoPlus','Report ID: SYN-DASH-1','Report Date: 2026-10-01','Report Subject: SYNTHETIC DRIVER'];
async function saved(t,lines){const f=inboxRecoveryFixture(false);t.after(()=>f.close());const item=createBlankHabCase();f.repo.upsertCase({case:item},'CREATE_CASE');const bytes=makePdf([{lines:[...prefix,...lines,'Page 1 of 1']}]);f.repo.saveDocument(item.case_id,{id:'DOC',fileName:'dash.pdf',mimeType:'application/pdf',size:bytes.length,documentType:'OTHER',state:'UPLOADED',classification:{documentType:'OTHER',confidence:0,reason:'Unparsed ordinary synthetic PDF'}},bytes,'dash.pdf');const r=await extractSavedDocument(f.repo,item.case_id,'DOC');assert.equal(r.business_evidence_eligible,false);assert.equal(r.execution_authorized,false);return r.analysis.parsedSources[0];}
test('DASH fallback original formatted licence keeps real source text and page',async t=>{const s=await saved(t,['Licence Number: T0000-00000-00001']);assert.equal(s.data.licenceNumber,'T00000000000001');assert.deepEqual(s.fieldEvidence.licenceNumber.map(e=>[e.text,e.page]),[['T0000-00000-00001',1]]);});
test('DASH fallback missing header licence does not borrow a historical operator',async t=>{const s=await saved(t,['Historical Operators','Licence Number: T0000-00000-00002']);assert.equal(s.data.licenceNumber,undefined);assert.equal(s.fieldEvidence.licenceNumber.length,0);assert(s.warnings.some(w=>w.field==='licenceNumber'&&w.code==='NEEDS_REVIEW'));});
test('DASH fallback conflicting header licences remain unverified with original evidence',async t=>{const s=await saved(t,['Licence Number: T0000-00000-00001','DLN: T0000-00000-00002']);assert.equal(s.data.licenceNumber,undefined);assert.deepEqual(s.fieldEvidence.licenceNumber.map(e=>[e.text,e.page]),[['T0000-00000-00001',1],['T0000-00000-00002',1]]);assert(s.warnings.some(w=>w.field==='licenceNumber'&&w.code==='NEEDS_REVIEW'));});
test('DASH fallback with no physical page never invents page one',()=>{const text=[...prefix,'Licence Number: T0000-00000-00001'].join('\n');const s=enrichDriverReport({documentId:'SYN',documentType:'DASH',parsedAt:new Date().toISOString(),confidence:1,data:{},warnings:[],fieldEvidence:{}},{text,pages:[{text}],confidence:1});assert.equal(s.data.licenceNumber,undefined);assert.equal(s.fieldEvidence.licenceNumber[0].page,undefined);assert(s.warnings.some(w=>w.field==='licenceNumber'));});

test('DASH fallback two reports retain distinct subject licences on physical pages 1 and 4',async t=>{
 const f=inboxRecoveryFixture(false);t.after(()=>f.close());const item=createBlankHabCase();f.repo.upsertCase({case:item},'CREATE_CASE');
 const base=new URL('./fixtures/browser-acceptance-20261015/BrokerDesk_Synthetic_Test_Pack/',import.meta.url),bytes=readFileSync(new URL('fixtures/04_dash_two_reports_text.pdf',base)),gold=JSON.parse(readFileSync(new URL('expected/expected-results.json',base)));
 f.repo.saveDocument(item.case_id,{id:'DOC',fileName:'dash.pdf',mimeType:'application/pdf',size:bytes.length,documentType:'OTHER',state:'UPLOADED',classification:{documentType:'OTHER',confidence:0,reason:'Ordinary existing two-report synthetic input'}},bytes,'dash.pdf');
 const r=await extractSavedDocument(f.repo,item.case_id,'DOC');assert.equal(r.business_evidence_eligible,false);assert.equal(r.sources.length,2);
 for(const[i,source]of r.sources.entries()){const field=source.fields.find(f=>f.field==='licenceNumber'),original=gold.test_subjects[i].licence;assert.equal(field.value,original.replace(/[ -]/g,''));assert(field.evidence.some(e=>e.text===original&&e.page===(i?4:1)&&e.location_status==='LOCATED'));assert(!field.evidence.some(e=>e.text===gold.test_subjects[i?0:1].licence));}
});
