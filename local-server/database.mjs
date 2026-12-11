import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve, sep } from "node:path";

export function openDatabase(path) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS cases (
      id TEXT PRIMARY KEY, label TEXT NOT NULL, insured_name TEXT NOT NULL DEFAULT '', case_type TEXT NOT NULL DEFAULT '',
      carrier TEXT NOT NULL DEFAULT '', policy_number TEXT NOT NULL DEFAULT '', quote_number TEXT NOT NULL DEFAULT '',
      vin TEXT NOT NULL DEFAULT '', client_code TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'new',
      case_json TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT
    );
    CREATE TABLE IF NOT EXISTS documents (
      id TEXT PRIMARY KEY, case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
      original_filename TEXT NOT NULL, stored_filename TEXT NOT NULL, relative_path TEXT NOT NULL UNIQUE,
      mime_type TEXT NOT NULL, size INTEGER NOT NULL, document_type TEXT NOT NULL,
      parse_status TEXT NOT NULL, validation_status TEXT NOT NULL, record_json TEXT NOT NULL,
      uploaded_at TEXT NOT NULL, updated_at TEXT NOT NULL, replaced_by TEXT, deleted_at TEXT
    );
    -- F3B2A internal snapshots and observations. Never business evidence.
    CREATE TABLE IF NOT EXISTS server_document_versions (
      id TEXT PRIMARY KEY NOT NULL,
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      sha256 TEXT NOT NULL CHECK(length(sha256)=64),
      byte_length INTEGER NOT NULL CHECK(byte_length>0 AND byte_length<=52428800),
      mime_type TEXT NOT NULL,
      content BLOB NOT NULL CHECK(length(content)=byte_length),
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS server_source_observations (
      id TEXT PRIMARY KEY NOT NULL,
      version_id TEXT NOT NULL REFERENCES server_document_versions(id) ON DELETE CASCADE,
      result_json TEXT NOT NULL CHECK(json_valid(result_json)),
      business_evidence_eligible INTEGER NOT NULL DEFAULT 0 CHECK(business_evidence_eligible=0),
      execution_authorized INTEGER NOT NULL DEFAULT 0 CHECK(execution_authorized=0),
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_server_versions_document ON server_document_versions(document_id);
    CREATE INDEX IF NOT EXISTS idx_server_observations_page ON server_source_observations(version_id,created_at,id);
    CREATE TRIGGER IF NOT EXISTS immutable_server_document_version
      BEFORE UPDATE ON server_document_versions BEGIN
        SELECT RAISE(ABORT, 'Server document versions are immutable');
      END;
    CREATE TRIGGER IF NOT EXISTS immutable_server_source_observation
      BEFORE UPDATE ON server_source_observations BEGIN
        SELECT RAISE(ABORT, 'Server source observations are immutable');
      END;
    CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY, case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
      note_type TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS logical_documents (
      id TEXT PRIMARY KEY, case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
      physical_file_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      document_type TEXT NOT NULL, title TEXT NOT NULL, start_page INTEGER, end_page INTEGER,
      subject_name TEXT, subject_type TEXT, presence_status TEXT NOT NULL DEFAULT 'FOUND',
      parse_status TEXT NOT NULL DEFAULT 'NOT_EVALUATED', validation_status TEXT NOT NULL DEFAULT 'NOT_EVALUATED',
      classification_source TEXT NOT NULL DEFAULT 'MANUAL', classification_confidence REAL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ocr_jobs (
      id TEXT PRIMARY KEY, case_id TEXT REFERENCES cases(id) ON DELETE CASCADE, document_id TEXT REFERENCES documents(id) ON DELETE CASCADE,
      status TEXT NOT NULL, metadata_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, case_id TEXT, document_id TEXT, actor TEXT NOT NULL,
      action TEXT NOT NULL, details_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
    );
    -- Pilot v0.3: a single authoritative local queue, later reachable over a
    -- deliberately authenticated LAN service. Do not share the SQLite file.
    CREATE TABLE IF NOT EXISTS outbound_submissions (
      package_id TEXT PRIMARY KEY, case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL, sha256 TEXT NOT NULL, filename TEXT NOT NULL, created_at TEXT NOT NULL,
      UNIQUE(case_id,revision)
    );
    CREATE TABLE IF NOT EXISTS imported_packages (
      package_id TEXT PRIMARY KEY, manifest_sha256 TEXT NOT NULL,
      source_case_id TEXT NOT NULL, imported_case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL, system TEXT NOT NULL CHECK(system IN ('new-business','policy-change')),
      broker_id TEXT NOT NULL, broker_name TEXT NOT NULL, submitted_at TEXT NOT NULL,
      imported_at TEXT NOT NULL, manifest_json TEXT NOT NULL, original_filename TEXT NOT NULL
    );
    -- Recovery bookkeeping only; imported_packages remains the success authority.
    -- complete means bookkeeping finalized, never independently proves import success.
    -- Future completion must be atomic with the matching imported_packages record.
    CREATE TABLE IF NOT EXISTS import_recovery (
      package_id TEXT PRIMARY KEY NOT NULL,
      manifest_sha256 TEXT NOT NULL,
      reserved_case_id TEXT NOT NULL UNIQUE,
      import_status TEXT NOT NULL CHECK(import_status IN ('pending','complete')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    -- Persistent ownership, not a lease. Never cleared on startup or by age/PID.
    CREATE TABLE IF NOT EXISTS package_operation_locks (
      package_id TEXT PRIMARY KEY NOT NULL,
      owner_token TEXT NOT NULL UNIQUE,
      operation TEXT NOT NULL CHECK(operation IN ('IMPORT','RETRY','DISCARD')),
      acquired_at TEXT NOT NULL
    );
    -- Server-captured local process metadata only; legacy locks have no identity.
    CREATE TABLE IF NOT EXISTS package_operation_lock_owners (
      owner_token TEXT PRIMARY KEY NOT NULL,
      identity_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS inbox_tasks (
      package_id TEXT PRIMARY KEY REFERENCES imported_packages(package_id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','in_progress','completed')),
      assignee TEXT, lease_until TEXT, claim_version INTEGER NOT NULL DEFAULT 0,
      effective_date TEXT NOT NULL DEFAULT '', warnings_json TEXT NOT NULL DEFAULT '[]', updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pilot_auditors (
      id TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_inbox_status ON inbox_tasks(status, effective_date, updated_at);
    CREATE INDEX IF NOT EXISTS idx_import_source ON imported_packages(source_case_id, revision);
    CREATE INDEX IF NOT EXISTS idx_cases_archived_updated ON cases(archived, updated_at DESC) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_cases_archived_created ON cases(archived, created_at DESC, id DESC) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_cases_search_insured ON cases(insured_name);
    CREATE INDEX IF NOT EXISTS idx_documents_case ON documents(case_id, uploaded_at) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_logical_documents_physical ON logical_documents(physical_file_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_audit_case ON audit_events(case_id, created_at);
    PRAGMA optimize;
  `);
  if (!db.prepare("PRAGMA table_info(inbox_tasks)").all().some(column => column.name === "warnings_json"))
    db.exec("ALTER TABLE inbox_tasks ADD COLUMN warnings_json TEXT NOT NULL DEFAULT '[]'");
  if (!db.prepare("PRAGMA table_info(logical_documents)").all().some(column => column.name === "subject_id")) db.exec("ALTER TABLE logical_documents ADD COLUMN subject_id TEXT");
  if (!db.prepare("PRAGMA table_info(logical_documents)").all().some(column => column.name === "document_subtype")) {
    db.exec("ALTER TABLE logical_documents ADD COLUMN document_subtype TEXT");
    // Recover only an explicitly stored subtype; missing legacy values stay NULL.
    db.exec(`UPDATE logical_documents SET document_subtype=(
      SELECT json_extract(section.value,'$.documentSubtype')
      FROM documents d, json_each(d.record_json,'$.logicalDocuments') section
      WHERE d.id=logical_documents.physical_file_id AND json_extract(section.value,'$.id')=logical_documents.id
        AND json_type(section.value,'$.documentSubtype')='text' LIMIT 1
    ) WHERE document_subtype IS NULL`);
  }
  // Second auditor is deliberately disabled until the LAN access/permission
  // rollout is approved. A second local browser cannot bypass this flag.
  const stamp = new Date().toISOString();
  db.prepare("INSERT OR IGNORE INTO pilot_auditors(id,enabled,created_at) VALUES(?,?,?)").run("AUDITOR-1", 1, stamp);
  db.prepare("INSERT OR IGNORE INTO pilot_auditors(id,enabled,created_at) VALUES(?,?,?)").run("AUDITOR-2", 0, stamp);
  return db;
}

export function audit(db, action, { caseId = null, documentId = null, details = {} } = {}) {
  db.prepare("INSERT INTO audit_events(case_id,document_id,actor,action,details_json,created_at) VALUES(?,?,?,?,?,?)")
    .run(caseId, documentId, "Local User", action, JSON.stringify(details), new Date().toISOString());
}

// One-time, idempotent backfill for legacy document rows whose record_json has no
// sourceHash integrity baseline. New uploads store sourceHash at write time
// (see saveDocument), and listDocuments must not write on read, so this migration —
// run once at server startup — is the only writer of historical baselines.
// Rationale: an in-memory-only baseline re-baselines on every restart, so a file
// modified while the app was closed would silently become the new "trusted" baseline.
// A persisted baseline makes later modifications detectable (package-analysis
// invalidates parsed data when the current hash differs from the stored baseline).
// Missing files and legacy rows with saved extraction are left unchanged.
export function hasLegacyExtraction(record) {
  return Boolean(record?.raw || record?.parsed || record?.parsedSources?.length || record?.packagePages?.length ||
    record?.state === "PARSED" || record?.validation?.validationStatus === "COMPLETE");
}

export function migrateSourceHashBaselines(db, baseDir) {
  const documentsDir = resolve(baseDir, "documents");
  const rows = db.prepare(
    "SELECT id, relative_path, record_json FROM documents WHERE deleted_at IS NULL AND json_extract(record_json, '$.sourceHash') IS NULL"
  ).all();
  if (!rows.length) return 0;
  let updated = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    const stmt = db.prepare("UPDATE documents SET record_json = ?, updated_at = ? WHERE id = ?");
    for (const row of rows) {
      const absolute = resolve(baseDir, row.relative_path);
      if (absolute !== documentsDir && !absolute.startsWith(documentsDir + sep)) continue;
      if (!existsSync(absolute)) continue;
      let record;
      try { record = JSON.parse(row.record_json); } catch { continue; }
      // A new physical hash can't prove the provenance of old extracted text.
      // Leave those rows intact for review; only backfill never-extracted files.
      if (record.sourceHash || hasLegacyExtraction(record)) continue;
      record.sourceHash = createHash("sha256").update(readFileSync(absolute)).digest("hex");
      stmt.run(JSON.stringify(record), new Date().toISOString(), row.id);
      updated += 1;
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return updated;
}

// One-time, idempotent backfill of logical_documents rows for document records
// that have none (legacy rows created before logical documents existed). Mirrors
// the "MIGRATED" branch of syncLogicalDocuments, but is INSERT-only: existing rows
// are never touched and nothing is deleted. Run once at server startup so
// listDocuments can stay a pure read. INSERT OR IGNORE guards against duplicate
// ids inside a single legacy record without failing the whole migration.
export function migrateLogicalDocuments(db) {
  const missing = db.prepare(
    "SELECT d.id, d.case_id, d.record_json FROM documents d WHERE d.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM logical_documents l WHERE l.physical_file_id = d.id)"
  ).all();
  if (!missing.length) return 0;
  let inserted = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    const insert = db.prepare("INSERT OR IGNORE INTO logical_documents(id,case_id,physical_file_id,document_type,title,start_page,end_page,subject_name,subject_type,subject_id,document_subtype,presence_status,parse_status,validation_status,classification_source,classification_confidence,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    for (const row of missing) {
      let record;
      try { record = JSON.parse(row.record_json); } catch { continue; }
      const ts = new Date().toISOString();
      let items = record.logicalDocuments;
      if (items === undefined) items = [{ id: randomUUID(), physicalFileId: row.id, documentType: record.documentType, title: record.fileName, startPage: 1, endPage: record.pageCount, presenceStatus: "FOUND", parseStatus: record.state === "PARSED" ? "PARSED" : record.state === "FAILED" ? "FAILED" : "NOT_EVALUATED", validationStatus: record.validation?.validationStatus === "COMPLETE" ? "VALID" : "NOT_EVALUATED", classificationConfidence: record.classification?.confidence, createdAt: ts, updatedAt: ts }];
      for (const item of items) {
        const result = insert.run(item.id || randomUUID(), row.case_id, row.id, item.documentType, item.title || item.documentType, item.startPage ?? null, item.endPage ?? item.startPage ?? null, item.subjectName ?? null, item.subjectType ?? null, item.subjectId ?? null, item.documentSubtype ?? null, item.presenceStatus || "FOUND", item.parseStatus || "NOT_EVALUATED", item.validationStatus || "NOT_EVALUATED", item.classificationSource || "MIGRATED", item.classificationConfidence ?? null, item.createdAt || ts, ts);
        inserted += result.changes;
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return inserted;
}
