// Production-service regression; F3A native/read-only observation assertions are retained.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync,existsSync,readdirSync} from 'node:fs';
import {join,relative} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {extractSavedDocument as inspectSavedPdf} from '../local-server/saved-document-extraction.mjs';
import {makePdf} from './helpers/p0-v1-pdf.mjs';
import {openDatabase} from '../local-server/database.mjs';
import {resolveDataPaths} from '../local-server/paths.mjs';
import {LocalRepositories} from '../local-server/repositories.mjs';
import {createBlankHabCase} from '../lib/case-factories.ts';
import {claimRows,normalizedClaim} from '../lib/claim-records.ts';
import {BrowserFileStore,LocalTextProvider,ingestFiles} from '../lib/document-ingestion.ts';
import {localOcrHealth} from '../local-server/local-tesseract.mjs';

const base='tests/fixtures/p0-v1/';
const sha=b=>createHash('sha256').update(b).digest('hex');
const gold=n=>JSON.parse(readFileSync(base+n+'.gold.json'));
const pdf=n=>readFileSync(base+n+'.pdf');
const health=await localOcrHealth();
function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'brokerdesk-f3a-'));
  const paths=resolveDataPaths({...process.env,BROKERDESK_DATA_DIR:root});
  const db=openDatabase(paths.database),repo=new LocalRepositories(db,paths),item=createBlankHabCase();
  repo.upsertCase({case:item},'CREATE_CASE');
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  const upload=(id,data,mime='application/pdf')=>repo.saveDocument(item.case_id,{id,fileName:id+'.pdf',mimeType:mime,size:data.length,
    documentType:'OTHER',classification:{documentType:'OTHER',confidence:0,reason:'Unparsed upload'},state:'UPLOADED'},data,id+'.pdf');
  return {root,paths,db,repo,item,upload};
}
function snapshot(f){
  const tables=f.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
  const rows=tables.map(({name})=>[name,f.db.prepare('SELECT * FROM "'+name.replaceAll('"','""')+'"').all()]);
  const files=[];
  function visit(path){if(!existsSync(path))return;for(const e of readdirSync(path,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
    const p=join(path,e.name);if(e.isDirectory())visit(p);else files.push([relative(f.root,p),sha(readFileSync(p))]);}}
  for(const folder of [f.paths.documents,f.paths.temp,join(f.root,'packages')])visit(folder);
  return {rows,files};
}
async function inspect(f,id,...untrusted){
  const before=snapshot(f);
  try{return await inspectSavedPdf(f.repo,f.item.case_id,id,...untrusted);}
  finally{assert.deepEqual(snapshot(f),before,'Read-only service changed DB contents or business files');}
}
function fieldsMatch(result,name){
  const g=gold(name);
  assert.equal(result.captured_file_sha256,g.sha256);
  assert.equal(result.extraction_input_sha256,g.sha256);
  assert.equal(result.analysis.packagePages.length,g.pageCount);
  for(const [field,expected]of Object.entries(g.fields)){
    const found=result.sources.flatMap(s=>s.fields).find(f=>f.field===field);
    assert(found,field);assert.equal(found.value,expected.value,field);
    assert(found.evidence.some(e=>e.page===expected.page&&e.location_status==='LOCATED'),field+' physical page');
  }
  for(const source of result.sources){
    assert.equal(source.physical_document_id,result.physical_document_id);
    assert.equal(source.extraction_input_sha256,result.captured_file_sha256);
    assert.equal(source.extraction_revision,result.extraction_revision);
    assert(result.analysis.logicalDocuments.some(s=>s.id===source.logical_section_id&&s.physicalFileId===result.physical_document_id));
  }
  assert.equal(result.processing_status,'SERVER_PROCESSED');
  assert.equal(result.business_evidence_eligible,false);assert.equal(result.execution_authorized,false);
  assert(result.page_cache_hashes.every(p=>p.page_cache_hash!==result.extraction_input_sha256));
}

for(const name of ['application','quote','rotated'])test(`SERVER_NATIVE ${name}: saved bytes -> six gold fields and pages`,async t=>{
  const f=fixture(t);f.upload('DOC',pdf(name));
  const result=await inspect(f,'DOC');fieldsMatch(result,name);
  if(name==='application')t.diagnostic(JSON.stringify({sample:'actual internal service output',
    schema:result.schema_version,processing_status:result.processing_status,
    business_evidence_eligible:result.business_evidence_eligible,
    A:result.captured_file_sha256,B:result.persisted_upload_sha256,C:result.extraction_input_sha256,
    D:result.page_cache_hashes,revision:result.extraction_revision,sources:result.sources}));
  assert.equal(result.persisted_upload_sha256,result.captured_file_sha256);
  assert.equal(result.upload_baseline_status,'MATCH');
  if(name==='quote'){
    f.upload('APP',pdf('application'));const app=await inspect(f,'APP');
    assert.notEqual(app.physical_document_id,result.physical_document_id);
    assert.notEqual(app.extraction_input_sha256,result.extraction_input_sha256);
    assert.notEqual(app.sources[0].logical_section_id,result.sources[0].logical_section_id);
  }
});

for(const name of ['mixed','scan'])test(`SERVER_NO_OCR ${name}: image pages explicitly NEEDS_OCR`,{skip:health.state==='ONLINE'?'This negative configuration test requires unavailable OCR':false},async t=>{
  const f=fixture(t);f.upload('DOC',pdf(name));const result=await inspect(f,'DOC'),g=gold(name);
  assert.equal(result.analysis.packagePages.length,g.pageCount);
  for(const [index,page]of g.pages.entries()){
    const actual=result.analysis.packagePages[index];assert.equal(actual.page,index+1);
    if(page.scan){assert.equal(actual.pageOcrStatus,'NEEDS_OCR');assert.equal(actual.extractionStatus,'FAILED');assert.equal(actual.text,'');}
    else{assert.equal(actual.extractionProvider,'embedded_pdf_text');assert(result.sources.some(s=>s.physical_start_page===index+1));}
  }
  assert.equal(result.analysis.state,'NEEDS_REVIEW');
  if(name==='scan')assert.equal(result.sources.length,0);
});

async function dash(t){
  const f=fixture(t),pack='tests/fixtures/browser-acceptance-20261015/BrokerDesk_Synthetic_Test_Pack/';
  const name='04_dash_two_reports_text.pdf',b=readFileSync(pack+'fixtures/'+name);
  const g=JSON.parse(readFileSync(pack+'expected/expected-results.json'));
  assert.equal(sha(b),g.fixtures.find(x=>x.file==='fixtures/'+name).sha256);
  f.upload('DASH',b);return {result:await inspect(f,'DASH'),gold:g};
}
test('SERVER_DASH: two three-page sections and physical event pages 3/6',async t=>{
  const {result,gold:g}=await dash(t);
  assert.equal(result.analysis.packagePages.length,6);
  assert.deepEqual(result.sources.map(s=>[s.physical_start_page,s.physical_end_page]),[[1,3],[4,6]]);
  for(const [i,source]of result.analysis.parsedSources.entries()){
    const rows=claimRows(source);assert.equal(rows.length,1);
    const c=normalizedClaim(source,rows[0],0),expected=g.claims_expected[i];
    assert.equal(c.claim_number,expected.claimId);assert.equal(c.loss_date,expected.lossDate);
    assert.equal(c.loss_amount,i?expected.reportedThirdPartyRecordLoss:expected.reportedLoss);
    assert.equal(c.party_role,i?expected.subjectPartyRole:expected.partyRole);
    assert.equal(c.at_fault_percent,i?expected.subjectFaultPercent:expected.faultPercent);
    const field=result.sources[i].fields.find(f=>f.field==='claims');
    assert(field.evidence.every(e=>e.page===(i?6:3)&&e.location_status==='LOCATED'));
  }
});

test('SERVER_REEXTRACTION: replaced bytes use 2010-02-02, never cached 2020-06-01',async t=>{
  const f=fixture(t);f.upload('DOC',pdf('application'));const first=await inspect(f,'DOC');
  const row=JSON.parse(f.repo.getDocument('DOC').record_json);
  row.parsedSources=first.analysis.parsedSources;row.packagePages=first.analysis.packagePages;
  f.db.prepare('UPDATE documents SET record_json=? WHERE id=?').run(JSON.stringify(row),'DOC');
  const changed=makePdf([{lines:gold('application').pages[0].lines.map(s=>s.replace('2020-06-01','2010-02-02'))}]);
  writeFileSync(f.repo.documentPath('DOC').path,changed);
  const next=await inspect(f,'DOC');
  assert.equal(next.sources[0].fields.find(f=>f.field==='propertyInsuredSince').value,'2010-02-02');
  assert.equal(next.persisted_upload_sha256,first.extraction_input_sha256);
  assert.equal(next.extraction_input_sha256,sha(changed));assert.equal(next.upload_baseline_status,'MISMATCH');
  assert.notEqual(next.extraction_revision,first.extraction_revision);
  assert.equal(JSON.parse(f.repo.getDocument('DOC').record_json).parsedSources[0].data.propertyInsuredSince,'2020-06-01','Old historical cache was not erased');
});

test('SERVER_CLIENT_JSON: forged fields/page/section/SHA are ignored, not blessed',async t=>{
  const f=fixture(t);f.upload('DOC',pdf('application'));
  const forged={data:{propertyInsuredSince:'1900-01-01'},fieldEvidence:{propertyInsuredSince:[{page:999,text:'1900-01-01'}]},
    documentId:'OTHER',logicalDocumentId:'FAKE',sourceHash:'0'.repeat(64),extraction_input_sha256:'0'.repeat(64)};
  const row=JSON.parse(f.repo.getDocument('DOC').record_json);
  Object.assign(row,{parsed:forged,parsedSources:[forged],packagePages:[{page:999,text:'FAKE',sourceHash:'0'}],
    logicalDocuments:[{id:'FAKE',startPage:999,endPage:999}],sourceHash:'0'.repeat(64)});
  f.db.prepare('UPDATE documents SET record_json=? WHERE id=?').run(JSON.stringify(row),'DOC');
  await assert.rejects(()=>inspect(f,'DOC',{record:forged,absolutePath:'C:/untrusted-client-path.pdf'}),{code:'EXTRACTION_INVALID_LIMITS'});
  const result=await inspect(f,'DOC');
  fieldsMatch(result,'application');assert.equal(result.upload_baseline_status,'MISMATCH');
  assert.equal(result.persisted_upload_sha256,'0'.repeat(64));
  assert(!JSON.stringify(result.sources).includes('1900-01-01'));
  assert(!JSON.stringify(result.sources).includes('FAKE'));
});

test('SERVER_LEGACY: missing upload SHA stays missing after read-only fresh extraction',async t=>{
  const f=fixture(t);f.upload('DOC',pdf('application'));
  const row=JSON.parse(f.repo.getDocument('DOC').record_json);delete row.sourceHash;
  f.db.prepare('UPDATE documents SET record_json=? WHERE id=?').run(JSON.stringify(row),'DOC');
  const result=await inspect(f,'DOC');fieldsMatch(result,'application');
  assert.equal(result.persisted_upload_sha256,null);assert.equal(result.upload_baseline_status,'MISSING');
  assert.equal(JSON.parse(f.repo.getDocument('DOC').record_json).sourceHash,undefined);
});

test('SERVER_INPUT: wrong Case and absolute client path cannot select a file',async t=>{
  const f=fixture(t);f.upload('DOC',pdf('application'));
  await assert.rejects(()=>inspectSavedPdf(f.repo,'OTHER','DOC'),{code:'EXTRACTION_DOCUMENT_NOT_FOUND'});
  await assert.rejects(()=>inspect(f,'C:/client/path.pdf'));
});

test('P1_DATE_CONFLICT (retained): server execution must not conceal unflagged conflicting dates',async t=>{
  const f=fixture(t);f.upload('DOC',pdf('conflict'));const r=await inspect(f,'DOC'),source=r.analysis.parsedSources[0];
  assert(r.analysis.state==='NEEDS_REVIEW'||source.warnings.length||!source.data.effectiveDate,
    JSON.stringify({expected:'ambiguous date',state:r.analysis.state,data:source.data,warnings:source.warnings}));
});
test('P1_DASH_PAGE (retained): server execution must not invent missing licence page',async t=>{
  const {result}=await dash(t);
  for(const [i,source]of result.sources.entries()){
    const field=source.fields.find(f=>f.field==='licenceNumber');
    assert(field.evidence.some(e=>e.page===(i?4:1)&&e.location_status==='LOCATED'),JSON.stringify(field));
  }
});

test('NODE_TEXT_ONLY: existing LocalTextProvider can execute a synthetic TXT without DOM',async t=>{
  const f=fixture(t),data=Buffer.from('HAB Application\nNamed Insured: SYNTHETIC HOME PERSON\nEffective Date: 2026-10-16\nRisk Address: 1 Fake Sample Road');
  f.upload('TEXT',data,'text/plain');const before=snapshot(f);
  const stored=readFileSync(f.repo.documentPath('TEXT').path),store=new BrowserFileStore();
  const records=await ingestFiles([new File([stored],'synthetic.txt',{type:'text/plain'})],store,new LocalTextProvider(store));
  assert.equal(records[0].parsed.data.effectiveDate,'2026-10-16');
  assert.equal(records[0].parsed.fieldEvidence.effectiveDate[0].page,1);
  assert.deepEqual(snapshot(f),before);
});

// Real scan recognition is covered by current RapidOCR application-path tests.
// Native and unavailable-OCR observation checks remain in this suite.
