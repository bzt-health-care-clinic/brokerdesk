import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {analyzePdfPackage} from '../lib/package-analysis.ts';
import {createNodePdfAdapter} from '../local-server/node-pdf-adapter.mjs';
import {makePdf} from './helpers/p0-v1-pdf.mjs';
import {requiredParserVersion,PARSER_VERSION} from '../lib/document-ingestion.ts';
async function ingest(bytes,type='HAB_APPLICATION'){
 const name=type==='HAB_QUOTE'?'hab-quote.pdf':'hab-application.pdf';
 const adapter=await createNodePdfAdapter({maxPages:5,maxPixels:16000000});
 return analyzePdfPackage({id:'SYN_DATE',fileName:name,mimeType:'application/pdf',size:bytes.length,documentType:type,state:'UPLOADED',classification:{documentType:type,confidence:1,reason:'Synthetic date regression'}},new File([bytes],name,{type:'application/pdf'}),adapter,{async extract(){throw Error('Text-layer fixture must not require OCR');}},{maxOcrBytes:8*1024*1024,concurrency:1});
}
const pdf=lines=>makePdf([{lines:['HAB Application','BROKERDESK SYNTHETIC TEST ONLY',...lines]}]);
test('HAB same-field date conflict: real ingestion withholds value and retains both physical-page candidates',async()=>{
 const result=await ingest(readFileSync(new URL('./fixtures/p0-v1/conflict.pdf',import.meta.url))),source=result.parsedSources[0];
 assert.equal(source.data.effectiveDate,undefined);assert.equal(result.state,'NEEDS_REVIEW');
 const warning=source.warnings.find(w=>w.code==='DATE_CONFLICT'&&w.field==='effectiveDate');assert(warning);assert.match(warning.message,/2026-10-16/);assert.match(warning.message,/2026-11-16/);
 assert.deepEqual(source.fieldEvidence.effectiveDate.map(e=>[e.text,e.page]),[['2026-10-16',1],['2026-11-16',1]]);
});
test('HAB equivalent repeated calendar dates retain evidence and one unambiguous date',async()=>{
 const result=await ingest(pdf(['Effective Date: 2026/10/16','Effective Date: 2026-10-16','Effective Date: 10/16/2026','Effective Date: 16/10/2026'])),source=result.parsedSources[0];
 assert.equal(source.data.effectiveDate,'2026-10-16');assert.equal(source.fieldEvidence.effectiveDate.length,4);assert(!source.warnings.some(w=>w.field==='effectiveDate'),'Equivalent valid dates must not retain an invalid-date warning');
});
test('HAB Prior Effective Date above Effective Date remains a separate field',async()=>{
 const result=await ingest(pdf(['Prior Effective Date: 2025-10-16','Effective Date: 2026-10-16'])),source=result.parsedSources[0];
 assert.equal(source.data.priorEffective,'2025-10-16');assert.equal(source.data.effectiveDate,'2026-10-16');assert.deepEqual(source.fieldEvidence.effectiveDate.map(e=>e.text),['2026-10-16']);assert(!source.warnings.some(w=>w.code==='DATE_CONFLICT'));
});
test('HAB conflicting current dates do not absorb a different prior date',async()=>{
 const result=await ingest(pdf(['Prior Effective Date: 2025-10-16','Effective Date: 2026-10-16','Effective Date: 2026-11-16'])),source=result.parsedSources[0];
 assert.equal(source.data.priorEffective,'2025-10-16');assert.equal(source.data.effectiveDate,undefined);assert.deepEqual(source.fieldEvidence.effectiveDate.map(e=>e.text),['2026-10-16','2026-11-16']);
});
test('HAB date parser cache refresh is limited to HAB; unrelated parser minima stay unchanged',()=>{
 const record=documentType=>({documentType});assert.equal(PARSER_VERSION,11);assert.equal(requiredParserVersion(record('HAB_APPLICATION')),PARSER_VERSION);assert.equal(requiredParserVersion(record('HAB_QUOTE')),PARSER_VERSION);assert.equal(requiredParserVersion(record('AUTO_QUOTE')),9);assert.equal(requiredParserVersion(record('AUTO_APPLICATION')),8);assert.equal(requiredParserVersion(record('MVR')),8);
});

test('HAB Quote current date conflict retains both values without selecting prior dates',async()=>{
 const result=await ingest(makePdf([{lines:['HAB Quote','Prior Effective Date: 2025-10-16','Effective Date: 2026-10-16','Effective Date: 2026-11-16']}]),'HAB_QUOTE'),source=result.parsedSources[0];
 assert.equal(source.data.effectiveDate,undefined);assert.equal(result.state,'NEEDS_REVIEW');assert(source.warnings.some(w=>w.code==='DATE_CONFLICT'));assert.deepEqual(source.fieldEvidence.effectiveDate.map(e=>e.text),['2026-10-16','2026-11-16']);
});
