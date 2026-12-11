// Missing-engine application path: real saved upload, PDF.js render, loopback OCR and persistence.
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
import {nodePdfAdapter} from './helpers/p0-v1-pdf.mjs';
import {openDatabase} from '../local-server/database.mjs';
import {resolveDataPaths} from '../local-server/paths.mjs';
import {LocalRepositories} from '../local-server/repositories.mjs';
async function api(root) {
  const socket=createServer();await new Promise(done=>socket.listen(0,'127.0.0.1',done));
  const port=socket.address().port;await new Promise(done=>socket.close(done));
  const origin='http://127.0.0.1:'+port;
  const child=spawn(process.execPath,['local-server/server.mjs'],{cwd:process.cwd(),windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,BROKERDESK_LOCAL_OCR_PROVIDER:'rapidocr_onnx',BROKERDESK_RAPIDOCR_PYTHON:'',BROKERDESK_RAPIDOCR_MODELS:'',BROKERDESK_DATA_DIR:root,BROKERDESK_LOCAL_API_PORT:String(port),BROKERDESK_MODE:'broker',BROKERDESK_REVIEWED_KEYIN_V04:'0'}});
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
test('saved synthetic scan stays NEEDS_REVIEW through real upload/analyze/OCR HTTP/persist/reopen when engine unavailable',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'brokerdesk-ocr-apppath-')));let app,db;
  try{
    app=await api(root);
    const transport=new HttpLocalTesseractTransport(app.origin+'/local-ocr');
    const health=await transport.health();
    // Deliberately missing process-local configuration, independent of installed engines.
    assert.equal(health.state,'NOT_CONFIGURED');assert.equal(health.provider,'rapidocr_onnx');
    const item=createBlankHabCase();item.insured.name='SYNTHETIC OCR ONLY';
    await json(await fetch(app.origin+'/cases',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({case:item})}),201);
    const bytes=readFileSync('tests/fixtures/p0-v1/scan.pdf'),gold=JSON.parse(readFileSync('tests/fixtures/p0-v1/scan.gold.json'));
    const sha=createHash('sha256').update(bytes).digest('hex');assert.equal(sha,gold.sha256);assert.equal(gold.synthetic,true);
    const form=new FormData();form.append('file',new File([bytes],'synthetic-scan.pdf',{type:'application/pdf'}));
    form.append('record',JSON.stringify({id:'SYN_SCAN_OCR',fileName:'synthetic-scan.pdf',mimeType:'application/pdf',size:bytes.length,documentType:'OTHER',state:'UPLOADED',classification:{documentType:'OTHER',confidence:0,reason:'Unparsed synthetic scan'}}));
    const uploaded=await json(await fetch(app.origin+'/cases/'+item.case_id+'/documents',{method:'POST',body:form}),201);
    const savedBytes=Buffer.from(await (await fetch(app.origin+'/documents/'+uploaded.id+'/file')).arrayBuffer());assert.deepEqual(savedBytes,bytes);
    const sourceFile=new File([savedBytes],'synthetic-scan.pdf',{type:'application/pdf'});
    let attempts=0;
    const result=await analyzePdfPackage(uploaded,sourceFile,nodePdfAdapter,{extract:async(file)=>{attempts++;try{return await transport.extract(file);}catch(error){assert.equal(error.code,'OCR_NOT_CONFIGURED');throw error;}}},{maxOcrBytes:8*1024*1024,concurrency:1,onProgress:async record=>{await json(await fetch(app.origin+'/documents/'+uploaded.id,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({record})}));}});
    assert.equal(attempts,1,'real textless image page must reach loopback OCR');
    assert.equal(result.sourceHash,sha);assert.equal(result.currentSourceHash,sha);
    assert.equal(result.state,'NEEDS_REVIEW');assert.equal(result.packagePages.length,1);
    const page=result.packagePages[0];assert.equal(page.page,1);assert.equal(page.pageNumber,1);assert.equal(page.pageOcrStatus,'NEEDS_OCR');assert.equal(page.extractionStatus,'FAILED');assert.equal(page.text,'');assert.equal(page.extractionProvider,'none');
    assert.equal(result.parsedSources.length,0);assert.equal(result.packageProgress.failed,1);
    const persisted=await json(await fetch(app.origin+'/cases/'+item.case_id+'/documents'));assert.equal(persisted[0].state,'NEEDS_REVIEW');
    await app.close();app=null;
    const paths=resolveDataPaths({BROKERDESK_DATA_DIR:root});db=openDatabase(paths.database);const repo=new LocalRepositories(db,paths),reopened=repo.listDocuments(item.case_id)[0];
    assert.equal(reopened.state,'NEEDS_REVIEW');assert.equal(reopened.packagePages[0].pageOcrStatus,'NEEDS_OCR');assert.equal(reopened.sourceHash,sha);assert.deepEqual(readFileSync(repo.documentPath(uploaded.id).path),bytes);
    assert.equal(repo.getCase(item.case_id).status,'new');assert.equal(repo.getCase(item.case_id).signed,false);
    console.log('PASS deliberately unconfigured RapidOCR; upload/render/OCR-unavailable/persist/reopen, physical page 1, original SHA preserved, no verified evidence or state upgrade');
  }finally{
    await app?.close();db?.close();assert.equal(dirname(root),realpathSync(tmpdir()));assert(root.split(/[\\/]/).at(-1).startsWith('brokerdesk-ocr-apppath-'));rmSync(root,{recursive:true,force:true});
  }
});
