# P0-V1 synthetic PDF evidence tests

All names, addresses and dates are invented. No customer data is used. These
fixtures are input documents, not declarations that the application is correct.

Each PDF has a separate `.gold.json`: original-byte SHA-256, physical page count,
each page's authored lines, expected section ranges and field pages, missing
fields, conflicts and prohibited inferences. No new fixture contains a VIN.
`null` counts/amounts mean unspecified, never zero. The PDFs have real PDF object
tables and cross references. Scan pages contain only a raster image; they do not
hide text behind the image.

| Fixture | Purpose |
| --- | --- |
| application | Six explicit HAB values with physical page evidence |
| quote | Independent quote source with the same six values |
| scan | Image-only application; actual selected RapidOCR required for recognition |
| mixed | Native quote page 1 and image-only application page 2 |
| rotated | Application page with PDF `/Rotate 90` |
| conflict | Two different Effective Date values, other fields absent |

The six-page/two-report DASH PDF and independently authored claim gold are reused
from `../browser-acceptance-20261015/BrokerDesk_Synthetic_Test_Pack/`. Tests compare
claim number, date, amount, fault/party semantics and physical pages 3 and 6.
No page-text hash is treated as an original file SHA-256.

## Execution and limits

From the repository root on Node 24:

```powershell
node --experimental-transform-types --disable-warning=ExperimentalWarning --test tests/p0-v1-pdf-evidence.test.mjs
```

`tests/helpers/p0-v1-pdf.mjs` uses the installed PDF.js and its standard fonts,
plus its existing optional `@napi-rs/canvas` dependency. This Node adapter calls
production `pdfLayoutPage`, `analyzePdfPackage`, `extractPdfPage`, section discovery
and parsers. It is NOT the browser adapter/worker acceptance test.

The `PDF_STRUCTURE` tests deliberately provide an unavailable OCR transport;
they test rendered image pages and failure handling, not recognition accuracy.
`REAL_OCR` uses actual `requestRapidOcr` with the daily launcher's approved
process/project/user configuration. An unavailable engine fails these recognition
tests. No mock result is used as recognition evidence.

Round-trip tests use independent temporary Broker and Auditor databases. The
signature and named-insured checks use explicit synthetic human attestation;
they are not claims of automatic signature recognition. Duplicate filenames are
intentional. Field values, bytes, hashes, physical page evidence, mapped physical
and logical IDs and signature references are checked separately.

The DASH attachment round-trip does not prove confirmed Case/Reviewed Key-in
closure. Reconciliation into the HAB fixture produces an Auto subject association
blocker. The test checks that blocker and does not bypass it. Comprehensive Auto
claim/conviction/count -> confirmed Case -> Reviewed Key-in closure remains open.

Hash tests modify only temporary synthetic data. Missing-hash tests model legacy
persisted records by removing their original baseline; changed bytes remain a
valid PDF, independently reopened to verify the changed date. The supplementary
EXTRA document is not the signed application or the confirmed comparison quote.
The two stale-data assertions intentionally fail if the imported extraction stays
active. Browser VERIFIED interactions are NOT TESTED.

The authoring helper `tests/helpers/generate-p0-v1.mjs` is explicit and is never
run by the tests. It writes PDFs and gold from authored inputs, not parser output.
Raster glyphs depend on locally available Arial; regenerating on another system
may change hashes and requires visual review. Tests do not regenerate or rebless
gold. The checked-in fixture bytes (when approved) are the actual gold inputs.

## Current local OCR prerequisite

Configure the approved RapidOCR runtime and pinned local models as described in
[the adapter documentation](../../../local-server/rapidocr-adapter.md). These
tests perform no installation or downloads. The real tests require the selected
RapidOCR engine and fail clearly when it is unavailable.

```powershell
node --experimental-transform-types --disable-warning=ExperimentalWarning --test --test-concurrency=1 tests/local-rapidocr-engine-smoke.test.mjs tests/local-ocr-real-engine-app-path.test.mjs tests/p0-v1-pdf-evidence.test.mjs
```

## Retired Tesseract-only checks

After Tesseract was uninstalled, seven old checks were retired from the active
suite. Their common behavior assertions were preserved as follows.

| Old checks | Current coverage |
| --- | --- |
| F3A and F3B1 saved scan recognition (two) | Native/read-only and missing-OCR observation checks remain in those suites. Saved scan fields, bytes, pages and reopen are checked in the current real application-path test. The observation-only service was not given a new OCR integration. |
| Scan and mixed-PDF recognition (two) | Same fixture/gold assertions use real selected RapidOCR, including all six HAB fields, physical scan page, original SHA and manual-review status. |
| Image and rotated-image smoke (two) | local-rapidocr-engine-smoke.test.mjs checks actual text/geometry and preserves unverified rotation/manual confirmation or empty-result failure. |
| Mandatory uploaded-scan application path (one) | local-ocr-real-engine-app-path.test.mjs now uses the approved selected RapidOCR configuration, retaining original/upload evidence, parser references, source pages, persistence/reopen and no status upgrade. |

The old Tesseract engine-smoke file and mandatory-Tesseract command are removed.
Legacy runtime adapter unit tests with explicit doubles remain for compatibility.
Historical test reports retain their original observations.