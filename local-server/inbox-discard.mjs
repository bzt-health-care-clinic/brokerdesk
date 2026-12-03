import {recoveryRegistrationVersion} from "./recovery-registration-version.mjs";

// Confirmation details are read-only observations. The existing executor owns
// locking, the atomic empty-state check, audit persistence and record removal.
export function previewInboxDiscard(pilot, packageId) {
  let row, observation;
  try {
    row=pilot.recoverySnapshot(packageId)[0];
    observation=pilot.inspectPackageRecovery(packageId);
  } catch { /* Unknown state stays non-actionable. */ }
  if (!row || row.package_id !== packageId || row.status !== 'PENDING_EMPTY' ||
      row.import_status !== 'pending' || observation?.lock_present !== false ||
      observation.evidence_status !== 'PENDING_EMPTY' || !/^[a-f0-9]{64}$/.test(row.manifest_sha256))
    throw Object.assign(new Error('This import is no longer an empty pending record. Refresh Inbox for manual inspection.'),
      {status:409,code:'INBOX_DISCARD_NOT_READY'});
  return {package_id:packageId,manifest_sha256:row.manifest_sha256,updated_at:row.updated_at,
    registration_version:recoveryRegistrationVersion(row),execution_authorized:false};
}

export function discardInboxImport(pilot, packageId, confirmation) {
  if (typeof confirmation?.expected_registration_version !== 'string' || !/^[a-f0-9]{64}$/.test(confirmation.expected_registration_version))
    throw Object.assign(new Error('Reopen discard confirmation for the current recovery registration.'),{status:409,code:'DISCARD_CONFIRMATION_STALE'});
  return pilot.discardEmptyInterruptedImport(packageId,confirmation?.manifest_sha256,{
    confirmed:confirmation?.confirmed,
    acknowledge_untracked_files:confirmation?.acknowledge_untracked_files,
    actor:pilot.pilotAuditor,
    expected_registration_version:confirmation.expected_registration_version,
  });
}
