import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createServer} from 'node:net';
import {spawn,spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {openDatabase} from '../local-server/database.mjs';
import {resolveDataPaths} from '../local-server/paths.mjs';
import {LocalRepositories} from '../local-server/repositories.mjs';
import {createBlankPolicyChangeCase} from '../lib/case-factories.ts';
import {normalizePolicyChangeTransactions as frontend, POLICY_CHANGE_TRANSACTIONS} from '../lib/policy-change.ts';
import {normalizePolicyChangeTransactions as shared} from '../lib/policy-change-transactions.mjs';
import {readBdzip} from '../local-server/bdzip.mjs';
import {buildAuditorWorksheet} from '../lib/auditor-worksheet.ts';
import {evaluateIntakeProfile} from '../lib/intake-profile.ts';
import {SubmissionPilotService} from '../local-server/submission-service.mjs';

function fixture(t,intent,explicit) {
  const root=mkdtempSync(join(tmpdir(),'brokerdesk-l2-transactions-')),paths=resolveDataPaths({BROKERDESK_DATA_DIR:root});
  const db=openDatabase(paths.database),repo=new LocalRepositories(db,paths),f={root,paths,db,repo};
  t.after(async()=>{await f.stopServer?.();if(db.isOpen)db.close();assert.equal(resolve(root),resolve(paths.base));rmSync(root,{recursive:true,force:true});});
  const item=createBlankPolicyChangeCase();item.insured.name='SYNTHETIC TRANSACTION PERSON';item.policy.client_code='SYNL2';item.policy.company='Intact';
  item.policy.policy_number='SYNTHETIC-POLICY';item.policy.effective_date='2026-10-16';
  item.vehicles=[{id:'V-1',vin:'SYNTHETICVIN00001',year:2020,make:'Toyota',model:'Corolla'}];
  item.policy_change.requested_action=intent;item.policy_change.change_effective_date='2026-10-16';
  if(explicit===undefined)delete item.policy_change.transaction_types;else item.policy_change.transaction_types=explicit;
  repo.upsertCase({case:item},'CREATE_CASE');f.id=item.case_id;
  const bytes=readFileSync(new URL('./fixtures/p0-v1/application.pdf',import.meta.url));
  repo.saveDocument(f.id,{id:'CHANGE_FORM',fileName:'synthetic-change.pdf',mimeType:'application/pdf',size:bytes.length,documentType:'POLICY_CHANGE',state:'PARSED',
    classification:{documentType:'POLICY_CHANGE',confidence:1,reason:'Synthetic manual classification'},logicalDocuments:[{id:'CHANGE_SECTION',physicalFileId:'CHANGE_FORM',
      documentType:'POLICY_CHANGE',title:'Synthetic change authorization',presenceStatus:'FOUND',parseStatus:'PARSED',validationStatus:'VALID',classificationSource:'MANUAL',startPage:1,endPage:1}]},bytes,'synthetic-change.pdf');
  repo.saveTransactionAuthorization(f.id,{verified:true,documentId:'CHANGE_FORM',logicalDocumentId:'CHANGE_SECTION'});
  return f;
}
async function serve(f) {
  const reservation=createServer();await new Promise(resolve=>reservation.listen(0,'127.0.0.1',resolve));const port=reservation.address().port;await new Promise(resolve=>reservation.close(resolve));
  // Deliberately no transform-types/loader flags on the actual backend entry.
  const child=spawn(process.execPath,['local-server/server.mjs'],{windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,BROKERDESK_DATA_DIR:f.root,
    BROKERDESK_LOCAL_API_PORT:String(port),BROKERDESK_MODE:'auditor',BROKERDESK_REVIEWED_KEYIN_V04:'0'}});
  child.stdout.resume();let stderr='';child.stderr.on('data',data=>stderr+=data);const closed=new Promise(resolve=>child.once('close',resolve));
  f.stopServer=async()=>{if(child.exitCode===null){if(process.platform==='win32')spawnSync('taskkill',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});else child.kill();}await closed;};
  const url='http://127.0.0.1:'+port;for(let n=0;n<100;n++){if(child.exitCode!==null)throw Error('Plain Node backend exited: '+stderr);try{if((await fetch(url+'/health',{signal:AbortSignal.timeout(300)})).ok)return url;}catch{}await new Promise(resolve=>setTimeout(resolve,50));}throw Error('Synthetic server startup timeout: '+stderr);
}
async function exported(url,f) {
  const response=await fetch(`${url}/cases/${f.id}/bdzip`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({broker:{id:'PILOT-BROKER-1',name:'Synthetic Broker'}})});
  assert.equal(response.status,200,await response.clone().text());
  const archive=Buffer.from(await response.arrayBuffer()),filename=response.headers.get('content-disposition').match(/filename="([^"]+)"/)[1];
  const parts=readBdzip(archive),manifest=JSON.parse(parts.get('manifest.json').toString('utf8'));
  return {archive,filename,manifest};
}
async function imported(url,pkg,filename=pkg.filename) {
  const response=await fetch(url+'/submissions/import?filename='+encodeURIComponent(filename),{method:'POST',headers:{'content-type':'application/zip'},body:pkg.archive});
  assert.equal(response.status,201);return response.json();
}

test('all canonical explicit types retain their values across the frontend re-export and pure shared module',()=>{
  assert.equal(frontend,shared);
  assert.equal(POLICY_CHANGE_TRANSACTIONS.length,25);
  for(const code of POLICY_CHANGE_TRANSACTIONS){assert.deepEqual(frontend('ordinary text',[code]),[code]);assert.deepEqual(shared('ordinary text',[code]),[code]);}
});

test('ordinary inferred intents retain existing frontend precedence including legacy delete text and canonical delete spelling',()=>{
  for(const [text,type] of [['Delete vehicle','DELETE_VEHICLE'],['Remove vehicle','DELETE_VEHICLE'],['DELETE_VEHICLE','DELETE_VEHICLE'],
    ['Add driver','ADD_DRIVER'],['Delete driver','DELETE_DRIVER'],['Driver reassignment','DRIVER_REASSIGNMENT'],['Address change','ADDRESS_CHANGE'],
    ['Annual km change','ANNUAL_KM_CHANGE'],['Payment change','PAYMENT_CHANGE'],['Name change','NAME_CHANGE'],
    ['Vehicle replacement','VEHICLE_SUBSTITUTION'],['Rename a file','OTHER_POLICY_CHANGE'],['Ordinary unspecified request','OTHER_POLICY_CHANGE']]) {
    assert.deepEqual(frontend(text),[type]);assert.deepEqual(shared(text),[type]);
  }
});

test('explicit combined changes deduplicate in caller order and are not rewritten from replacement words',()=>{
  const types=['ADD_VEHICLE','DELETE_VEHICLE','ADD_VEHICLE'],before=[...types];
  assert.deepEqual(shared('Vehicle replacement',types),['ADD_VEHICLE','DELETE_VEHICLE']);assert.deepEqual(types,before);
  assert.deepEqual(shared('ordinary text',['ADDRESS_CHANGE','DELETE_VEHICLE','ADDRESS_CHANGE']),['ADDRESS_CHANGE','DELETE_VEHICLE']);
});

for(const explicit of [undefined,[]])test('plain Node BDZIP roundtrip infers DELETE_VEHICLE with '+(explicit?'empty':'missing')+' explicit types',async t=>{
  const f=fixture(t,'Delete vehicle',explicit),url=await serve(f),pkg=await exported(url,f);
  assert.deepEqual(pkg.manifest.transaction_types,['DELETE_VEHICLE']);assert.equal(pkg.manifest.primary_transaction_type,'DELETE_VEHICLE');assert.match(pkg.filename,/-delete_vehicle\.bdzip$/);
  const result=await imported(url,pkg);assert.equal(result.system,'policy-change');assert(!result.preflight.warnings.some(w=>w.code==='INTAKE_FILENAME_ROUTE_MISMATCH'));
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM inbox_tasks WHERE package_id=?').get(pkg.manifest.package_id).n,1);
});

test('canonical explicit transaction input survives real export, import and matching attachment filename',async t=>{
  const f=fixture(t,'Ordinary policy request',['DELETE_VEHICLE']),url=await serve(f),pkg=await exported(url,f);
  assert.deepEqual(pkg.manifest.transaction_types,['DELETE_VEHICLE']);assert.match(pkg.filename,/-delete_vehicle\.bdzip$/);
  assert.equal((await imported(url,pkg)).system,'policy-change');
});

test('combined transaction order determines the primary filename without collapsing the set on BDZIP roundtrip',async t=>{
  const f=fixture(t,'Ordinary combined change',['ADDRESS_CHANGE','DELETE_VEHICLE','ADDRESS_CHANGE']),url=await serve(f),pkg=await exported(url,f);
  assert.deepEqual(pkg.manifest.transaction_types,['ADDRESS_CHANGE','DELETE_VEHICLE']);assert.equal(pkg.manifest.primary_transaction_type,'ADDRESS_CHANGE');assert.match(pkg.filename,/-address_change\.bdzip$/);
  const result=await imported(url,pkg);assert.equal(result.system,'policy-change');assert.equal(result.imported,true);
});

test('ordinary attachment naming mismatch stays a warning and does not alter verified transaction or queue routing',async t=>{
  const f=fixture(t,'Remove vehicle',[]),url=await serve(f),pkg=await exported(url,f);
  const result=await imported(url,pkg,pkg.filename.replace(/-delete_vehicle\.bdzip$/,'-add_driver.bdzip'));
  assert.equal(result.system,'policy-change');assert(result.preflight.warnings.some(w=>w.code==='INTAKE_FILENAME_ROUTE_MISMATCH'));
  const saved=f.db.prepare('SELECT primary_transaction_type FROM (SELECT json_extract(manifest_json,\'$.primary_transaction_type\') AS primary_transaction_type FROM imported_packages WHERE package_id=?)').get(pkg.manifest.package_id);
  assert.equal(saved.primary_transaction_type,'DELETE_VEHICLE');
  const inbox=await(await fetch(url+'/inbox?system=policy-change')).json();assert.equal(inbox.length,1);assert(inbox[0].warnings.some(w=>w.code==='INTAKE_FILENAME_ROUTE_MISMATCH'));
});

for (const order of [['VEHICLE_SUBSTITUTION','ADD_DRIVER'], ['ADD_DRIVER','VEHICLE_SUBSTITUTION']]) {
  for (const unresolvedDriver of [false,true]) test('substitution and driver addition remain separately visible: '+order.join(' then ')+(unresolvedDriver?' (driver evidence not extracted)':''), t => {
    const f=fixture(t,'Replace vehicle and add driver',order);
    const item=f.repo.getCase(f.id);
    const vin=item.vehicles[0].vin, driver='SYNTHETIC ADDED DRIVER';
    item.vehicles[0].ownership={received:true,vin};
    item.vehicles[0].purchase_condition='New';
    item.vehicles[0].lienholder={name:'Synthetic Lender',address:''};
    item.drivers=[{id:'D-2',name:driver}];
    const actions={
      VEHICLE_SUBSTITUTION:{type:'VEHICLE_SUBSTITUTION',subject_id:'V-1',new_value:vin},
      ADD_DRIVER:{type:'ADD_DRIVER',subject_id:'D-2',subject_name:driver,new_value:driver},
    };
    item.policy_change.requested_changes=order.map(type=>actions[type]);
    f.repo.upsertCase({case:item},'UPDATE_CASE');
    const preflight=()=>evaluateIntakeProfile(f.repo.getCase(f.id),f.repo.listDocuments(f.id));
    assert(preflight().blockers.some(b=>b.code==='INTAKE_CHANGE_OWNERSHIP'));
    const bytes=readFileSync(new URL('./fixtures/p0-v1/application.pdf',import.meta.url));
    for(const [id,type,subjectType,subjectId,data] of [
      ['NEW_OWN','OWNERSHIP','VEHICLE','V-1',{vin}],
      ['NEW_MVR','MVR','DRIVER','D-2',unresolvedDriver?{}:{driverName:driver}],
    ]) {
      const section=id+'_SEC',name=id+'.pdf';
      f.repo.saveDocument(f.id,{id,fileName:name,mimeType:'application/pdf',size:bytes.length,documentType:type,state:'PARSED',
        classification:{documentType:type,confidence:1,reason:'Synthetic'},
        logicalDocuments:[{id:section,physicalFileId:id,documentType:type,title:id,presenceStatus:'FOUND',parseStatus:'PARSED',
          validationStatus:'VALID',classificationSource:'MANUAL',subjectType,subjectId,startPage:1,endPage:1}]},bytes,name);
      const doc=f.repo.getDocument(id);
      const record=f.repo.listDocuments(f.id).find(record=>record.id===doc.id);
      f.repo.updateDocument(id,{...record,parsedSources:[{documentId:id,logicalDocumentId:section,documentType:type,
        parsedAt:new Date().toISOString(),confidence:1,data,warnings:[],fieldEvidence:{}}]});
    }
    assert.deepEqual(preflight().blockers,[]);
    const pilot=new SubmissionPilotService(f.db,f.paths,f.repo,{allowedBrokerIds:'PILOT-BROKER-1'});
    const pkg=pilot.exportCase(f.id,{id:'PILOT-BROKER-1',name:'Synthetic Broker'});
    assert.deepEqual(pkg.manifest.transaction_types,order);
    const oppositeName=pkg.filename.replace(new RegExp(order[0].toLowerCase()+'\\.bdzip$'),order[1].toLowerCase()+'.bdzip');
    assert.notEqual(oppositeName,pkg.filename);
    const result=pilot.importArchive(pkg.archive,oppositeName);
    assert.equal(result.system,'policy-change');
    assert(result.preflight.warnings.some(w=>w.code==='INTAKE_FILENAME_ROUTE_MISMATCH'));
    assert.deepEqual(result.preflight.warnings.slice(0,2).map(w=>w.code),
      ['INTAKE_LESSOR_LIENHOLDER_REVIEW','INTAKE_OPCF43_AVAILABLE_REVIEW']);
    const received=f.repo.getCase(result.case_id);
    assert(!received.coverage.endorsements.includes('OPCF 43'));
    assert.deepEqual(received.policy_change.transaction_types,order);
    assert.deepEqual(received.policy_change.requested_changes.map(x=>x.type),order);
    const records=f.repo.listDocuments(result.case_id);
    assert(records.some(record=>record.logicalDocuments.some(section=>section.documentType==='OWNERSHIP'&&section.subjectId==='V-1')));
    assert(records.some(record=>record.logicalDocuments.some(section=>section.documentType==='MVR'&&section.subjectId==='D-2')));
    const worksheet=buildAuditorWorksheet(received,records);
    const rows=worksheet.sections.find(section=>section.id==='requested-changes').rows;
    assert.deepEqual(rows.filter(row=>/^transaction-\d+-type$/.test(row.id)).map(row=>row.value),order);
    const inbox=pilot.listInbox('policy-change');
    assert.equal(inbox.find(row=>row.case_id===result.case_id)?.status,'pending');
    if (unresolvedDriver) {
      pilot.updateTask(result.package_id,'AUDITOR-1','claim');
      assert.equal(pilot.updateTask(result.package_id,'AUDITOR-1','complete').status,'completed');
      const reopened=buildAuditorWorksheet(f.repo.getCase(result.case_id),f.repo.listDocuments(result.case_id));
      const driverRows=reopened.sections.flatMap(section=>section.rows).filter(row=>row.value===driver);
      assert(driverRows.some(row=>row.status==='case-only'||row.status==='missing'));
      assert.deepEqual(reopened,worksheet);
    }
  });
}

test('shared normalizer loads under bare Node without any TypeScript transform or loader',()=>{
  const module=pathToFileURL(resolve('lib/policy-change-transactions.mjs')).href;
  const result=spawnSync(process.execPath,['--input-type=module','-e',`import {normalizePolicyChangeTransactions as n} from ${JSON.stringify(module)};process.stdout.write(JSON.stringify(n('Delete vehicle')));`],{windowsHide:true,encoding:'utf8',timeout:10000});
  assert.ifError(result.error);assert.equal(result.status,0,result.stderr);assert.deepEqual(JSON.parse(result.stdout),['DELETE_VEHICLE']);
});
