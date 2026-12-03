import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {extractSavedDocument} from '../local-server/saved-document-extraction.mjs';
import {openDatabase} from '../local-server/database.mjs';
import {resolveDataPaths} from '../local-server/paths.mjs';
import {LocalRepositories} from '../local-server/repositories.mjs';
import {createBlankHabCase} from '../lib/case-factories.ts';

function fixture(t,name='application'){
  const root=fs.mkdtempSync(join(tmpdir(),'brokerdesk-f3b1-safety-'));
  const paths=resolveDataPaths({...process.env,BROKERDESK_DATA_DIR:root});
  const db=openDatabase(paths.database),repo=new LocalRepositories(db,paths),item=createBlankHabCase();
  repo.upsertCase({case:item},'CREATE_CASE');
  const bytes=fs.readFileSync('tests/fixtures/p0-v1/'+name+'.pdf');
  repo.saveDocument(item.case_id,{id:'DOC',fileName:'synthetic.pdf',mimeType:'application/pdf',size:bytes.length,
    documentType:'OTHER',classification:{documentType:'OTHER',confidence:0,reason:'Unparsed'},state:'UPLOADED'},bytes,'synthetic.pdf');
  t.after(()=>{db.close();fs.rmSync(root,{recursive:true,force:true});});
  const path=repo.documentPath('DOC').path;
  const run=options=>extractSavedDocument(repo,item.case_id,'DOC',options);
  const snapshot=()=>JSON.stringify(db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(({name})=>[name,db.prepare('SELECT * FROM "'+name.replaceAll('"','""')+'"').all()]));
  return {root,paths,db,repo,item,bytes,path,run,snapshot};
}
test('READ_ONLY: byte and database snapshots unchanged after successful production extraction',async t=>{
  const f=fixture(t),before=f.snapshot();const result=await f.run();
  assert.equal(result.business_evidence_eligible,false);assert.equal(f.snapshot(),before);
  assert.deepEqual(fs.readFileSync(f.path),f.bytes);
});
test('VERSION: actual file mutation during descriptor read refuses result and closes descriptor',async t=>{
  const f=fixture(t),read=fs.readSync;let captured,changed=false;
  fs.readSync=function(fd,...args){const n=read.call(this,fd,...args);if(!changed){captured=fd;changed=true;fs.appendFileSync(f.path,'\n% synthetic concurrent edit');}return n;};
  syncBuiltinESMExports();
  try{await assert.rejects(f.run(),{code:'EXTRACTION_VERSION_CHANGED'});}
  finally{fs.readSync=read;syncBuiltinESMExports();}
  assert(changed);assert.throws(()=>fs.fstatSync(captured),{code:'EBADF'});
  assert(fs.readFileSync(f.path).length>f.bytes.length,'service must not undo the injected edit');
});
test('VERSION: repository row changes after capture refuse stable result',async t=>{
  const f=fixture(t),get=f.repo.getDocument.bind(f.repo);let reads=0;
  f.repo.getDocument=id=>{const row=get(id);reads++;return reads>1?{...row,record_json:row.record_json+' '}:row;};
  await assert.rejects(f.run(),{code:'EXTRACTION_VERSION_CHANGED'});assert(reads>=2);
});
test('VERSION: final repository read unavailable is UNKNOWN, never stable',async t=>{
  const f=fixture(t),get=f.repo.getDocument.bind(f.repo);let reads=0;
  f.repo.getDocument=id=>{if(++reads>1)throw Error('synthetic read failure');return get(id);};
  await assert.rejects(f.run(),{code:'EXTRACTION_VERSION_UNKNOWN'});
});
test('LIMIT: captured file byte limit rejects without modification',async t=>{
  const f=fixture(t),before=f.snapshot();await assert.rejects(f.run({maxBytes:10}),{code:'EXTRACTION_SIZE_LIMIT'});
  assert.equal(f.snapshot(),before);assert.deepEqual(fs.readFileSync(f.path),f.bytes);
});
test('LIMIT: physical PDF page limit rejects rather than truncate',async t=>{
  const f=fixture(t,'mixed');await assert.rejects(f.run({maxPages:1}),{code:'EXTRACTION_PAGE_LIMIT'});
});
test('LIMIT: render size failure cannot create empty successful evidence',async t=>{
  const f=fixture(t,'scan');const result=await f.run({maxPixels:1});
  assert.equal(result.business_evidence_eligible,false);assert.equal(result.analysis.state,'NEEDS_REVIEW');
  assert.equal(result.sources.length,0);assert.equal(result.analysis.packagePages[0].extractionStatus,'FAILED');
});
test('LIMIT: execution deadline rejects and terminates worker',async t=>{
  const f=fixture(t);await assert.rejects(f.run({timeoutMs:1}),{code:'EXTRACTION_TIMEOUT'});
});
test('INPUT: corrupt PDF refuses result; synthetic corrupt bytes remain unchanged',async t=>{
  const f=fixture(t),bad=Buffer.from('deliberately invalid negative input');fs.writeFileSync(f.path,bad);
  await assert.rejects(f.run(),{code:'EXTRACTION_PDF_UNREADABLE'});assert.deepEqual(fs.readFileSync(f.path),bad);
});
test('INPUT: other Case, invalid ID, missing file and client options are refused',async t=>{
  const f=fixture(t);
  await assert.rejects(extractSavedDocument(f.repo,'OTHER','DOC'),{code:'EXTRACTION_DOCUMENT_NOT_FOUND'});
  await assert.rejects(extractSavedDocument(f.repo,'../escape','DOC'),{code:'EXTRACTION_INVALID_ID'});
  await assert.rejects(f.run({extraction_input_sha256:'forged'}),{code:'EXTRACTION_INVALID_LIMITS'});
  fs.renameSync(f.path,f.path+'.held');await assert.rejects(f.run(),{code:'EXTRACTION_DOCUMENT_NOT_FOUND'});
  assert.deepEqual(fs.readFileSync(f.path+'.held'),f.bytes);
});
test('PATH: a repository path outside the documents root is refused',async t=>{
  const f=fixture(t),saved=f.repo.documentPath('DOC'),outside=join(f.root,'outside.pdf');fs.writeFileSync(outside,f.bytes);
  f.repo.documentPath=()=>({...saved,path:outside});await assert.rejects(f.run(),{code:'EXTRACTION_PATH_INVALID'});
});
test('CASE: deleted or missing parent Case refuses extraction',async t=>{
  const f=fixture(t);f.repo.getCase=()=>null;
  await assert.rejects(f.run(),{code:'EXTRACTION_DOCUMENT_NOT_FOUND'});
});
test('DEPENDENCY: real loader failure produces explicit unavailable error',()=>{
  const code=`import {registerHooks} from 'node:module';
    registerHooks({resolve(specifier,context,next){if(specifier==='@napi-rs/canvas')throw Error('injected unavailable native dependency');return next(specifier,context);}});
    const {createNodePdfAdapter}=await import('./local-server/node-pdf-adapter.mjs');
    try{await createNodePdfAdapter({maxPages:1,maxPixels:100});process.exitCode=2;}catch(e){if(e.code!=='EXTRACTION_DEPENDENCY_UNAVAILABLE')throw e;}`;
  const child=spawnSync(process.execPath,['--input-type=module','-e',code],{encoding:'utf8',timeout:15000});
  assert.ifError(child.error);assert.equal(child.status,0,child.stderr);
});
test('DEPLOYMENT: plain Node entry works without parent TypeScript flags',t=>{
  const f=fixture(t),code=`import {openDatabase} from './local-server/database.mjs';
    import {resolveDataPaths} from './local-server/paths.mjs';import {LocalRepositories} from './local-server/repositories.mjs';
    import {extractSavedDocument} from './local-server/saved-document-extraction.mjs';
    const paths=resolveDataPaths({...process.env,BROKERDESK_DATA_DIR:process.argv[1]});const db=openDatabase(paths.database);
    try{const r=await extractSavedDocument(new LocalRepositories(db,paths),process.argv[2],'DOC');
      if(r.business_evidence_eligible!==false||r.sources.length===0)throw Error('invalid extraction');}finally{db.close();}`;
  const child=spawnSync(process.execPath,['--input-type=module','-e',code,f.root,f.item.case_id],{encoding:'utf8',timeout:20000});
  assert.ifError(child.error);assert.equal(child.status,0,child.stderr);
});
