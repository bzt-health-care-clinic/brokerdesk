// Read-only Inbox projection. Existing recovery observations never authorize actions.
const unavailable = () => ({package_id: null, handling: 'MANUAL_REVIEW', reason: 'DATABASE_UNAVAILABLE',
  updated_at: null, execution_authorized: false});
const safeDate = value => {
  const date = typeof value === 'string' ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? date.toISOString() : null;
};

export function listInboxRecovery(pilot) {
  try {
    return pilot.listInterruptedImports().map(row => {
      if (row.code === 'DATABASE_UNAVAILABLE') return unavailable();
      const id = typeof row.package_id === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(row.package_id)
        ? row.package_id : null;
      const observation = id ? pilot.inspectPackageRecovery(id) : null;
      let reason = 'STATE_UNCERTAIN';
      if (observation?.lock_present === true) reason = 'LOCK_PRESENT';
      else if (row.status === 'INCONSISTENT_COMPLETE' || observation?.formal_or_inbox_conflict) reason = 'INCONSISTENT_STATE';
      else if (observation?.lock_present === false) {
        if (row.status === 'PENDING_EMPTY' && observation.evidence_status === 'PENDING_EMPTY') reason = 'EMPTY_PENDING';
        if (row.status === 'PENDING_PARTIAL' && observation.evidence_status === 'PENDING_PARTIAL') reason = 'PARTIAL_IMPORT';
      }
      return {package_id: id, handling: reason === 'EMPTY_PENDING' ? 'RETRY_CANDIDATE' : 'MANUAL_REVIEW',
        reason, updated_at: safeDate(row.updated_at), execution_authorized: false};
    });
  } catch { return [unavailable()]; }
}
