import {inboxRecoveryFixture} from './inbox-recovery.mjs';

// Only ordinary exported synthetic packages and a preset empty reservation.
export function inboxRetryFixture() {
  const f=inboxRecoveryFixture();
  try {
    const broker={id:'PILOT-BROKER-1',name:'Synthetic Broker'};
    const original=f.pilot.exportCase(f.sourceCaseId,broker);
    const wrong=f.pilot.exportCase(f.sourceCaseId,broker);
    const validated=f.pilot.validateArchive(original.archive),stamp=new Date().toISOString();
    const reservedCaseId='AUD_INBOX_RETRY';
    f.db.prepare('INSERT INTO import_recovery VALUES(?,?,?,?,?,?)')
      .run(original.manifest.package_id,validated.manifestHash,reservedCaseId,'pending',stamp,stamp);
    return {...f,original,wrong,reservedCaseId};
  } catch(error) {f.close();throw error;}
}
