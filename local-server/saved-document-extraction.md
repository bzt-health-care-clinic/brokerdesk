# Internal read-only saved PDF extraction (F3B1)

`extractSavedDocument(repository, caseId, documentId, limits?)` is an internal
Node 24 function, not an HTTP endpoint. It accepts no client parsed JSON, file
path, SHA, section or processing-status claims. Only four decreasing resource
limits are accepted as options. The repository object is trusted server code,
not an authenticated user or a remote object.

## Execution and output

1. Resolve the live Document through `documentPath`, check Case ownership and
   live Case existence, canonical storage-root containment and regular-file type.
2. Open a descriptor, capture bounded bytes once, check descriptor metadata, and
   calculate SHA-256 over that same buffer. Do not call `listDocuments`, which
   currently has a legacy hash-filling path. Read the upload hash directly from
   the saved row for observation only.
3. Pass captured bytes and internal Document ID to a private Worker. The Worker
   creates a new analysis record; it does not merge persisted parsed JSON,
   manual sections, dates, page numbers, hashes or confirmations.
4. Production Node PDF.js adapter -> `pdfLayoutPage` -> `analyzePdfPackage` ->
   `extractPdfPage` -> `discoverLogicalSections` -> `parseSections` and existing
   insurance parsers. There is no second set of insurance parsing rules.
5. Return physical pages, discovered sections, section revision and field/event
   evidence. Missing physical page evidence remains `UNLOCATED`. Existing parser
   warnings and failures are preserved. No result is persisted.
6. Before returning, recheck the repository row, live Case, canonical path and
   descriptor/path metadata. Reject changed or unknown versions.

`captured_file_sha256` and `extraction_input_sha256` describe this captured buffer.
`persisted_upload_sha256` is only the historical stored value, possibly missing
or supplied by an old migration; its equality does not establish historical
trust. Page cache hashes remain separately named. The extraction revision hashes
the input, Document ID, parser versions and selected parsed output; it is an
observation identifier, not a signed credential or database revision.

`SERVER_PROCESSED` means this Node implementation ran. Both
`business_evidence_eligible` and `execution_authorized` are always false, including
when the reused parser reports `PARSED`. Never persist the nested `analysis`
object as trusted evidence, or feed this result into business authorization.
The existing P0 active-evidence vulnerability remains outside this change.

## Runtime and deployment

The plain-JavaScript public entry works under the existing plain Node launch.
Its Worker explicitly enables Node 24 TypeScript transformation for the reused
production `.ts` modules. It does not import `tests/helpers`.

The existing locked `pdfjs-dist` 5.4.624 uses its legacy Node build and its own
`standard_fonts`, `cmaps` and `wasm` directories, resolved from its package root.
`@napi-rs/canvas` 0.1.100 is promoted from an optional transitive dependency to an
explicit direct dependency without changing its locked archive or integrity.
Its platform-specific native binary must be installed. Adapter startup verifies
native canvas allocation and the bundled Liberation Sans font. Missing loader,
native binary or font errors fail explicitly. Fresh installation on another
machine and all Windows architectures are not verified by the local tests.

Limits: 50 MiB captured input, 100 physical pages, 16 million rendered pixels,
8 MiB encoded OCR image, 60 seconds, at most two Workers per process, 256 MiB
Worker old generation and 32 MiB young generation. Callers may lower the first
four configurable limits (input bytes, pages, pixels, deadline). These are not
an OS memory sandbox: native PDF/image allocations, other processes and complete
host exhaustion remain outside the guarantee. A deadline terminates the Worker;
native crashes and termination during a real OCR subprocess are not validated.

Without a configured real OCR engine, scanned pages remain failed/NEEDS_OCR and
the package needs review. Rendering failures also remain failures. Real OCR is
not validated by native-text tests. This service accepts only saved PDFs;
independent Node extraction of images and Office formats is not implemented.
The separate pre-existing text ingestion test is not evidence of such support.

## Read-only comparison for older HAB application extractions

`compareSavedHabPdf` is an opt-in internal diagnostic for one saved PDF, not
a migration. The internal synthetic-development endpoint remains available
for tests behind the existing origin and session checks. The attachment
panel does not offer a comparison button.
It uses a fresh server extraction and compares
four date fields where both observations are attributable to a physical
embedded-text page. It reports field names and change flags, not field values.
Missing, ambiguous, manually corrected, and OCR-only observations are not
treated as confirmation. A matching stored hash or no difference in the
checked fields does not prove historical provenance. No result is persisted,
no active evidence is changed, and no Case status or confirmation is updated.

## Version and persistence boundary for F3B2 (not implemented)

One captured buffer prevents hashing one read and parsing a second read. File
size/timestamp/inode and repository comparisons detect ordinary concurrent
replacement, but are not a complete TOCTOU defense. Metadata restoration,
path/junction races, changes after the final check, malicious local processes
and direct database edits are not proven safe. No long SQLite write transaction
is held while parsing.

F3B2 needs a server-owned immutable Document version/revision and extraction
generation. Capture must bind bytes to that version; the short final transaction
must conditionally match the same version and atomically persist results plus
their source binding. Mutable file paths require a controlled replacement
protocol or immutable content storage; a database comparison alone cannot lock
external filesystem writes. If the condition fails, reject the computed result.
Ordinary `updateDocument` must not create/overwrite reserved server credentials.
Human edits and re-extraction must not inherit old confirmations/signatures.
OCR input must continue to be rendered from the captured PDF's physical page.
Server execution establishes input provenance, not semantic accuracy.

F3B1 changes none of these persistence rules, HTTP routes, business records,
active-evidence rules, migrations or BDZIP/recovery transactions. No trust
credential is issued, and no F3B2 implementation is included.

## Windows native renderer lifetime follow-through (2026-12-03)

Before starting the first extraction Worker, the scheduler lazily loads an independent host reference to the existing canvas native module on Windows. It remains held through Worker drain; no JS objects are shared between isolates, no dependency is upgraded and the two-job limit is unchanged. Success still requires one result plus natural exit 0; existing deadline, quarantine and single resource-release rules remain. The native lifecycle tests check host ownership after drain and actual overlap of two ordinary Workers.

Normal synthetic module metadata showed Skia loaded inside a Worker and absent after its last exit before this change. This establishes the unload boundary, not the exact historical access-violation instruction or faulting module. Existing Application/WER metadata supplied no matching native stack. Treat this as a bounded lifetime mitigation until the historical native exit has sufficient causal evidence; passing finite runs alone does not close its root cause. No fault-inducing input, native crash reproduction, test suppression, retry or forced serialization was added.
