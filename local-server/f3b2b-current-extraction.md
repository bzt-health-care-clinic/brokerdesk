# F3B2B: internal current observation publication

This is a narrow additive extension of `f3b2-version-persistence-design.md` and
`saved-document-extraction.md`. It does not activate business evidence, establish
signature truth, or close P0. Existing source observations remain historical data.

## Entry points and setup

`current-extraction-store.mjs` exports:

- `initializeCurrentExtractionStore(db)`: explicit schema/trigger setup. There is
  no server-startup call, backfill, legacy adoption, HTTP route or UI action.
  This wave executes it only against fresh synthetic temporary databases.
- `beginCurrentExtraction(repo, caseId, documentId)`: checks live ownership,
  allocates a server generation, removes the previous current pointer, captures
  an immutable version through the F3B2A store and returns its verified bytes
  plus a version/revision/generation ticket. It does not parse.
- `publishCurrentExtraction(repo, ticket, result)`: verifies the bounded immutable
  BLOB's actual length and SHA, validates serialized observation binding, then
  uses a short `BEGIN IMMEDIATE` to recheck active ownership, full version
  metadata, revision, generation and empty publication slot. Observation,
  immutable publication binding, current pointer and audit commit together.
- `readCurrentExtraction(repo, caseId, documentId)`: verifies snapshot integrity
  and reads only the still-matching current pointer in a final joined SQL snapshot.
  It returns null when pending/invalidated, and rejects a dead/foreign source.
- `extractAndPublishCurrent(repo, caseId, documentId, trustedExtractor)`: internal
  convenience orchestration. The trusted server callback receives a copy of the
  immutable buffer and runs outside any write transaction. This is not a remote
  plugin/parser API or an execution credential. Authored callback outputs in
  storage tests do not prove parser accuracy; one test uses the existing real
  Node PDF adapter and `analyzePdfPackage` on a benign text-layer PDF.

A setup/deployment decision is still required before hooking these entry points
into application startup or production. No live database was opened or migrated
in this wave. The SQL is additive; no existing tables or JSON credentials change.

## Server state and lifecycle

`server_extraction_state` is a lazy per-Document state row: monotonic
`state_revision`, monotonic extraction `generation`, nullable current version
and nullable current publication. It is separate from ordinary record JSON.
`server_extraction_publications` binds Case, Document, immutable version,
observation, revision and generation. Previous publications are not overwritten.

Generation allocation first clears the current version/result, even if capture
or parsing subsequently fails. A newer start wins; failed work does not silently
restore an earlier current observation. A repeated publication of the same ticket
is rejected. Inspection is required after uncertain commit, rather than blind
retry. The reported operation/publication ID allows callers to identify a commit
whose acknowledgement was lost.

Database triggers invalidate ONLY the independent current-extraction state during
normal repository lifecycle transactions. Document JSON/path/ownership/type/
size/MIME/deletion/replacement changes, logical-section writes and Case JSON/
archive/deletion changes increment revision and clear both pointers. The only
Case JSON comparison exception is the verified remarks path `policy_change.notes`
when absent, text or null; standalone notes already live in the separate `notes`
table. Remarks-only add/edit/clear do not change current or pending extraction.
The parser callback receives immutable PDF bytes and version metadata, not notes.
All other Case fields remain conservatively compared. A simultaneous material
change still invalidates; nested item notes, unknown shapes and other fields are
not exempted. Source/document/section invalidation is unchanged. The extraction
store never writes Case remarks back and does not define confirmation policy.
Explicit initialization atomically replaces this one trigger definition, without
rewriting state/data. This revision was exercised only in fresh/prior-schema
synthetic temporary databases, never a live database; startup remains unhooked.
The monotonic revision detects edit-then-revert without timestamps as identity.
Triggers apply across independent connections and roll back with a failed source
transaction. Normal repository methods and their existing signature handling are
unchanged; this module does not copy, clear or grant confirmations/signatures.

Soft replacement preserves old observation/publication rows but makes that source
ineligible to be current. Existing hard-delete FK cascades remain unchanged and
can remove retained data. No new retention promise, history rewrite, deletion
policy or cumulative quota is introduced. Cumulative BLOB size and hard-delete
retention remain open project decisions.

Every returned observation/publication remains `business_evidence_eligible:false`
and `execution_authorized:false`. No `activeParsedSources`, BDZIP, Key-in,
eligibility or trusted business consumer reads these tables. The binding here is
the observation-to-document/version/revision/generation binding; normalized field
and OCR provenance and later activation are still outside this slice.

## Guarantees and limits

Normal repository source changes cannot let a late job publish into a newer state.
The final transaction contains no PDF parse, no external callback and no second
BLOB fetch: pre-lock content validation uses the immutable foundation, then full
metadata is rechecked under the write lock. Parsing always uses that captured
buffer, not a reread of the mutable source file or client parsed JSON.

This is a normal repository-lifecycle guarantee, not a filesystem lock against
external file writers, junction races, or direct SQLite access. Current-version
BLOBs are authoritative for this internal path; independent mutation of a source
file without a repository operation is not a new revision event. No direct-library
access tamper-proof claim is made. SQL UPDATE rejection for immutable retained
rows is not such a promise. A reader is current at its final SQL snapshot; it must
not treat a returned object as indefinitely current after later lifecycle edits.

Fresh temporary-DB tests exercise ordinary save, section/Case ABA, rename,
replacement, ownership and deletion through the real repository; two connections;
two deferred extraction generations; stale final-write and capture windows;
pending-state invalidation; audit/COMMIT/rollback failure diagnostics; reopen;
and real text-layer parsing outside transactions. Fault substitutes test ordinary
transaction cleanup only and make no attack or native-crash claim. Separate OS
process races, host crash recovery, live migration, true OCR, cumulative limits,
production trigger/API hookup and desktop acceptance are not verified here.
