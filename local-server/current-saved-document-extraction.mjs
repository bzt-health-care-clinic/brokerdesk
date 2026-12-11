// Explicit opt-in internal operation. Never called by startup, HTTP or UI.
import {beginCurrentExtraction,publishCurrentExtraction} from './current-extraction-store.mjs';
import {extractImmutablePdfBytes} from './saved-document-extraction.mjs';

export async function extractAndPublishSavedDocument(repo,caseId,documentId){
  // The caller must explicitly initialize the independent store beforehand.
  const ticket=beginCurrentExtraction(repo,caseId,documentId);
  // Metadata only: do not reopen the mutable source or fetch a second BLOB.
  const version=repo.db.prepare('SELECT mime_type FROM server_document_versions WHERE id=? AND document_id=?')
    .get(ticket.version_id,documentId);
  if(version?.mime_type!=='application/pdf')throw Object.assign(new Error('EXTRACTION_UNSUPPORTED_TYPE'),{code:'EXTRACTION_UNSUPPORTED_TYPE'});
  // Same immutable bytes that were hashed and bound, through the production Worker.
  // No database write transaction spans parsing. No legacy/current-result fallback.
  const observation=await extractImmutablePdfBytes(ticket.bytes,documentId);
  return publishCurrentExtraction(repo,ticket,observation);
}
