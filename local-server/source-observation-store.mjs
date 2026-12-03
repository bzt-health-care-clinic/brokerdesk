// F3B2A internal storage only. No HTTP route or business authorization consumer.
import {openSync, closeSync, readSync, fstatSync, statSync, realpathSync, lstatSync} from 'node:fs';
import {createHash, randomUUID} from 'node:crypto';
import {inside, safeId} from './paths.mjs';
import {audit} from './database.mjs';

const MAX_BYTES = 50 * 1024 * 1024;
const MAX_RESULT_BYTES = 8 * 1024 * 1024;
const MAX_PAGE_SIZE = 20;
const DEFAULT_PAGE_SIZE = 10;
const MAX_PAGE_BYTES = MAX_RESULT_BYTES;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const failure = code => Object.assign(new Error(code), {code});
const fileState = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join('|');

function pathMatchesCapture(savedPath, canonicalPath, expected) {
  try {
    return !lstatSync(savedPath).isSymbolicLink() && realpathSync(savedPath) === canonicalPath &&
      fileState(statSync(canonicalPath, {bigint: true})) === fileState(expected);
  } catch { return false; }
}

function transaction(db, operationId, operation) {
  // These methods own their short transaction; never commit a caller's transaction.
  if (db.isTransaction) throw failure('SOURCE_STORE_TRANSACTION_ACTIVE');
  db.exec('BEGIN IMMEDIATE');
  let commitAttempted = false;
  try {
    const result = operation();
    commitAttempted = true;
    db.exec('COMMIT');
    return result;
  } catch (error) {
    error.sourceStore = {operationId, commitOutcome: commitAttempted ? 'UNKNOWN' : 'NOT_ATTEMPTED'};
    try {
      if (db.isTransaction) db.exec('ROLLBACK');
    } catch (rollbackError) { error.rollbackError = rollbackError; }
    // Preserve the generated ID even when COMMIT's outcome is unknown.
    throw error;
  }
}

const LIVE_VERSION_FROM = `FROM server_document_versions v
  JOIN documents d ON d.id=v.document_id JOIN cases c ON c.id=d.case_id
  WHERE v.id=? AND d.id=? AND c.id=? AND d.deleted_at IS NULL AND c.deleted_at IS NULL`;
const VERSION_METADATA = 'v.id,v.document_id,v.sha256,v.byte_length,v.mime_type,v.created_at';

function liveVersionMetadata(repo, caseId, documentId, versionId) {
  safeId(caseId); safeId(documentId); safeId(versionId);
  return repo.db.prepare(`SELECT ${VERSION_METADATA} ${LIVE_VERSION_FROM}`)
    .get(versionId, documentId, caseId);
}

// Captures current saved bytes as a new local snapshot, with no historical trust.
// Neither a client-supplied path/hash nor persisted parsed JSON is an input.
export function captureDocumentVersion(repo, caseId, documentId) {
  safeId(caseId); safeId(documentId);
  const saved = repo.documentPath(documentId);
  if (!saved || saved.row.case_id !== caseId || !repo.getCase(caseId)) {
    throw failure('SOURCE_STORE_DOCUMENT_NOT_FOUND');
  }
  const root = realpathSync(repo.paths.documents);
  const path = realpathSync(saved.path);
  if (!inside(root, path) || root === path || lstatSync(saved.path).isSymbolicLink()) {
    throw failure('SOURCE_STORE_PATH_INVALID');
  }
  const fd = openSync(path, 'r');
  let bytes, before;
  try {
    before = fstatSync(fd, {bigint: true});
    if (!before.isFile() || before.size < 1 || before.size > MAX_BYTES) {
      throw failure('SOURCE_STORE_SIZE_LIMIT');
    }
    if (!pathMatchesCapture(saved.path, path, before)) throw failure('SOURCE_STORE_INPUT_CHANGED');
    bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) throw failure('SOURCE_STORE_INPUT_CHANGED');
      offset += count;
    }
    if (readSync(fd, Buffer.alloc(1), 0, 1, null) || fileState(before) !== fileState(fstatSync(fd, {bigint: true})) ||
        !pathMatchesCapture(saved.path, path, before)) {
      throw failure('SOURCE_STORE_INPUT_CHANGED');
    }
  } finally {
    closeSync(fd);
  }
  const version = {
    id: randomUUID(), document_id: documentId, sha256: sha256(bytes),
    byte_length: bytes.length, mime_type: saved.row.mime_type, created_at: new Date().toISOString(),
    business_evidence_eligible: false, execution_authorized: false,
  };
  return transaction(repo.db, version.id, () => {
    if (!repo.getCase(caseId) || JSON.stringify(repo.getDocument(documentId)) !== JSON.stringify(saved.row)) {
      throw failure('SOURCE_STORE_DOCUMENT_CHANGED');
    }
    if (!pathMatchesCapture(saved.path, path, before)) throw failure('SOURCE_STORE_INPUT_CHANGED');
    repo.db.prepare(`INSERT INTO server_document_versions
      (id,document_id,sha256,byte_length,mime_type,content,created_at) VALUES(?,?,?,?,?,?,?)`)
      .run(version.id, documentId, version.sha256, version.byte_length, version.mime_type, bytes, version.created_at);
    audit(repo.db, 'CAPTURE_DOCUMENT_VERSION', {caseId, documentId, details: {versionId: version.id}});
    return version;
  });
}

// Returns a fresh buffer from the immutable snapshot, never the mutable file.
export function readDocumentVersion(repo, caseId, documentId, versionId) {
  safeId(caseId); safeId(documentId); safeId(versionId);
  const row = repo.db.prepare(`SELECT ${VERSION_METADATA},
      CASE WHEN length(v.content)=v.byte_length AND v.byte_length BETWEEN 1 AND ?
        THEN v.content END AS content ${LIVE_VERSION_FROM}`)
    .get(MAX_BYTES, versionId, documentId, caseId);
  if (!row) throw failure('SOURCE_STORE_VERSION_NOT_FOUND');
  if (!Number.isSafeInteger(row.byte_length) || row.byte_length < 1 || row.byte_length > MAX_BYTES ||
      !(row.content instanceof Uint8Array) || row.content.byteLength !== row.byte_length) {
    throw failure('SOURCE_STORE_VERSION_CORRUPT');
  }
  const bytes = Buffer.from(row.content);
  if (sha256(bytes) !== row.sha256) {
    throw failure('SOURCE_STORE_VERSION_CORRUPT');
  }
  const {content, ...metadata} = row;
  return {...metadata, bytes, business_evidence_eligible: false, execution_authorized: false};
}

// Trusted internal caller only. Stores an observation, never an execution receipt.
// F3B1 output is compatible only when computed from this version's exact bytes.
export function storeSourceObservation(repo, caseId, documentId, versionId, result) {
  // Verify one bounded content snapshot before taking the short write lock.
  const version = readDocumentVersion(repo, caseId, documentId, versionId);
  const resultJson = JSON.stringify(result);
  if (typeof resultJson !== 'string' || Buffer.byteLength(resultJson) > MAX_RESULT_BYTES) {
    throw failure('SOURCE_STORE_RESULT_LIMIT');
  }
  // Validate the actual serialized representation, including any toJSON behavior.
  const observation = JSON.parse(resultJson);
  if (!observation || observation.physical_document_id !== documentId ||
      observation.extraction_input_sha256 !== version.sha256 ||
      observation.business_evidence_eligible !== false || observation.execution_authorized !== false) {
    throw failure('SOURCE_STORE_BINDING_INVALID');
  }
  const id = randomUUID();
  return transaction(repo.db, id, () => {
    const current = liveVersionMetadata(repo, caseId, documentId, versionId);
    if (!current) throw failure('SOURCE_STORE_VERSION_NOT_FOUND');
    if (['id', 'document_id', 'sha256', 'byte_length', 'mime_type', 'created_at']
      .some(key => current[key] !== version[key])) {
      throw failure('SOURCE_STORE_VERSION_CHANGED');
    }
    repo.db.prepare(`INSERT INTO server_source_observations
      (id,version_id,result_json,created_at) VALUES(?,?,?,?)`)
      .run(id, versionId, resultJson, new Date().toISOString());
    audit(repo.db, 'STORE_SOURCE_OBSERVATION', {caseId, documentId, details: {versionId, observationId: id}});
    return {id, version_id: versionId, business_evidence_eligible: false, execution_authorized: false};
  });
}

// Keyset pages are ordered by (created_at,id). Continue with the last row's id.
// New writes between pages are not a frozen export snapshot.
export function listSourceObservations(repo, caseId, documentId, versionId, options = {}) {
  if (!options || typeof options !== 'object' ||
      Object.keys(options).some(key => !['limit', 'afterId'].includes(key))) {
    throw failure('SOURCE_STORE_PAGE_INVALID');
  }
  const {limit = DEFAULT_PAGE_SIZE, afterId} = options;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
    throw failure('SOURCE_STORE_PAGE_INVALID');
  }
  if (!liveVersionMetadata(repo, caseId, documentId, versionId)) throw failure('SOURCE_STORE_VERSION_NOT_FOUND');
  let cursor = {created_at: '', id: ''};
  if (afterId !== undefined) {
    try { safeId(afterId); } catch { throw failure('SOURCE_STORE_PAGE_INVALID'); }
    cursor = repo.db.prepare('SELECT id,created_at FROM server_source_observations WHERE version_id=? AND id=?')
      .get(versionId, afterId);
    if (!cursor) throw failure('SOURCE_STORE_PAGE_INVALID');
  }
  // Only bounded metadata candidates enter the window. Fetch JSON only for the
  // prefix that fits the byte budget. The final joins recheck live ownership in
  // the same SQLite statement that reads payloads.
  return repo.db.prepare(`WITH candidates AS (
      SELECT id,created_at,length(CAST(result_json AS BLOB)) AS result_bytes
      FROM server_source_observations WHERE version_id=? AND (created_at,id)>(?,?)
      ORDER BY created_at,id LIMIT ?
    ), bounded AS (
      SELECT id,created_at,SUM(result_bytes) OVER (ORDER BY created_at,id ROWS UNBOUNDED PRECEDING) AS total_bytes
      FROM candidates
    ) SELECT o.id,o.version_id,o.result_json,o.created_at
    FROM bounded b JOIN server_source_observations o ON o.id=b.id
    JOIN server_document_versions v ON v.id=o.version_id
    JOIN documents d ON d.id=v.document_id JOIN cases c ON c.id=d.case_id
    WHERE b.total_bytes<=? AND v.id=? AND d.id=? AND c.id=?
      AND d.deleted_at IS NULL AND c.deleted_at IS NULL
    ORDER BY o.created_at,o.id`)
    .all(versionId, cursor.created_at, cursor.id, limit, MAX_PAGE_BYTES, versionId, documentId, caseId)
    .map(row => ({id: row.id, version_id: row.version_id, result: JSON.parse(row.result_json),
      created_at: row.created_at, business_evidence_eligible: false, execution_authorized: false}));
}
