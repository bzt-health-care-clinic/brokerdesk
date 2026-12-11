// Real-engine application path: real saved upload, PDF.js render, loopback OCR and persistence.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {mkdtempSync, realpathSync, readFileSync, rmSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {createBlankHabCase} from '../lib/case-factories.ts';
import {analyzePdfPackage} from '../lib/package-analysis.ts';
import {HttpLocalTesseractTransport} from '../lib/local-ocr-transport.ts';
import {currentRapidOcrOptions} from './helpers/current-local-ocr.mjs';
import {nodePdfAdapter} from './helpers/p0-v1-pdf.mjs';
import {openDatabase} from '../local-server/database.mjs';
import {resolveDataPaths} from '../local-server/paths.mjs';
import {LocalRepositories} from '../local-server/repositories.mjs';
async function api(root) {
  const socket=createServer();await new Promise(done=>socket.listen(0,'127.0.0.1',done));
  const port=socket.address().port;await new Promise(done=>socket.close(done));
  const origin='http://127.0.0.1:'+port;
  const child=spawn(process.execPath,['local-server/server.mjs'],{cwd:process.cwd(),windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...currentRapidOcrOptions().env,BROKERDESK_DATA_DIR:root,BROKERDESK_LOCAL_API_PORT:String(port),BROKERDESK_MODE:'broker',BROKERDESK_REVIEWED_KEYIN_V04:'0'}});
  let log='';child.stdout.on('data',b=>log+=b);child.stderr.on('data',b=>log+=b);
  const closed=once(child,'close');
  for(let n=0;n<100;n++){
    if(child.exitCode!==null)throw Error(log);
    try{if((await fetch(origin+'/health')).ok)return {origin,async close(){if(child.exitCode===null){child.kill();await closed;}}};}catch{}
    await new Promise(done=>setTimeout(done,100));
  }
  child.kill();await closed;throw Error('Synthetic API startup failed: '+log);
}
async function json(response,status=200){assert.equal(response.status,status,response.status===status?'':await response.text());return response.json();}
test('real selected RapidOCR reads saved synthetic scan through upload/analyze/OCR HTTP/persist/reopen without automatic verification',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'brokerdesk-ocr-apppath-')));let app,db;
  try{
    app=await api(root);
    const transport=new HttpLocalTesseractTransport(app.origin+'/local-ocr');
    const health=await transport.health();
    assert.equal(health.state,'ONLINE','Real selected RapidOCR is mandatory; no skip');assert.equal(health.provider,'rapidocr_onnx');assert.equal(health.version,'3.10.0');assert.equal(health.modelLoaded,true);
    const item=createBlankHabCase();item.insured.name='SYNTHETIC OCR ONLY';
    await json(await fetch(app.origin+'/cases',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({case:item})}),201);
    const bytes=readFileSync('tests/fixtures/p0-v1/scan.pdf'),gold=JSON.parse(readFileSync('tests/fixtures/p0-v1/scan.gold.json'));
    const sha=createHash('sha256').update(bytes).digest('hex');assert.equal(sha,gold.sha256);assert.equal(gold.synthetic,true);
    const form=new FormData();form.append('file',new File([bytes],'synthetic-scan.pdf',{type:'application/pdf'}));
    form.append('record',JSON.stringify({id:'SYN_SCAN_OCR',fileName:'synthetic-scan.pdf',mimeType:'application/pdf',size:bytes.length,documentType:'OTHER',state:'UPLOADED',logicalDocuments:[{id:'SYN_HAB_SCAN_SECTION',physicalFileId:'SYN_SCAN_OCR',documentType:'HAB_APPLICATION',title:'Synthetic known application',startPage:1,endPage:1,presenceStatus:'FOUND',parseStatus:'NOT_EVALUATED',validationStatus:'NOT_EVALUATED',classificationSource:'MANUAL'}],classification:{documentType:'OTHER',confidence:0,reason:'Known synthetic HAB application'}}));
    const uploaded=await json(await fetch(app.origin+'/cases/'+item.case_id+'/documents',{method:'POST',body:form}),201);
    const savedBytes=Buffer.from(await (await fetch(app.origin+'/documents/'+uploaded.id+'/file')).arrayBuffer());assert.deepEqual(savedBytes,bytes);
    const sourceFile=new File([savedBytes],'synthetic-scan.pdf',{type:'application/pdf'});
    let attempts=0;
    const result=await analyzePdfPackage(uploaded,sourceFile,nodePdfAdapter,{extract:async(file)=>{attempts++;const value=await transport.extract(file);assert.equal(value.metadata.provider,'rapidocr_onnx');assert.equal(value.metadata.requiresBrokerVerification,true);return value;}},{maxOcrBytes:8*1024*1024,concurrency:1,onProgress:async record=>{await json(await fetch(app.origin+'/documents/'+uploaded.id,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({record})}));}});
    assert.equal(attempts,1,'real textless image page must reach loopback OCR');
    assert.equal(result.sourceHash,sha);assert.equal(result.currentSourceHash,sha);
    assert.equal(result.state,'NEEDS_REVIEW');assert.equal(result.packagePages.length,1);
    const page=result.packagePages[0];assert.equal(page.page,1);assert.equal(page.pageNumber,1);assert.equal(page.pageOcrStatus,'COMPLETED');assert.equal(page.extractionStatus,'COMPLETE');assert.equal(page.extractionProvider,'rapidocr_onnx');assert.equal(page.ocrGeometryVerified,false);
    assert.match(page.text,/BROKERDESK\s*SYNTHETIC\s+TEST\s+ONLY/);assert.match(page.text,/SYNTHETIC HOME PERSON/);assert.match(page.text,/2026-10-16/);
    const parsed=result.parsedSources.find(s=>s.documentType==='HAB_APPLICATION');assert(parsed,'known application section should parse');assert.equal(parsed.documentId,uploaded.id);assert.equal(parsed.logicalDocumentId,'SYN_HAB_SCAN_SECTION');
    for(const field of ['namedInsured','effectiveDate']){assert.equal(parsed.data[field],gold.fields[field].value);assert(parsed.fieldEvidence[field].some(e=>e.page===1&&e.provider==='rapidocr_onnx'&&e.physicalFileName==='synthetic-scan.pdf'));}
    assert(result.logicalDocuments.every(s=>s.validationStatus!=='VERIFIED'));assert.equal(result.packageProgress.failed,0);assert.equal(result.packageProgress.ocr,1);
    const persisted=await json(await fetch(app.origin+'/cases/'+item.case_id+'/documents'));assert.equal(persisted[0].state,'NEEDS_REVIEW');assert.equal(persisted[0].packageProgress.ocr,1);
    await app.close();app=null;
    const paths=resolveDataPaths({BROKERDESK_DATA_DIR:root});db=openDatabase(paths.database);const repo=new LocalRepositories(db,paths),reopened=repo.listDocuments(item.case_id)[0];
    assert.equal(reopened.state,'NEEDS_REVIEW');assert.equal(reopened.packagePages[0].pageOcrStatus,'COMPLETED');assert.equal(reopened.sourceHash,sha);assert.deepEqual(readFileSync(repo.documentPath(uploaded.id).path),bytes);
    assert.equal(repo.getCase(item.case_id).status,'new');assert.equal(repo.getCase(item.case_id).signed,false);
    assert.equal(reopened.parsedSources.find(s=>s.documentType==='HAB_APPLICATION').data.effectiveDate,'2026-10-16');assert(reopened.logicalDocuments.every(s=>s.validationStatus!=='VERIFIED'));console.log('PASS real OCR: uploaded original SHA preserved, actual scan recognized and parsed, evidence on physical page 1, saved/reopened NEEDS_REVIEW, no confirmation or Case state upgrade');
  }finally{
    await app?.close();db?.close();assert.equal(dirname(root),realpathSync(tmpdir()));assert(root.split(/[\\/]/).at(-1).startsWith('brokerdesk-ocr-apppath-'));rmSync(root,{recursive:true,force:true});
  }
});
