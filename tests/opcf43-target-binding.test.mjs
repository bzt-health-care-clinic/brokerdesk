import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {spawn,spawnSync} from 'node:child_process';
import {createServer} from 'node:net';
import {openDatabase} from '../local-server/database.mjs';
import {resolveDataPaths} from '../local-server/paths.mjs';
import {LocalRepositories} from '../local-server/repositories.mjs';
import {createBlankPolicyChangeCase} from '../lib/case-factories.ts';
import {runPolicyChangeRules} from '../lib/policy-change.ts';
import {checkOpcfSupport,opcf43UsedVehicleStops,opcf43ConditionNotices} from '../lib/intake-support-evidence.ts';

function fixture(t,single=false) {
  const root=mkdtempSync(join(tmpdir(),'brokerdesk-l1-opcf43-')),paths=resolveDataPaths({BROKERDESK_DATA_DIR:root});
  const db=openDatabase(paths.database),repo=new LocalRepositories(db,paths);
  const item=createBlankPolicyChangeCase();item.insured.name='SYNTHETIC OPCF PERSON';
  item.policy.company='Intact';item.policy.client_code='SYN43';item.coverage.endorsements=['OPCF 43'];
  item.policy_change.change_effective_date='2026-12-01';
  item.policy_change.transaction_types=['ENDORSEMENT_CHANGE'];item.policy_change.requested_action='Endorsement Change';
  item.vehicles=[{id:'V-1',vin:'SYNTHETICVIN00001'},{id:'V-2',vin:'SYNTHETICVIN00002'}];
  if(single)item.vehicles=item.vehicles.slice(0,1);
  repo.upsertCase({case:item},'CREATE_CASE');
  const f={root,paths,db,repo,id:item.case_id};
  t.after(async()=>{await f.stopServer?.();if(db.isOpen)db.close();assert.equal(resolve(paths.base),resolve(root));rmSync(root,{recursive:true,force:true});});
  return f;
}
function doc(f,id,type,vehicle) {
  // Existing benign synthetic PDF; this tests explicit manual registration,
  // not OCR/VIN extraction or an underwriting decision from PDF content.
  const bytes=readFileSync(new URL('./fixtures/p0-v1/application.pdf',import.meta.url));
  f.repo.saveDocument(f.id,{id,fileName:id+'.pdf',mimeType:'application/pdf',size:bytes.length,documentType:type,state:'PARSED',
    classification:{documentType:type,confidence:1,reason:'Synthetic manual classification'},logicalDocuments:[{
      id:id+'SEC',physicalFileId:id,documentType:type,title:'Synthetic manual evidence',presenceStatus:'FOUND',parseStatus:'PARSED',
      validationStatus:'VALID',classificationSource:'MANUAL',subjectType:'VEHICLE',subjectId:vehicle,startPage:1,endPage:1}]},bytes,id+'.pdf');
}
const proof=(vehicle,id)=>({action:'verify',confirmed:true,purpose:'OPCF43',code:'43',subjectKey:vehicle,documentId:id,logicalDocumentId:id+'SEC'});
const current=f=>f.repo.getCase(f.id);
function rows(f){return JSON.stringify(f.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
  .map(({name})=>[name,f.db.prepare('SELECT * FROM "'+name.replaceAll('"','""')+'"').all().sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)))]));}
function files(f){const all=[];function visit(path){for(const entry of readdirSync(path,{withFileTypes:true})){const child=join(path,entry.name);if(entry.isDirectory())visit(child);else all.push([child,createHash('sha256').update(readFileSync(child)).digest('hex')]);}}for(const path of [f.paths.documents,f.paths.packages,f.paths.temp])visit(path);return JSON.stringify(all.sort());}
async function serve(f) {
  const reservation=createServer();await new Promise(resolve=>reservation.listen(0,'127.0.0.1',resolve));const port=reservation.address().port;await new Promise(resolve=>reservation.close(resolve));
  const child=spawn(process.execPath,['local-server/server.mjs'],{windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,
    BROKERDESK_DATA_DIR:f.root,BROKERDESK_LOCAL_API_PORT:String(port),BROKERDESK_MODE:'auditor',BROKERDESK_REVIEWED_KEYIN_V04:'0'}});
  child.stdout.resume();let errors='';child.stderr.on('data',data=>errors+=data);const closed=new Promise(resolve=>child.once('close',resolve));
  f.stopServer=async()=>{if(child.exitCode===null){if(process.platform==='win32')spawnSync('taskkill',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});else child.kill();}await closed;};
  const url='http://127.0.0.1:'+port;for(let n=0;n<100;n++){if(child.exitCode!==null)throw Error(errors);try{if((await fetch(url+'/health',{signal:AbortSignal.timeout(300)})).ok)return url;}catch{}await new Promise(resolve=>setTimeout(resolve,50));}throw Error('Synthetic server startup timed out: '+errors);
}
function post(url,f,suffix,body){return fetch(`${url}/cases/${f.id}/${suffix}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});}

for(const type of ['BILL_OF_SALE'])test(type+' formal save refuses another vehicle and accepts the saved target',async t=>{
  const f=fixture(t);doc(f,'OTHER',type,'V-1');doc(f,'TARGET',type,'V-2');const url=await serve(f);
  assert.equal((await post(url,f,'opcf43-vehicle-target',{vehicleKey:'v-2',verified:true})).status,200);
  const before=rows(f),beforeFiles=files(f),wrong=await post(url,f,'intake-proof',proof('V-1','OTHER'));
  assert.equal(wrong.status,409);assert.match((await wrong.json()).error,/must match the saved target vehicle/);
  assert.equal(rows(f),before);assert.equal(files(f),beforeFiles);
  const correct=await post(url,f,'intake-proof',proof('v-2','TARGET'));assert.equal(correct.status,200);
  const saved=await correct.json(),binding=saved.intake_support_evidence[0];
  assert.equal(binding.subject_key,'V-2');assert.equal(binding.document_type,type);assert(f.repo.intakeProofStillValid(saved,binding));
  assert(!checkOpcfSupport(saved,f.repo.listDocuments(f.id)).some(issue=>issue.code.startsWith('INTAKE_OPCF43_')));
});

test('changing the saved target revalidates and removes old OPCF43 proof without deleting files',async t=>{
  const f=fixture(t);doc(f,'BOS_V2','BILL_OF_SALE','V-2');doc(f,'BOS_V1','BILL_OF_SALE','V-1');const url=await serve(f);
  await post(url,f,'opcf43-vehicle-target',{vehicleKey:'V-2',verified:true});
  assert.equal((await post(url,f,'intake-proof',proof('V-2','BOS_V2'))).status,200);
  const old=current(f).intake_support_evidence[0],beforeFiles=files(f);
  const changed=await post(url,f,'opcf43-vehicle-target',{vehicleKey:'V-1',verified:true});assert.equal(changed.status,200);
  const item=await changed.json();assert.equal(item.intake_opcf43_vehicle_target.vehicle_key,'V-1');
  assert.equal(item.intake_support_evidence.length,0);assert.equal(f.repo.intakeProofStillValid(item,old),false);
  assert(checkOpcfSupport(item,f.repo.listDocuments(f.id)).some(issue=>issue.code==='INTAKE_OPCF43_PROOF'&&issue.vehicle_id==='V-1'));
  assert.equal(files(f),beforeFiles);assert.equal((await post(url,f,'intake-proof',proof('V-2','BOS_V2'))).status,409);
  assert.equal((await post(url,f,'intake-proof',proof('V-1','BOS_V1'))).status,200);
  assert.equal(current(f).intake_support_evidence[0].subject_key,'V-1');
  assert(f.db.prepare("SELECT count(*) AS n FROM audit_events WHERE action='INTAKE_PROOF_REVOKED' AND json_extract(details_json,'$.reason')='opcf43-target-changed'").get().n>=1);
});

test('revoking a policy-level target invalidates its prior proof and requires a target before saving again',t=>{
  const f=fixture(t);doc(f,'BOS','BILL_OF_SALE','V-2');f.repo.saveIntakeOpcf43Target(f.id,{vehicleKey:'V-2',verified:true});
  const saved=f.repo.saveIntakeProof(f.id,proof('V-2','BOS')),old=saved.intake_support_evidence[0],beforeFiles=files(f);
  const revoked=f.repo.saveIntakeOpcf43Target(f.id,{verified:false});
  assert.equal(revoked.intake_opcf43_vehicle_target,undefined);assert.equal(revoked.intake_support_evidence.length,0);
  assert.equal(f.repo.intakeProofStillValid(revoked,old),false);
  assert.throws(()=>f.repo.saveIntakeProof(f.id,proof('V-2','BOS')),/Save the selected OPCF 43 vehicle/);
  assert.equal(files(f),beforeFiles);
});

test('ordinary VIN edit uses the same revalidation rule and invalidates target and prior proof',t=>{
  const f=fixture(t);doc(f,'BOS','BILL_OF_SALE','V-2');f.repo.saveIntakeOpcf43Target(f.id,{vehicleKey:'V-2',verified:true});
  const saved=f.repo.saveIntakeProof(f.id,proof('V-2','BOS')),old=saved.intake_support_evidence[0];
  f.repo.upsertCase({case:{...saved,vehicles:saved.vehicles.map(vehicle=>vehicle.id==='V-2'?{...vehicle,vin:'SYNTHETICVIN00003'}:vehicle)}});
  const item=current(f);assert.equal(item.intake_opcf43_vehicle_target,undefined);assert.equal(item.intake_support_evidence.length,0);
  assert.equal(f.repo.intakeProofStillValid(item,old),false);
});

test('single-vehicle OPCF43 retains its existing direct evidence path',t=>{
  const f=fixture(t,true);doc(f,'BOS','BILL_OF_SALE','V-1');const saved=f.repo.saveIntakeProof(f.id,proof('V-1','BOS'));
  assert.equal(saved.intake_opcf43_vehicle_target,undefined);assert(f.repo.intakeProofStillValid(saved,saved.intake_support_evidence[0]));
  assert.equal(checkOpcfSupport(saved,f.repo.listDocuments(f.id)).length,0);
});

test('a matching lease does not request OPCF43 or change a lessor transaction', t => {
  const f = fixture(t);
  const item = current(f);
  item.coverage.endorsements = [];
  item.policy_change.transaction_types = ['LESSOR_CHANGE'];
  item.policy_change.requested_action = 'Lessor change';
  f.repo.upsertCase({ case: item });
  doc(f, 'MATCHING_LEASE', 'LEASE_DOCUMENT', 'V-2');
  const saved = current(f);
  assert.equal(f.repo.listDocuments(f.id)[0].logicalDocuments[0].subjectId, 'V-2');
  assert.deepEqual(saved.coverage.endorsements, []);
  assert.deepEqual(saved.policy_change.transaction_types, ['LESSOR_CHANGE']);
  assert.equal(saved.policy_change.requested_action, 'Lessor change');
  assert.equal(saved.intake_opcf43_vehicle_target, undefined);
  assert(!saved.intake_support_evidence?.some(proof => proof.purpose === 'OPCF43'));
  assert(!checkOpcfSupport(saved, f.repo.listDocuments(f.id)).some(issue => issue.code.startsWith('INTAKE_OPCF43_')));
});

test('Lease and Ownership cannot substitute for the selected target Bill of Sale',async t=>{
  const f=fixture(t);doc(f,'LEASE','LEASE_DOCUMENT','V-2');doc(f,'OWN','OWNERSHIP','V-2');const url=await serve(f);await post(url,f,'opcf43-vehicle-target',{vehicleKey:'V-2',verified:true});
  for(const id of ['LEASE','OWN']){const before=rows(f),beforeFiles=files(f),response=await post(url,f,'intake-proof',proof('V-2',id));assert.equal(response.status,409);assert.equal(rows(f),before);assert.equal(files(f),beforeFiles);}
  assert(checkOpcfSupport(current(f),f.repo.listDocuments(f.id)).some(issue=>issue.code==='INTAKE_OPCF43_PROOF'&&/Bill of Sale/.test(issue.message)));
});
test('BOS association is checked before verification, not inferred from the requested subject',async t=>{
  const f=fixture(t);doc(f,'OTHER','BILL_OF_SALE','V-1');doc(f,'UNASSIGNED','BILL_OF_SALE',undefined);doc(f,'MATCH','BILL_OF_SALE','V-2');const url=await serve(f);await post(url,f,'opcf43-vehicle-target',{vehicleKey:'V-2',verified:true});
  for(const id of ['OTHER','UNASSIGNED']){const response=await post(url,f,'intake-proof',proof('V-2',id));assert.equal(response.status,409);assert.match((await response.json()).error,/explicitly associated/);assert.equal(current(f).intake_support_evidence?.length??0,0);}
  const response=await post(url,f,'intake-proof',proof('V-2','MATCH'));assert.equal(response.status,200);const item=await response.json();assert.equal(item.intake_support_evidence[0].vehicle_vin,'SYNTHETICVIN00002');assert.equal(checkOpcfSupport(item,f.repo.listDocuments(f.id)).length,0);
  const old=item.intake_support_evidence[0];f.repo.upsertCase({case:{...item,vehicles:item.vehicles.map(vehicle=>vehicle.id==='V-2'?{...vehicle,vin:'SYNTHETICVIN00003'}:vehicle)}});assert.equal(f.repo.intakeProofStillValid(current(f),old),false);assert(f.repo.documentPath('MATCH'));
});
test('per-vehicle selection by current unique VIN uses that vehicle BOS; duplicate VIN never verifies',t=>{
  const f=fixture(t);let item=current(f);item.coverage.endorsements=[];item.policy_change.endorsement_changes=[{endorsement:'OPCF 43',action:'ADD',new_status:'REQUESTED',vehicle:'SYNTHETICVIN00002'}];f.repo.upsertCase({case:item});doc(f,'BOS','BILL_OF_SALE','V-2');
  const saved=f.repo.saveIntakeProof(f.id,proof('SYNTHETICVIN00002','BOS'));assert.equal(saved.intake_support_evidence[0].subject_key,'V-2');assert.equal(checkOpcfSupport(saved,f.repo.listDocuments(f.id)).length,0);
  item=current(f);item.vehicles[0].vin=item.vehicles[1].vin;f.repo.upsertCase({case:item});assert(checkOpcfSupport(current(f),f.repo.listDocuments(f.id)).some(issue=>issue.code==='INTAKE_OPCF43_VEHICLE'));
});
test('BOS confirmation does not establish unknown factory-new status or create a USED stop',t=>{
  const f=fixture(t,true);let item=current(f);item.coverage.endorsements=[];item.policy_change.endorsement_changes=[{endorsement:'OPCF 43',action:'ADD',vehicle:'V-1'}];f.repo.upsertCase({case:item});doc(f,'BOS','BILL_OF_SALE','V-1');const saved=f.repo.saveIntakeProof(f.id,proof('V-1','BOS'));
  assert.equal(checkOpcfSupport(saved,f.repo.listDocuments(f.id)).length,0);assert.equal(saved.vehicles[0].purchase_condition,undefined);assert.equal(opcf43UsedVehicleStops(saved).length,0);assert.equal(opcf43ConditionNotices(saved).length,1);
});
const putCase=(url,f,item)=>fetch(url+'/cases/'+f.id,{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({case:item})});
test('actual current USED addition is ERROR on HTTP Ready/Keyed, but draft and keyed history remain editable',async t=>{
  const f=fixture(t,true);let item=current(f);item.coverage.endorsements=[];item.vehicles[0].purchase_condition='Used';item.policy_change.endorsement_changes=[{endorsement:'OPCF 43',action:'ADD',new_status:'REQUESTED',vehicle:'SYNTHETICVIN00001'}];f.repo.upsertCase({case:item});const url=await serve(f);
  for(const status of ['ready_to_key_in','keyed']){const response=await putCase(url,f,{...current(f),status});assert.equal(response.status,409);assert.match((await response.json()).error,/ERROR \/ STOP.*USED/);assert.notEqual(current(f).status,status);}
  assert.equal((await putCase(url,f,{...current(f),label:'SYNTHETIC DRAFT CORRECTION'})).status,200);assert.equal(current(f).coverage.endorsements.length,0);assert.equal(current(f).policy_change.endorsement_changes.length,1);
  item=current(f);item.vehicles[0].purchase_condition='New';f.repo.upsertCase({case:item});f.repo.upsertCase({case:{...current(f),status:'keyed'}});
  const response=await putCase(url,f,{...current(f),vehicles:current(f).vehicles.map(vehicle=>({...vehicle,purchase_condition:'Used'}))});assert.equal(response.status,200);assert.equal(current(f).status,'keyed');assert.equal(opcf43UsedVehicleStops(current(f)).length,1);
  f.repo.upsertCase({case:{...current(f),status:'incomplete'}});assert.equal((await putCase(url,f,{...current(f),status:'keyed'})).status,409);
});
for(const scenario of ['unknown','new-to-insured','offer-only','declined','removed','different-vin','retired-reused-id','unrelated-policy','condition-source-conflict'])test('USED hard STOP does not expand to '+scenario,t=>{
  const f=fixture(t,true);let item=current(f);item.coverage.endorsements=[];item.vehicles[0].purchase_condition='Used';item.policy_change.endorsement_changes=[{endorsement:'OPCF 43',action:'ADD',new_status:'REQUESTED',vehicle:'SYNTHETICVIN00001'}];
  if(scenario==='condition-source-conflict')item.field_sources=[{field:'purchaseCondition',subjectId:'V-1',status:'conflict',values:[],resolved_value:null}];
  if(scenario==='unknown')item.vehicles[0].purchase_condition=undefined;
  if(scenario==='new-to-insured')item.vehicles[0].purchase_condition='New to insured';
  if(scenario==='offer-only'){item.policy_change.endorsement_changes=[];item.vehicles[0].purchase_condition='New';item.policy_change.transaction_types=['ADD_VEHICLE'];item.policy_change.requested_changes=[{type:'ADD_VEHICLE',subject_id:'V-1',new_value:'SYNTHETICVIN00001'}];}
  if(scenario==='declined')item.policy_change.endorsement_changes[0].new_status='DECLINED';
  if(scenario==='removed')item.policy_change.endorsement_changes[0].action='REMOVE';
  if(scenario==='different-vin')item.policy_change.endorsement_changes[0].vehicle='SYNTHETICVIN00009';
  if(scenario==='retired-reused-id'){item.policy_change.endorsement_changes[0].vehicle='V-1';item.policy_change.transaction_types=['VEHICLE_SUBSTITUTION'];item.policy_change.requested_changes=[{type:'VEHICLE_SUBSTITUTION',subject_id:'V-1',previous_value:'SYNTHETICVIN00009',new_value:'SYNTHETICVIN00001'}];}
  if(scenario==='unrelated-policy'){item.coverage.endorsements=['OPCF 43'];item.policy_change.endorsement_changes=[];item.policy_change.transaction_types=['ANNUAL_KM_CHANGE'];}
  f.repo.upsertCase({case:item});
  assert.equal(opcf43UsedVehicleStops(current(f)).length,0);
  const needsOwnership = scenario === 'offer-only' || scenario === 'retired-reused-id';
  if (needsOwnership) assert.deepEqual(runPolicyChangeRules(current(f)).filter(rule=>rule.severity==='high').map(rule=>rule.code), ['OWNERSHIP_MISSING']);
  for (const status of ['ready_to_key_in','keyed']) {
    const transition = () => f.repo.upsertCase({case:{...current(f),status}});
    if (needsOwnership) {
      assert.throws(transition, error => error.status === 409 && /policy change still has a blocker/.test(error.message));
      assert.notEqual(current(f).status,status);
    } else assert.equal(transition().status,status);
  }
  if(scenario==='offer-only')assert.equal(checkOpcfSupport(current(f),f.repo.listDocuments(f.id)).length,0);
});
test('USED current replacement VIN stops without borrowing an old VIN or modifying Ownership',t=>{
  const f=fixture(t,true);let item=current(f);item.coverage.endorsements=[];item.vehicles[0].purchase_condition='Used';item.vehicles[0].ownership={received:true,vin:'SYNTHETICVIN00009'};item.policy_change.transaction_types=['VEHICLE_SUBSTITUTION'];item.policy_change.requested_changes=[{type:'VEHICLE_SUBSTITUTION',subject_id:'V-1',previous_value:'SYNTHETICVIN00009',new_value:'SYNTHETICVIN00001'}];item.policy_change.endorsement_changes=[{endorsement:'OPCF 43',action:'ADD',vehicle:'SYNTHETICVIN00009'}];f.repo.upsertCase({case:item});assert.equal(opcf43UsedVehicleStops(current(f)).length,0);
  item=current(f);item.policy_change.endorsement_changes.push({endorsement:'OPCF 43',action:'ADD',vehicle:'SYNTHETICVIN00001'});f.repo.upsertCase({case:item});const before=structuredClone(current(f));assert.equal(opcf43UsedVehicleStops(current(f)).length,1);assert.throws(()=>f.repo.upsertCase({case:{...current(f),status:'ready_to_key_in'}}),/ERROR \/ STOP/);assert.deepEqual(current(f),before);assert.equal(current(f).vehicles[0].ownership.vin,'SYNTHETICVIN00009');
});

test('USED-only Key-in STOP is not a new submission/import gate when ordinary source checks pass',async t=>{
 const {syntheticOpcf43Auto}=await import('./helpers/opcf43-bos.mjs');const {SubmissionPilotService}=await import('../local-server/submission-service.mjs');const {evaluateIntakeProfile}=await import('../lib/intake-profile.ts');
 const f=syntheticOpcf43Auto();t.after(()=>f.close());const item=f.repo.getCase(f.id),records=f.repo.listDocuments(f.id);assert.equal(opcf43UsedVehicleStops(item).length,1);const profile=evaluateIntakeProfile(item,records);assert.equal(profile.passed,true,JSON.stringify(profile.blockers));
 const pilot=new SubmissionPilotService(f.db,f.paths,f.repo,{reviewedV04:false}),sent=pilot.exportCase(f.id,{id:'PILOT-BROKER-1',name:'Synthetic Broker'}),imported=pilot.importArchive(sent.archive,sent.filename);assert.equal(imported.imported,true);const loaded=f.repo.getCase(imported.case_id);assert.equal(loaded.status,'in_review');assert.equal(opcf43UsedVehicleStops(loaded).length,1);assert.equal(checkOpcfSupport(loaded,f.repo.listDocuments(imported.case_id)).length,0);assert.throws(()=>f.repo.upsertCase({case:{...loaded,status:'ready_to_key_in'}}),/ERROR \/ STOP/);
});
for(const condition of ['New',undefined])test('BOS missing on '+String(condition)+' remains unverified notice, not the USED state STOP',async t=>{
 const {syntheticOpcf43Auto}=await import('./helpers/opcf43-bos.mjs');const {reviewUploadedDocuments}=await import('../lib/document-underwriting.ts');const f=syntheticOpcf43Auto({condition:condition??'',bos:false});t.after(()=>f.close());const item=f.repo.getCase(f.id),review=reviewUploadedDocuments(item,f.repo.listDocuments(f.id));assert.equal(opcf43UsedVehicleStops(item).length,0);assert(review.alerts.some(alert=>alert.id.startsWith('opcf43-keyin-INTAKE_OPCF43_PROOF')&&alert.severity==='medium'));assert(!review.alerts.some(alert=>alert.id.startsWith('opcf43-keyin-')&&alert.severity==='high'));
 for(const status of ['ready_to_key_in','keyed'])assert.equal(f.repo.upsertCase({case:{...f.repo.getCase(f.id),status}}).status,status);
});

test('BOS current parsed VIN mismatch cannot be overridden by a vehicle section label',async t=>{
 const {sectionRevision,activeParsedSources}=await import('../lib/active-evidence.ts');const f=fixture(t);doc(f,'BOS','BILL_OF_SALE','V-2');f.repo.saveIntakeOpcf43Target(f.id,{vehicleKey:'V-2',verified:true});const record=f.repo.listDocuments(f.id).find(row=>row.id==='BOS'),section=record.logicalDocuments[0];
 const update=vin=>f.repo.updateDocument('BOS',{...record,parsedSources:[{documentId:'BOS',logicalDocumentId:section.id,documentType:'BILL_OF_SALE',sourceRevision:sectionRevision(section),parsedAt:new Date().toISOString(),confidence:1,data:{vin},warnings:[],fieldEvidence:{}}]});
 update('SYNTHETICVIN00001');assert.equal(activeParsedSources(f.repo.listDocuments(f.id).find(row=>row.id==='BOS')).length,1);assert.throws(()=>f.repo.saveIntakeProof(f.id,proof('V-2','BOS')),/explicitly associated/);assert.equal(current(f).intake_support_evidence?.length??0,0);
 update('SYNTHETICVIN00002');const saved=f.repo.saveIntakeProof(f.id,proof('V-2','BOS'));assert.equal(checkOpcfSupport(saved,f.repo.listDocuments(f.id)).length,0);
 const legacy={...saved.intake_support_evidence[0]};delete legacy.vehicle_vin;assert.equal(f.repo.intakeProofStillValid(saved,legacy),false,'legacy receipt without a current VIN snapshot stays unverified');
});

test('USED addition recognizes the same ordinary OPCF43 label formats as existing selection logic',t=>{
 const f=fixture(t,true);let item=current(f);item.coverage.endorsements=[];item.vehicles[0].purchase_condition='Used';
 for(const endorsement of ['OPCF 43','opcf43','OPCF-43','OPCF\u201143','43']){item.policy_change.endorsement_changes=[{endorsement,action:'ADD',new_status:'REQUESTED',vehicle:'SYNTHETICVIN00001'}];f.repo.upsertCase({case:item});assert.equal(opcf43UsedVehicleStops(current(f)).length,1,endorsement);}
});

test('historical Keyed survives transfer but the imported case still has the current USED hold',async t=>{
 const {syntheticOpcf43Auto}=await import('./helpers/opcf43-bos.mjs');
 const {SubmissionPilotService}=await import('../local-server/submission-service.mjs');
 const f=syntheticOpcf43Auto({condition:'New'});t.after(()=>f.close());
 const read=()=>f.repo.getCase(f.id);
 f.repo.upsertCase({case:{...read(),status:'keyed'}});
 const historical=read();
 f.repo.upsertCase({case:{...historical,vehicles:historical.vehicles.map(v=>({...v,purchase_condition:'Used'}))}});
 assert.equal(read().status,'keyed');
 assert.equal(opcf43UsedVehicleStops(read()).length,1);
 const pilot=new SubmissionPilotService(f.db,f.paths,f.repo,{reviewedV04:false});
 const sent=pilot.exportCase(f.id,{id:'PILOT-BROKER-1',name:'Synthetic Broker'});
 const result=pilot.importArchive(sent.archive,sent.filename);
 assert.equal(result.imported,true);assert.notEqual(result.case_id,f.id);
 const imported=f.repo.getCase(result.case_id);
 assert.equal(imported.status,'in_review');
 assert.equal(opcf43UsedVehicleStops(imported).length,1);
 for(const status of ['ready_to_key_in','keyed']){
  assert.throws(()=>f.repo.upsertCase({case:{...imported,status}}),/ERROR \/ STOP.*USED/);
 }
 assert.equal(f.repo.getCase(result.case_id).status,'in_review');
 assert.equal(read().status,'keyed');
});
