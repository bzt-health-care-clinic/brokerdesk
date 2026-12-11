# F3A: read-only Node extraction feasibility

This is a test prototype, **not a P0 fix or a production trust credential**.
Nothing imports this helper from production. Existing active/VERIFIED, HTTP,
database schema, import/retry/discard and signature rules are unchanged.

## Actual execution chain

`LocalRepositories.documentPath(documentId)` resolves the saved row and path.
The helper also checks the expected Case ID. It opens that file, reads bytes once
through a descriptor and constructs a Node `File` from the captured bytes.
It does not accept an absolute client path. Stored parsed JSON, cached pages,
classification, manual sections, submitted hashes and submitted field values are
not inputs to the parser. A neutral filename prevents filename hints from
supplying classification answers.

The existing test Node PDF adapter uses real PDF.js and `@napi-rs/canvas`, already
installed with this project. It calls production `pdfLayoutPage`. Production
`analyzePdfPackage` then invokes `extractPdfPage`, `discoverLogicalSections`,
`parseSections` and the existing insurance parsers. No second field grammar was
introduced. No BrowserPdfPageAdapter or browser worker was claimed to run.

The Browser adapter's Vite worker/raw imports, `window`, `document.createElement`
and HTML canvas cannot be used unchanged in plain Node. The generic page adapter
interface allows the actual parsing modules to run without those browser APIs.
`BrowserFileStore`, despite its name, is a Map and works with Node's File.

## Test-only relationship object

The returned object has `prototype_schema_version: 1`,
`processing_status: SERVER_PROCESSED`, `test_only: true`,
`business_evidence_eligible: false`, and `execution_authorized: false`.
It is never passed to activeParsedSources or persisted as production provenance.

* A: `captured_file_sha256` is SHA-256 of the buffer actually read from the saved file.
* B: `persisted_upload_sha256` is taken verbatim from the raw persisted record;
  missing stays null and mismatch is reported. The helper never calls the
  read-time fallback in listDocuments to obtain B. Historical B is not called trusted.
* C: `extraction_input_sha256` hashes those same captured bytes used by PDF.js.
* D: `page_cache_hashes[].page_cache_hash` retains the production page-cache hash,
  separately labelled and never substituted for A/B/C.

Each parsed source has its physical Document ID, derived Logical Section ID,
section revision, physical start/end pages, C and an extraction revision. The
revision is a digest of input identity, parser/extraction versions and an actual
parsed-output digest; it is not a signature or an unforgeable receipt. Fields
carry the production evidence including physical page, text and bounding box
when available. `LOCATED` means the reported page exists and lies in the section;
it does not prove semantic correctness. Missing or out-of-range pages are
`UNLOCATED`, never filled from the section's first page.

The prototype deliberately discovers sections afresh. It does not demonstrate
production manual section edits, withdrawn source policy or manual correction
integration. Those policies must not be bypassed when implementing F3B.

## Actual results on Windows / Node 24.21.0

Command from repository root:

```powershell
node --experimental-transform-types --disable-warning=ExperimentalWarning --test --test-concurrency=1 tests/p0-v1-f3a-server-pdf.test.mjs
```

**14 tests: 11 PASS / 2 FAIL / 1 SKIP.** Both failures intentionally preserve the
existing P1 facts; they are not skipped, filtered or rewritten into passing
expectations. The original 17 files and assertions were not modified.

| Sample/path | Observed result |
| --- | --- |
| Native Application | All six gold fields and physical page 1 match |
| Native Quote | Six fields match; Document, SHA and Section remain distinct from Application |
| Rotated PDF | Six fields and physical page map match; horizontal table geometry is not promised for rotated text |
| Mixed PDF | Native page 1 parsed; image page 2 NEEDS_OCR; overall NEEDS_REVIEW |
| Pure scan | No parsed sources, NEEDS_OCR; not treated as blank or successful extraction |
| Six-page DASH | Sections 1–3 and 4–6, claim pages 3 and 6; dates, amounts, party role and fault match existing gold |
| File replaced | Fresh parse returns 2010-02-02; old 2020-06-01 cache remains stored but is not used by this prototype |
| Forged JSON | Fake old date, page 999, fake section/Document IDs and fake SHA ignored by parsing; false persisted B reported as mismatch |
| Missing historical B | Fresh read-only parse works; B remains missing in database; no historical credential is written |
| Invalid Case/path | Cannot choose another Case's file or an arbitrary absolute path |
| Conflicting dates | **FAIL/P1**: PARSED, first date 2026-10-16 selected, warnings empty |
| DASH licence page | **FAIL/P1**: normalized licence value has no physical page, reported UNLOCATED |
| Synthetic TXT | Existing LocalTextProvider/ingestFiles run in Node and extract date with text page 1 |
| Actual Tesseract | **SKIP**: actual health NOT_CONFIGURED; no mock recognition output |

Every normal inspect operation is surrounded by a snapshot of all SQLite table
contents and the bytes of documents/temp/packages. These snapshots are equal
before/after, including the two P1-failing operations. Fixture setup deliberately
creates temporary synthetic data; inspection itself does not write business data.
No production database, real customer file or system software installation was used.

## Format support boundary

* Native PDF: actual Node parsing demonstrated on the listed fixtures.
* Image PDF: actual Node rendering demonstrated; OCR recognition NOT TESTED.
* PNG/JPEG: existing server requestLocalTesseract can accept these inputs, but
  recognition is NOT TESTED without Tesseract 5 and English model.
* TXT: actual LocalTextProvider execution demonstrated.
* CSV/JSON/XML/MD: source code admits these as plain text. No dedicated structured
  file importer or accuracy claim; format-specific behavior NOT TESTED here.
* TIFF/WebP and other image types: browser OCR preprocessing includes DOM/canvas;
  no independent Node conversion/recognition verified here.
* DOCX/XLSX/PPTX and other Office formats: no supported independent extraction
  path was established by this investigation; NOT TESTED, not claimed supported.

## F3B safety design still required — not implemented

1. **TOCTOU:** A and C refer to the same captured buffer, not two path reads.
   Descriptor/path stat and row comparisons detect ordinary observed changes.
   This is not atomic protection against all concurrent replacement, symlink,
   metadata restoration, in-place rewrite or replacement after the final check.
   A production design needs controlled immutable file versions and a server-owned
   Document version/CAS check before persistence. Parsing should not keep a long
   SQLite write transaction open. Same-machine malicious processes and direct DB
   edits are outside this prototype's guarantee.
2. **Atomic result/version persistence:** compute outside the transaction, then
   recheck expected Document/version/section state and persist output plus source
   binding in one transaction; refuse changed or unknown versions. A current path
   hash alone cannot resolve races if external file writers remain allowed.
3. **Write ownership:** ordinary updateDocument must not create, replace or copy
   server provenance from client JSON. Client corrections need separate attributed
   values and cannot inherit the previous server extraction's status. No current
   HTTP or repository security boundary was changed or tested as fixed.
4. **Reconfirmation:** new extraction revisions cannot silently inherit invalidated
   signature, Ownership or Reviewed Key-in confirmations. Existing completed import
   and audit records must remain intact; a new extraction is not an audit rewrite.
5. **OCR:** the helper's only OCR input is a page rendered by the Node adapter from
   captured stored PDF bytes. It calls requestLocalTesseract directly, not the HTTP
   endpoint for arbitrary client images. Production must record derivative page,
   hash, dimensions and engine/model/configuration with the source version.
6. **Semantic correctness:** server execution proves where this prototype got its
   input, not that every result is right. The two P1 failures demonstrate this.
7. **Cross-workstation BDZIP:** a hash/revision object can itself be forged by a
   client. Future export/import validation must distinguish byte consistency from
   verified execution origin; no cryptographic or remote Broker authenticity
   guarantee has been implemented by this helper.

Candidate minimal production files for a separately reviewed F3B:

* New server PDF adapter/extraction service, reusing existing page/parser modules.
* `local-server/repositories.mjs` for stored-version access, controlled atomic
  provenance persistence and rejecting provenance writes through ordinary updates.
* `lib/extraction-types.ts` for the separately specified production binding/state.
* A reviewed invocation path in `local-server/server.mjs` and its client caller;
  this prototype has no production endpoint and makes no HTTP integration claim.
* Subsequent enforcement in `lib/active-evidence.ts`, the legacy baseline function
  in `local-server/database.mjs`, and BDZIP validation/remapping in
  `local-server/submission-service.mjs` is necessary for the eventual P0 fix.

This list is a dependency boundary, not authorization to implement those changes
now. No DDL, migration, business transaction, lock or recovery operation changed.
TypeScript, full regressions, browser acceptance and real cross-process races were
not run in this prototype-only turn. P0 remains present in production.
