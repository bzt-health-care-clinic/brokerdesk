import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {openDatabase} from '../../local-server/database.mjs';
import {resolveDataPaths} from '../../local-server/paths.mjs';
import {LocalRepositories} from '../../local-server/repositories.mjs';
import {SubmissionPilotService} from '../../local-server/submission-service.mjs';
import {acquirePackageOperationLock} from '../../local-server/package-operation-locks.mjs';
import {createBlankHabCase} from '../../lib/case-factories.ts';

export function inboxRecoveryFixture(seed = true) {
  const root = mkdtempSync(join(tmpdir(),'brokerdesk-inbox-recovery-'));
  const paths = resolveDataPaths({BROKERDESK_DATA_DIR:root});
  const db = openDatabase(paths.database),repo = new LocalRepositories(db,paths);
  const pilot = new SubmissionPilotService(db,paths,repo,{reviewedV04:false});
  const ids = {empty:'PKG_READONLY_EMPTY',locked:'PKG_READONLY_LOCKED',inconsistent:'PKG_READONLY_INCONSISTENT'};
  const close = () => {
    if (db.isOpen) db.close();
    if (resolve(paths.base) !== resolve(root)) throw Error('Unexpected synthetic storage root');
    rmSync(root,{recursive:true,force:true});
  };
  if (!seed) return {root,paths,db,repo,pilot,ids,close};
  const item = createBlankHabCase();
  item.policy.client_code='SYNVIEW1';item.policy.company='Pembridge';item.policy.effective_date='2026-10-16';
  item.insured.name='SYNTHETIC HOME PERSON';item.habitational_risk.risk_address='1 Fake Sample Road';
  repo.upsertCase({case:item},'CREATE_CASE');
  for (const [id,type,name] of [['APP','HAB_APPLICATION','application'],['QUOTE','HAB_QUOTE','quote']]) {
    const bytes=readFileSync(new URL('../fixtures/p0-v1/'+name+'.pdf',import.meta.url));
    repo.saveDocument(item.case_id,{id,fileName:name+'.pdf',mimeType:'application/pdf',size:bytes.length,
      documentType:type,classification:{documentType:type,confidence:1,reason:'Synthetic manual fixture'},state:'PARSED',
      logicalDocuments:[{id:id+'S',physicalFileId:id,documentType:type,title:'Synthetic',presenceStatus:'FOUND',
        parseStatus:'PARSED',validationStatus:'VALID',classificationSource:'MANUAL',startPage:1,endPage:1}]},bytes,name+'.pdf');
  }
  repo.saveSignedCase(item.case_id,{...repo.getCase(item.case_id),signed_document_id:'APP',signed_logical_document_id:'APPS'},'SIGNED_VERIFIED');
  repo.saveNamedInsuredComparison(item.case_id,{verified:true,applicationDocumentId:'APP',applicationLogicalDocumentId:'APPS',
    quoteDocumentId:'QUOTE',quoteLogicalDocumentId:'QUOTES',applicationNames:['SYNTHETIC HOME PERSON'],quoteNames:['SYNTHETIC HOME PERSON']});
  const broker={id:'PILOT-BROKER-1',name:'Synthetic Broker'};
  const completed=pilot.exportCase(item.case_id,broker);
  pilot.importArchive(completed.archive,completed.filename);
  ids.completed=completed.manifest.package_id;
  const partial=pilot.exportCase(item.case_id,broker),audit=pilot.auditAs;
  let interrupted=false;
  pilot.auditAs=function(action,...args) {
    if(action==='PACKAGE_IMPORTED')throw Error('synthetic interrupted final write');
    return audit.call(this,action,...args);
  };
  try { pilot.importArchive(partial.archive,partial.filename); }
  catch { interrupted=true; }
  finally { pilot.auditAs=audit; }
  if(!interrupted)throw Error('Synthetic interruption did not occur');
  ids.partial=partial.manifest.package_id;
  const stamp=new Date().toISOString();
  for(const [key,status] of [['empty','pending'],['locked','pending'],['inconsistent','complete']]) {
    db.prepare('INSERT INTO import_recovery VALUES(?,?,?,?,?,?)')
      .run(ids[key],'a'.repeat(64),'AUD_READONLY_'+key.toUpperCase(),status,stamp,stamp);
  }
  acquirePackageOperationLock(db,ids.locked,'IMPORT');
  return {root,paths,db,repo,pilot,ids,sourceCaseId:item.case_id,close};
}
