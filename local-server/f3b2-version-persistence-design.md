# P0-V1-F3B2A controlled versions and independent source storage

Date 2026-11-26. F3B1 baseline commit is `4a98d030bcd48efcba104c44300d8e5963c6f005`.
P0 remains unresolved. This document replaces a draft whose Chinese text was corrupted by the command channel.

## Confirmed scope and implementation choice

The F3B2 boundary in `saved-document-extraction.md` requires server-owned immutable versions and eventual atomic conditional persistence. `../tests/p0-v1-f3a-notes.md` identifies the later enforcement and compatibility dependencies. Grace subsequently authorized F3B2A, the internal storage foundation, while keeping business evidence eligibility false and deferring activeParsedSources and BDZIP integration.

This implementation chooses bounded SQLite BLOB snapshots. A version's exact bytes, hash and metadata commit together, avoiding a new filesystem object publication/recovery protocol at this stage. The tradeoff is additional database size and memory used to copy snapshots, capped at 50 MiB per version. Repeated captures create separate snapshots. This is a reversible engineering choice within the storage scope, pending review before production adoption.

## Implemented entry points

`database.mjs` creates two additive, initially empty tables when the database opens. Existing document JSON, historical hash baselines and import records are preserved. Schema creation is repeatable.

`source-observation-store.mjs` exposes internal plain-JavaScript functions.

| Function | Behavior |
| --- | --- |
| captureDocumentVersion | Resolves a live Case-owned saved Document, checks canonical containment and bounded descriptor reads, computes SHA-256 over captured bytes, then conditionally checks the saved row in a short write transaction before inserting an immutable snapshot and audit event. |
| readDocumentVersion | Reads bytes from the snapshot, validates length/hash, checks live Case/Document ownership and returns a copied buffer. Later file mutation and caller buffer mutation do not change the snapshot. |
| storeSourceObservation | Accepts an internal caller's observation only when Document ID, extraction input SHA and explicit false eligibility/authorization match the version. Inserts observation and audit together. |
| listSourceObservations | Returns bounded keyset pages for a live Case-owned version, with false business eligibility and execution authorization. See review fixes below. |

The new functions are not invoked automatically by upload, startup migration, extraction, HTTP, client updates or imports. There is no new HTTP endpoint or UI action. An observation can record F3B1 output with matching bytes, but the storage API does not attest that a parser executed or that its result is semantically correct. Authored storage-test observations make no parser-accuracy claim.

The independent tables are the only authority for these new records. Existing ordinary record JSON may still contain arbitrary legacy/client fields. Such fields cannot create or update rows in the new tables and are never used to look up a server version. The existing P0 trust weakness in legacy consumers remains outside this foundation.

## Invariants and lifecycle

- Version IDs and observation IDs are server-generated UUIDs. Client paths, hashes and IDs do not establish stored versions.
- Version bytes and metadata reject UPDATE through a database trigger. Observations likewise reject UPDATE. Eligibility and execution authorization have CHECK constraints fixed to zero.
- Each version or observation and its audit event use one short BEGIN IMMEDIATE transaction. The helper refuses to own an already active caller transaction.
- Errors preserve their operation ID. A failed COMMIT reports outcome UNKNOWN. Rollback errors are attached while preserving the original failure. Callers must inspect that ID before retrying an uncertain outcome.
- New snapshots capture current bytes as local observations. They do not establish the upload's historical authenticity. No legacy rows are backfilled with versions or credentials.
- Existing deletion semantics are preserved with foreign-key cascades. Deleting a Document removes its snapshots and observations. The new tables provide immutable content during the retained lifetime. Audit retention remains undecided. A separate retention decision is required before relying on deleted-source history.
- Replacement already creates a new Document and soft-deletes the old Document. Reads and observation writes reject a soft-deleted source. No confirmations or signatures are copied by the storage methods.
- Stored source observations have business_evidence_eligible=false and execution_authorized=false. Their nested JSON remains observation data and cannot be supplied to business authorization by this module.

The capture checks detect ordinary file/row changes. A snapshot binds its own captured bytes; it does not claim that the mutable source path remains current after capture. Junction races, adversarial same-machine writers and direct database tampering are outside this stage's guarantee.

## Deferred F3B2 work

The broader design remains a proposal. Before publishing extraction results as current, allocate a server-owned generation in a short transaction and capture the current version plus a monotonic state_revision. Parse the immutable buffer outside the write transaction. In a final BEGIN IMMEDIATE transaction, conditionally match the live Case/Document, version, state_revision and generation, then atomically persist result, normalized source bindings and required confirmation invalidations. A mismatch rejects publication. A monotonic revision is needed to detect edits that are later reverted, including section/subject ABA changes.

This stage does not implement that generation/current-version pointer, final extraction CAS, normalized field/OCR provenance, trust receipts, confirmation policy, production invocation or ACTIVE/VERIFIED enforcement. StoreSourceObservation records historical observations without publishing a current extraction. No business evidence is activated.

Project decisions still needed before the broader implementation are as follows.

1. Accept the BLOB storage tradeoff or review a controlled immutable filesystem protocol, including backup, retention and recovery.
2. Define legacy adoption, replacement lineage and deletion retention. Existing hash backfill cannot issue trust credentials.
3. Select extraction trigger, endpoint, UI status and conflict/unknown-outcome behavior.
4. Define generation ordering, failed-job retries and idempotency scope.
5. Freeze manual correction, section ownership and signature/Ownership/Reviewed Key-in invalidation rules.
6. Specify later cross-workstation origin handling and ACTIVE/VERIFIED enforcement independently of this storage foundation.

## Acceptance and verification

All new tests use temporary data directories and synthetic checked-in PDFs. The actual local HTTP PUT entry is exercised against a child server using an isolated database. There is no production/customer data access.

`../tests/p0-v1-f3b2a-source-store.test.mjs` covers snapshot independence from mutable files and returned buffers, SQL immutability, eligibility constraints, Case/Document ownership, forged bindings and serialized toJSON behavior, ordinary repository update isolation, rollback with audit failure, concurrent row-change rejection, caller transaction preservation, deletion cascades, reopening, an old-schema upgrade and real HTTP PUT isolation.

Run from the repository root with Node 24.

```powershell
node --experimental-transform-types --disable-warning=ExperimentalWarning --test tests/p0-v1-f3b2a-source-store.test.mjs
node --test local-server/import-recovery.test.mjs
node node_modules/typescript/bin/tsc --noEmit --incremental false
```

Later acceptance must include two-process publication races, section/subject/manual-field ABA, concurrent replacement/deletion, job ordering and retries, final-write fault injection, COMMIT response loss, real OCR physical-page binding, legacy/import compatibility and production UI feedback. These are pending broader F3B2 work.
