// F1 stop-condition evidence: no production changes, no real databases.
// Run: node --experimental-transform-types --test tests/p0-v1-f1-startup.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { nodePdfAdapter, makePdf } from './helpers/p0-v1-pdf.mjs';
import { analyzePdfPackage } from '../lib/package-analysis.ts';
import { activeParsedSources } from '../lib/active-evidence.ts';
import { reparseDocument } from '../lib/local-reparse.ts';
import { documentOcrUi } from '../lib/document-ocr-ui.ts';
import { reconcileDocumentsIntoCase } from '../lib/reconciliation.ts';
import { createBlankHabCase } from '../lib/case-factories.ts';
import { openDatabase, migrateSourceHashBaselines } from '../local-server/database.mjs';
import { resolveDataPaths } from '../local-server/paths.mjs';
import { LocalRepositories } from '../local-server/repositories.mjs';
import { SubmissionPilotService } from '../local-server/submission-service.mjs';

const bytes = name => readFileSync(`tests/fixtures/p0-v1/${name}.pdf`);
const hash = b => createHash('sha256').update(b).digest('hex');
async function parse(name, id) {
  const b = bytes(name);
  return analyzePdfPackage({id, fileName:name+'.pdf', mimeType:'application/pdf', size:b.length,
    documentType:'OTHER', state:'UPLOADED', classification:{documentType:'OTHER',confidence:0,reason:'Synthetic'}},
  new File([b], name+'.pdf', {type:'application/pdf'}), nodePdfAdapter,
  {extract(){throw Error('This native-PDF test must not use OCR');}}, {maxOcrBytes:8000000});
}

for (const migrated of [false, true]) test(migrated
  ? 'F1 startup: migration must not turn changed bytes into proof of old extraction'
  : 'F1 control: unchanged native PDF with upload baseline remains importable', async t => {
  const root=mkdtempSync(join(tmpdir(),'brokerdesk-f1-')), connections=[];
  t.after(()=>{for(const db of connections)db.close();rmSync(root,{recursive:true,force:true});});
  function station(name){
    const paths=resolveDataPaths({...process.env,BROKERDESK_DATA_DIR:join(root,name)});
    const db=openDatabase(paths.database);connections.push(db);
    const repo=new LocalRepositories(db,paths);
    return {paths,db,repo,service:new SubmissionPilotService(db,paths,repo)};
  }
  const broker=station('broker'), auditor=station('auditor');
  const app=await parse('application','APP'), quote=await parse('quote','QUOTE');
  const item=reconcileDocumentsIntoCase(createBlankHabCase(),[app,quote]);
  item.policy.client_code='SYNF1';item.policy.company='Pembridge';
  broker.repo.upsertCase({case:item},'CREATE_CASE');
  for(const [name,record] of [['application',app],['quote',quote]])broker.repo.saveDocument(item.case_id,record,bytes(name),name+'.pdf');
  broker.repo.saveSignedCase(item.case_id,{...broker.repo.getCase(item.case_id),signed_document_id:app.id,signed_logical_document_id:app.logicalDocuments[0].id},'SIGNED_VERIFIED');
  broker.repo.saveNamedInsuredComparison(item.case_id,{verified:true,applicationDocumentId:app.id,applicationLogicalDocumentId:app.logicalDocuments[0].id,
    quoteDocumentId:quote.id,quoteLogicalDocumentId:quote.logicalDocuments[0].id,applicationNames:['SYNTHETIC HOME PERSON'],quoteNames:['SYNTHETIC HOME PERSON']});
  const extra=await parse('application','EXTRA');
  broker.repo.saveDocument(item.case_id,extra,bytes('application'),'extra.pdf');
  const before=JSON.parse(broker.db.prepare('SELECT record_json FROM documents WHERE id=?').get('EXTRA').record_json);
  let migrations=0;
  if(migrated){
    delete before.sourceHash;
    broker.db.prepare('UPDATE documents SET record_json=? WHERE id=?').run(JSON.stringify(before),'EXTRA');
    const gold=JSON.parse(readFileSync('tests/fixtures/p0-v1/application.gold.json'));
    const changed=makePdf([{lines:gold.pages[0].lines.map(s=>s.replace('2020-06-01','2010-02-02'))}]);
    writeFileSync(broker.repo.documentPath('EXTRA').path,changed);
    const pdf=await nodePdfAdapter.open(new File([changed],'changed.pdf'));
    try{assert.match(await pdf.embeddedText(1),/2010-02-02/);assert.doesNotMatch(await pdf.embeddedText(1),/2020-06-01/);}finally{await pdf.close();}
    migrations=migrateSourceHashBaselines(broker.db,broker.paths.base);
    assert.equal(migrateSourceHashBaselines(broker.db,broker.paths.base),0,'Repeated migration does not create new provenance');
  }
  const stored=JSON.parse(broker.db.prepare('SELECT record_json FROM documents WHERE id=?').get('EXTRA').record_json);
  const loaded=broker.repo.listDocuments(item.case_id).find(r=>r.id==='EXTRA');
  const outcome={migrated,migrations,actualSha:hash(readFileSync(broker.repo.documentPath('EXTRA').path)),persistedSha:stored.sourceHash,
    extractionSha:stored.parsedSources[0].sourceHash??null,pageCacheHash:stored.packagePages[0].sourceHash,
    sourceRevision:stored.parsedSources[0].sourceRevision,active:activeParsedSources(loaded).length>0};
  try{
    const pkg=broker.service.exportCase(item.case_id,{id:'PILOT-BROKER-1',name:'Synthetic Broker'});
    broker.service.validateArchive(pkg.archive);
    const result=auditor.service.importArchive(pkg.archive);
    const restored=auditor.repo.listDocuments(result.case_id).find(r=>r.originalFileName==='extra.pdf');
    outcome.imported=result.imported;
    outcome.importedValue=activeParsedSources(restored)[0]?.data.propertyInsuredSince;
    outcome.formalRows=auditor.db.prepare('SELECT COUNT(*) n FROM imported_packages WHERE package_id=?').get(pkg.manifest.package_id).n;
    outcome.recovery=auditor.db.prepare('SELECT import_status FROM import_recovery WHERE package_id=?').get(pkg.manifest.package_id)?.import_status;
    assert.deepEqual(readFileSync(auditor.repo.documentPath(restored.id).path),readFileSync(broker.repo.documentPath('EXTRA').path));
  }catch(error){outcome.blocker={status:error.status,message:error.message};}
  t.diagnostic(JSON.stringify(outcome));
  if(migrated){
    assert.deepEqual(stored.parsedSources,before.parsedSources,'Migration preserved old extraction without proving its input');
    assert.equal(migrations,0,'Migration cannot assign a new baseline to a prior extraction');
    assert.equal(stored.sourceHash,undefined);
    assert.equal(loaded.staleExtraction,true);
    assert.equal(outcome.active,false);
    assert.equal(outcome.blocker?.status,409);
    assert.match(outcome.blocker?.message??'',/Re-extract the current original/);
    assert.notEqual(outcome.importedValue,'2020-06-01','A migration-computed baseline must not authorize old extracted values');
    assert.equal((await reparseDocument(loaded)).staleExtraction,true,'Reparse must not revive historical OCR');
    assert.equal(documentOcrUi(loaded,'ONLINE').canRegenerate,false);
    const oldPath=broker.repo.documentPath('EXTRA').path;
    const currentBytes=readFileSync(oldPath);
    const record=await analyzePdfPackage({id:'EXTRA-CURRENT',fileName:'extra-current.pdf',mimeType:'application/pdf',
      size:currentBytes.length,documentType:'OTHER',state:'UPLOADED',classification:{documentType:'OTHER',confidence:0,reason:'Synthetic'}},
      new File([currentBytes],'extra-current.pdf',{type:'application/pdf'}),nodePdfAdapter,
      {extract(){throw Error('Native replacement must not use OCR');}},{maxOcrBytes:8000000});
    broker.repo.saveDocument(item.case_id,record,currentBytes,'extra-current.pdf','REPLACE_DOCUMENT','EXTRA');
    const oldRow=broker.db.prepare('SELECT record_json,replaced_by FROM documents WHERE id=?').get('EXTRA');
    assert.equal(oldRow.replaced_by,'EXTRA-CURRENT');
    assert.deepEqual(JSON.parse(oldRow.record_json).parsedSources,stored.parsedSources);
    assert.deepEqual(readFileSync(oldPath),currentBytes);
    const fresh=broker.repo.listDocuments(item.case_id).find(r=>r.id==='EXTRA-CURRENT');
    assert.equal(activeParsedSources(fresh)[0]?.data.propertyInsuredSince,'2010-02-02');
    const pkg=broker.service.exportCase(item.case_id,{id:'PILOT-BROKER-1',name:'Synthetic Broker'});
    const done=auditor.service.importArchive(pkg.archive);
    const imported=auditor.repo.listDocuments(done.case_id).find(r=>r.originalFileName==='extra-current.pdf');
    assert.equal(activeParsedSources(imported)[0]?.data.propertyInsuredSince,'2010-02-02');
  }else{
    assert.equal(outcome.active,true);assert.equal(outcome.importedValue,'2020-06-01');
    assert.equal(outcome.formalRows,1);assert.equal(outcome.recovery,'complete');
  }
});
