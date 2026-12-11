// The preview is advisory. The existing retry executor validates again under
// the package operation lock and its own persistence/ownership checks.
export function retryInboxImport(pilot, packageId, archive, filename) {
  const preview = pilot.previewRecoveryAction(packageId, 'RETRY', archive);
  if (preview.status !== 'CANDIDATE') {
    const wrongFile = ['ARCHIVE_REQUIRED','ARCHIVE_VALIDATION_FAILED','PACKAGE_ID_MISMATCH','MANIFEST_SHA_MISMATCH']
      .includes(preview.code);
    const message = wrongFile
      ? 'Selected file does not match this interrupted import. Choose its original BDZIP package.'
      : preview.code === 'FORMAL_IMPORT_EXISTS'
        ? 'This package has already been imported. Refresh Inbox to review its existing Case.'
        : 'This import requires manual inspection or its state has changed. Refresh Inbox before continuing.';
    throw Object.assign(new Error(message), {status: 409, code: 'INBOX_RETRY_NOT_READY'});
  }
  return pilot.retryInterruptedImport(archive, filename);
}
