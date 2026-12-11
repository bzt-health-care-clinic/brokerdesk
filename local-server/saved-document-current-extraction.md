# Opt-in current saved-PDF extraction integration

`extractAndPublishSavedDocument(repo, caseId, documentId)` in
`current-saved-document-extraction.mjs` connects the existing production saved-PDF
Worker to the independent F3B2B conditional publication store. This is a trusted
internal function only. No startup caller, HTTP route, UI, BDZIP integration,
legacy adoption or live migration is installed.

The caller explicitly initializes `initializeCurrentExtractionStore(db)` before
using this entry point. It does not initialize or alter schema automatically.
This development wave initialized only fresh synthetic temporary databases.

## Flow

1. `beginCurrentExtraction` allocates the generation, invalidates prior current
   output and captures/validates an immutable BLOB and its revision-bound ticket.
2. Check the immutable version's MIME using metadata only. This entry supports
   PDFs. Do not re-open a mutable path or read another content BLOB for parsing.
3. `extractImmutablePdfBytes` copies the ticket buffer once for bounded execution,
   hashes that copy, and calls the SAME private production Worker used by
   `extractSavedDocument`. The Worker uses the existing Node PDF.js adapter,
   page geometry, package section parsing and insurance parsers; it recomputes
   the hash from its actual received bytes. A mismatch is rejected.
4. The common Worker lifecycle still waits for a valid result AND natural exit0,
   uses the original timeout/error cleanup, and shares process-wide admission
   and pending-cleanup quarantine with read-only work. The byte path owns no
   source descriptor; immutable storage capture has already completed. Capacity
   is released once only after confirmed exit. No second native parser/scheduler
   or cleanup workaround is introduced.
5. Only after parsing has finished, `publishCurrentExtraction` validates the
   immutable BLOB and atomically matches live ownership, version, revision and
   generation before writing observation/binding/pointer/audit. A material edit,
   replacement or newer generation rejects stale work. Failure never restores a
   historical observation as current. Parsing spans no write transaction.

The new byte helper is trusted server plumbing, not an upload API or a remote
caller-controlled extractor. The opt-in integration uses the existing standard
50MiB/100-page/16M-pixel/60-second limits and shared two-worker cap. There is no
new configurable public interface. Ordinary errors leave the newly started
internal generation pending with no current result, as in F3B2B.

## Compatibility and authority

The entire original `extractSavedDocument` implementation and private Worker
file are unchanged. The original service still returns its read-only observation
and performs no persistence. The new helper is appended to that module only to
reuse its actual Worker and resource state. Nothing calls the new integration
implicitly. The read-only function's original snapshot/no-mutation regression
remains intact.

`SERVER_PROCESSED` reports parser execution, not business authorization. Both
eligibility and execution authorization remain false in parser output and the
stored binding. Nested `analysis` stays opaque observation data. No activation,
confirmation/signature update, Case notes writeback or Key-in rule changes occur.
The legacy Worker generation-method string remains unchanged; the new parent
persists its observation without upgrading its trust.

The integration consumes immutable bytes and version metadata, not Case notes.
Standalone notes and the approved `policy_change.notes` exception continue to
work while parsing is in flight; their latest saved values are not overwritten
by publication. Material edits remain subject to the existing revision triggers.

## Bounded local verification

`tests/p0-v1-f3b2b-parser-integration.test.mjs` uses benign checked-in text-layer
PDF bytes and fresh independent temporary stores. It exercises normal real
Worker parsing/publication with exact BLOB/source hashes, six gold fields and
physical-page evidence; a newer generation allocated during real parsing;
normal same-byte replacement while real parsing is pending; and both independent
remarks paths during real parsing. Stale cases retain an explicitly labelled
historical storage fixture and prove no current fallback. That authored history
is not parser-accuracy evidence. Tests are serial, with only one real Worker
active at a time; no native crash/stress/fault input is generated.

One existing `SERVER_NATIVE application` test verifies the old read-only service,
including source-byte integrity, physical evidence and unchanged business data.
No broader rule suites, repeated notes matrix, real OCR, production templates,
old-version comparisons, formal desktop, live migration, build/CI, host crash
recovery or native crash closure are claimed. F3B2B retention/quota and external
filesystem/direct-database limitations still apply. A future production caller
and controlled schema setup remain separately unconnected.
