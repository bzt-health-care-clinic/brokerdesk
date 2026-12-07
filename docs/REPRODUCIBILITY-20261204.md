# B1-B4 reproducibility closeout

Candidate base: published c651990310421bd6417eb397ec1cbbf1ce394f71 plus the preserved 13-file correctness repair and the scoped delivery changes below. This candidate is an isolated temporary source copy. The original repository and repair repository were not edited, staged or committed. No remote change, hosted workflow, merge or deployment was performed.

## Results

| Gate | Actual local result | Boundary |
| --- | --- | --- |
| B1 | Retired Tesseract provisioning/test references removed from the affected CI workflows. An explicit reviewed 18-file Step 5B manifest replaces the stale count. Prior 306 Step 5B checks and mandatory 3 real RapidOCR checks passed, and these test files are included in the final full run. Three workflow YAML files parsed. | Hosted CI has not run. Approved pinned Windows OCR provisioning is still required. No real-engine gate was skipped or replaced by a double. |
| B2 | All eight formerly unavailable A-E files now have source-authored fictional replacements and independent semantic gold. The original DASH licence p1/p4 and event p3/p6 assertions remain. | Replacement hashes identify these generated files, not the unavailable original archive. |
| B3 | A new source-only candidate started without generated PDF/image/gold inputs. test:fixtures produced 26 outputs, with identical hashes on repeat generation on this Windows renderer. | Dependencies were reused via the already installed locked node_modules. This was not a new npm ci. Cross-platform font/render byte equality is not claimed. |
| B4 | Final complete A-E run on the clean candidate passed all five scenarios and 36 checks, exit 0. It used the ordinary local launcher, fresh stores and headless Windows Edge. Current Open/Re-read/Replace/More controls are preserved. Explicit re-read repeats raster OCR; reload/switch adds none. | No visible desktop, Windows native-picker input, OS restart, commercial-template acceptance or release acceptance was performed. |

The final Node run executed 82 files: 1079 tests, 1079 passed, zero failed, skipped or cancelled, exit 0. TypeScript semantic check and normal Windows production build both exited 0. Three additional existing layout/signed-application parser scripts passed. The searchable-fixture contract passed. Counts overlap and must not be added together.

Final browser OCR: 6 real local RapidOCR page requests; 1 deliberately declared provider-failure response. No successful OCR output was stubbed. The health gate required rapidocr_onnx ONLINE. This does not establish OS-level network tracing or certificate/signature authenticity.

## Preserved failures and scoped corrections

The earlier 1,078/1,079 run with the old getCase assertion remains preserved. The retry-final-failure assertion now distinguishes hidden ordinary getCase/list visibility from the internally retained reserved Case, package ownership, pending recovery row, unchanged physical archive, locks and absence of success/Inbox/audit output. Seven recovery files passed 73 tests after that assertion-only correction.

The first final-candidate full run exited 0 with 1,078 passed and one skipped. Its missing-engine test inherited the configured engine. That test now explicitly selects an unconfigured RapidOCR in its own child process, runs all upload/render/HTTP/persist/reopen/manual-review assertions, and has no conditional skip. The focused test passed, then the final full run above passed without skips. Product behavior and daily OCR settings were unchanged.

Earlier A-E logs retain their failures. The fixes were limited to real fixture text, asynchronous test synchronization and current workflow expectations. B uses the current readonly date summary when dates are unverified and asserts no Ready/Keyed upgrade. D exercises manual evidence withdrawal through a normal Policy Change Case, independent of new-business date authorization, and checks retained manual decisions/evidenceReview. It does not bypass the new-business date gate.

## Exact commands

    node --experimental-transform-types scripts/prepare-test-fixtures.mjs
    node --experimental-transform-types tests/searchable-pdf-fixtures.ts
    node node_modules/typescript/bin/tsc --noEmit
    node scripts/run-framework.mjs build
    node --experimental-transform-types --disable-warning=ExperimentalWarning --test --test-concurrency=1 --test-reporter=tap tests/*.test.mjs
    node --experimental-transform-types tests/browser-acceptance.mjs
    node --experimental-transform-types tests/layout-parsers.mjs
    node --experimental-transform-types tests/layout-boundary-safety.mjs
    node --experimental-transform-types tests/signed-application-ocr.mjs

The full-run wrapper resolves precisely the normal launcher's approved local OCR selection and sets only disposable storage for the test process. Browser testing uses the actual ordinary local launcher with isolated ports/storage, existing Edge, and task-local Playwright 1.51.1. No browser binary or OCR runtime was installed by this pass. The generated test-tool/cache directories are ignored and excluded from the source inventory.

## Hosted CI prerequisite

See [OCR CI prerequisites](OCR-CI-PREREQUISITES.md). The generic 21-distribution Windows wheel hash lock matches the approved local installed versions. Runtimes, wheels, models and machine settings are not included. Stock hosted Windows provisioning is not established; path variables alone do not provide a runtime. An authorized owner must provide an approved pinned bundle or prepared runner, configure the two runner-local paths and dispatch the workflows on an authorized published ref. No settings or runner changes were made here. Earlier read-only queries of c651990 returned no push/PR/manual workflow runs; that is separate from local validation.

## Safe source inventory

44 allowlisted paths total: 13 preserved repair paths, 21 delivery-modified paths and 10 added delivery paths. No customer/real documents, original binary fixture pack, generated assets, OCR models/runtime, databases, environment/config files, logs, traces, profiles or artifacts belong in this candidate source change set. A private external path/hash manifest records the exact files. Generated outputs remain ignored.

### Delivery-modified paths

- .github/workflows/browser-acceptance-readiness.yml
- .github/workflows/parser-source-snapshot.yml
- .github/workflows/step5b-acceptance.yml
- .gitignore
- docs/SOURCE-DELIVERY.md
- local-server/synthetic-saved-pdf-development.md
- package.json
- tests/acceptance/harness-state.mjs
- tests/acceptance/runtime.mjs
- tests/acceptance/scenarios.mjs
- tests/browser-acceptance-preflight.mjs
- tests/browser-acceptance.mjs
- tests/dash-licence-page.test.mjs
- tests/helpers/p0-v1-pdf.mjs
- tests/local-ocr-missing-engine-app-path.test.mjs
- tests/p0-v1-f3a-server-pdf.test.mjs
- tests/p0-v1-f3b1-saved-extraction.test.mjs
- tests/p0-v1-f3b2b-launcher.browser.mjs
- tests/p0-v1-pdf-evidence.test.mjs
- tests/retry-interrupted-import.test.mjs
- tests/searchable-pdf-fixtures.ts

### Added delivery source paths

- docs/OCR-CI-PREREQUISITES.md
- docs/REPRODUCIBILITY-20261204.md
- scripts/prepare-test-fixtures.mjs
- scripts/run-step5b-tests.mjs
- tests/helpers/generate-browser-fixtures.mjs
- tests/helpers/generate-repro-fixtures.mjs
- tests/helpers/headless-edge.mjs
- tests/helpers/playwright-runtime.mjs
- tests/ocr/requirements-windows.lock
- tests/step5b-files.json

The separate 13-path repair inventory and its business scope remain in REVIEW-CORRECTNESS-20261204.md. Original branch/HEAD/status/index and all 13 repair hashes matched the saved baseline. The historical native Worker 0xC0000005 root cause remains unconfirmed; serial passing regression is not a root-cause closure, and this task ran no crash campaign.

Private logs: bd-final-full.tap and bd-final-full-exit.json preserve the earlier skip; bd-final-full-2.tap and bd-final-full-2-exit.json record the final full run; bd-clean-ae-final.log and its candidate-local results.json record the final complete browser run. No such artifacts are included in source.
