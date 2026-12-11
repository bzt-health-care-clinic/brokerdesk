import {createHash} from 'node:crypto';

// Identity + full persisted registration state, not a timestamp version.
// Normal IMPORT allocates a fresh random reserved_case_id for each registration.
// This observation binds confirmation only; it never authorizes a discard.
export function recoveryRegistrationVersion(row) {
  const fields=['package_id','manifest_sha256','reserved_case_id','import_status','created_at','updated_at'];
  if(!row || fields.some(field=>typeof row[field]!=='string'))return null;
  return createHash('sha256').update(JSON.stringify([
    'm1-recovery-registration-v1',...fields.map(field=>row[field])
  ])).digest('hex');
}
