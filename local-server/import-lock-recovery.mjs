import {createHash} from 'node:crypto';
import {safeId} from './paths.mjs';
import {recoveryRegistrationVersion} from './recovery-registration-version.mjs';
import {probeLockOwner,validLockOwner} from './lock-owner-process.mjs';
const fail=(code,message='Lock recovery is not authorized. Refresh Inbox and inspect the current record.')=>Object.assign(new Error(message),{status:409,code});
function snapshot(pilot,packageId){
 const db=pilot.db;
 if(!db.isOpen||db.isTransaction!==false)throw fail('LOCK_RECOVERY_DATABASE_NOT_IDLE');
 const lock=db.prepare(`SELECT l.package_id,l.owner_token,l.operation,l.acquired_at,o.identity_json
  FROM package_operation_locks l LEFT JOIN package_operation_lock_owners o ON o.owner_token=l.owner_token WHERE l.package_id=?`).get(packageId);
 const registration=db.prepare('SELECT * FROM import_recovery WHERE package_id=?').get(packageId);
 if(!lock||registration?.import_status!=='pending')throw fail('LOCK_RECOVERY_NOT_PENDING');
 const observation=pilot.inspectPackageRecovery(packageId);
 if(observation.formal_or_inbox_conflict!==false||!['PENDING_EMPTY','PENDING_PARTIAL'].includes(observation.evidence_status))throw fail('LOCK_RECOVERY_STATE_UNCERTAIN');
 const registrationVersion=recoveryRegistrationVersion(registration);
 if(!registrationVersion)throw fail('LOCK_RECOVERY_REGISTRATION_UNKNOWN');
 let identity;try{identity=JSON.parse(lock.identity_json);}catch{}
 const version=createHash('sha256').update(JSON.stringify(['local-lock-recovery-v1',lock.package_id,lock.owner_token,lock.operation,lock.acquired_at,lock.identity_json,registrationVersion])).digest('hex');
 return {lock,registration,identity,version};
}
// Probe dependency is internal-only for ordinary deterministic race tests. The HTTP
// route constructs the default service and never accepts identity/proof from a package/client.
export function createImportLockRecovery(pilot,{probe=probeLockOwner}={}){
 function read(packageId){pilot.assertAuditor(pilot.pilotAuditor);return snapshot(pilot,safeId(packageId));}
 function observed(current){return validLockOwner(current.identity)?probe(pilot.db,current.identity):{state:'UNKNOWN',reason:'LEGACY_OR_UNVERIFIED_OWNER'};}
 function preview(packageId){const current=read(packageId),owner=observed(current);return{package_id:packageId,owner_state:owner.state,reason:owner.reason,confirmation_version:owner.state==='TERMINATED'?current.version:null,execution_authorized:false};}
 function recover(packageId,confirmation){
  if(confirmation?.confirmed!==true||typeof confirmation.expected_confirmation_version!=='string'||!/^[a-f0-9]{64}$/.test(confirmation.expected_confirmation_version))throw fail('LOCK_RECOVERY_CONFIRMATION_REQUIRED');
  const current=read(packageId);
  if(current.version!==confirmation.expected_confirmation_version)throw fail('LOCK_RECOVERY_CONFIRMATION_STALE');
  const owner=observed(current); // Fresh positive terminal observation; outside write transaction.
  if(owner.state!=='TERMINATED')throw fail('LOCK_RECOVERY_OWNER_NOT_TERMINATED','The exact prior local holder is live or cannot be verified. No lock was removed.');
  let begun=false,commitAttempted=false;
  try{
   pilot.db.exec('BEGIN IMMEDIATE');begun=true;
   // snapshot normally insists on an idle read. Release that guard only for this
   // exact in-transaction re-read, through the separate transaction snapshot below.
   pilot.assertAuditor(pilot.pilotAuditor);
   const lock=pilot.db.prepare('SELECT l.*,o.identity_json FROM package_operation_locks l LEFT JOIN package_operation_lock_owners o ON o.owner_token=l.owner_token WHERE l.package_id=?').get(packageId);
   const row=pilot.db.prepare('SELECT * FROM import_recovery WHERE package_id=?').get(packageId);
   const unchanged=lock&&row&&row.import_status==='pending'&&recoveryRegistrationVersion(row)===recoveryRegistrationVersion(current.registration)&&
    ['package_id','owner_token','operation','acquired_at','identity_json'].every(key=>lock[key]===current.lock[key]);
   if(!unchanged)throw fail('LOCK_RECOVERY_CONFIRMATION_STALE');
   if(pilot.db.prepare('SELECT 1 FROM imported_packages WHERE package_id=?').get(packageId)||pilot.db.prepare('SELECT 1 FROM inbox_tasks WHERE package_id=?').get(packageId))throw fail('LOCK_RECOVERY_NOT_PENDING');
   const deleted=pilot.db.prepare('DELETE FROM package_operation_locks WHERE package_id=? AND owner_token=? AND operation=? AND acquired_at=?').run(packageId,lock.owner_token,lock.operation,lock.acquired_at);
   if(deleted.changes!==1)throw fail('LOCK_RECOVERY_CONFIRMATION_STALE');
   const metadata=pilot.db.prepare('DELETE FROM package_operation_lock_owners WHERE owner_token=? AND identity_json=?').run(lock.owner_token,lock.identity_json);
   if(metadata.changes!==1)throw fail('LOCK_RECOVERY_CONFIRMATION_STALE');
   const caseId=pilot.db.prepare('SELECT id FROM cases WHERE id=?').get(row.reserved_case_id)?.id??null;
   pilot.auditAs('PACKAGE_LOCK_RECOVERED',caseId,`AUDITOR:${pilot.pilotAuditor}`,{package_id:packageId,operation:lock.operation,acquired_at:lock.acquired_at,lock_fingerprint:current.version,owner_identity:current.identity,positive_exit_reason:owner.reason,files:'PRESERVED',import_status:'pending'});
   commitAttempted=true;pilot.db.exec('COMMIT');if(pilot.db.isTransaction!==false)throw fail('LOCK_RECOVERY_COMMIT_UNCONFIRMED');
   return {recovered:true,package_id:packageId,files:'PRESERVED',import_status:'pending',retry_authorized:false};
  }catch(cause){let rollback='NOT_NEEDED';if(begun&&pilot.db.isTransaction===true){try{pilot.db.exec('ROLLBACK');rollback=pilot.db.isTransaction===false?'CONFIRMED':'UNKNOWN';}catch{rollback='UNKNOWN';}}
   if(!commitAttempted&&rollback!=='UNKNOWN'&&cause?.code?.startsWith('LOCK_RECOVERY_'))throw cause;
   throw Object.assign(fail('LOCK_RECOVERY_WRITE_UNCONFIRMED','Lock recovery was not confirmed. Refresh the record before any further action.'),{cause,diagnostic:{commit_outcome:commitAttempted?'UNKNOWN':'NOT_ATTEMPTED',rollback}});
  }
 }
 return {preview,recover};
}
