# Current CI provisioning update (December 7)

The dedicated ci/brokerdesk-ocr-* candidate now provisions the specifically approved Astral Windows x64 CPython 3.12.16 archive, all 21 hash-pinned official wheels and the three pinned models in GitHub-hosted runner-owned temporary storage. See [HOSTED-CI-CANDIDATE.md](HOSTED-CI-CANDIDATE.md) for the exact sources, attestation/hash checks and mandatory real OCR gates. No repository path variables, prepared runner or workstation installation is required for these two jobs. Their paths are written only to the job process environment. The older provisioning boundary below records the earlier local-only state and is superseded for this dedicated CI branch. A hosted pass still requires an actual successful run; prior local results are not that evidence.

# OCR CI prerequisites

## Local evidence and hosted boundary

The source candidate uses the existing approved PC2 local RapidOCR through the ordinary launcher. It includes no interpreter, wheel, model, private OCR configuration or machine path. tests/ocr/requirements-windows.lock is a generic 21-distribution name/version/SHA-256 lock copied from the approved installation. Its 21 installed versions matched locally. This pass did not independently redownload or revalidate every artifact from PyPI.

Hosted CI has not run for this candidate. Read-only queries of published c651990 for push, pull_request and workflow_dispatch returned no runs. That is not a statement about other commits or a new workflow execution. The candidate is unpublished. Existing branch/path triggers are unchanged; a future authorized publication must select the intended workflow/ref explicitly.

The Windows jobs deliberately fail if the approved OCR prerequisites are absent. Repository path variables alone do not install them. A fresh windows-2022 hosted VM has not been provisioned or approved by this task. No repository settings, runner image or secrets were changed.

## Required provisioned inputs

- Windows x64 CPython 3.12 compatible with the reviewed wheel set. PC2 used 3.12.16. Its Codex interpreter path is not portable and must not be copied into CI settings.
- All 21 exact wheels in the generic hash lock, including RapidOCR 3.10.0, ONNX Runtime CPU 1.32.0 and opencv-python-headless 5.1.0.95. This is a Windows/CPython-specific lock.
- The three exact ONNX files and hashes in local-server/rapidocr-worker.py. Hashes are checked before every health/recognition invocation. Existing model provenance is recorded in local-server/rapidocr-adapter.md and the RapidOCR v3.10.0 manifest. No new model/provider source is introduced here.
- Permission to execute the approved native libraries on the selected runner. Missing permission stays a prerequisite; do not add exemptions or alter security settings.

Provisioning is separate from application operation. The owner can supply an approved Windows wheelhouse/model bundle with reviewed hashes, or an approved prepared runner image. Do not upload PC2's installed environment or configuration. Authorized provisioning can use an isolated environment with pip --no-index --find-links <approved-wheelhouse> --only-binary=:all: --require-hashes -r tests/ocr/requirements-windows.lock. This was not executed on a hosted runner in this pass. If a compatible wheel is unavailable, stop rather than substitute a version or source build.

## Process-only contract and mandatory gates

Set BROKERDESK_LOCAL_OCR_PROVIDER=rapidocr_onnx and absolute runner-local paths BROKERDESK_RAPIDOCR_PYTHON / BROKERDESK_RAPIDOCR_MODELS after provisioning. Workflows read the two repository path variables. No .env files or production data belong in these jobs.

Run the configured interpreter with local-server/rapidocr-worker.py --models <absolute-model-directory> --health. Require provider rapidocr_onnx, version 3.10.0, runtimeVersion 1.32.0 and modelLoaded true. Then run:

    node --experimental-transform-types scripts/prepare-test-fixtures.mjs
    node --experimental-transform-types --test tests/local-rapidocr-engine-smoke.test.mjs tests/local-ocr-real-engine-app-path.test.mjs
    node scripts/run-step5b-tests.mjs
    node --experimental-transform-types tests/browser-acceptance.mjs

These real-engine gates cannot be replaced by doubles, skips or a silent provider fallback. Recognition uses only local pinned models, and the Python worker refuses network socket operations. This is not a claim of OS-level isolation or native-library offline tracing.

The A-E browser job needs the pinned Playwright 1.51.1 API selected from the locked Next peer baseline and Windows Edge. Local validation used existing Edge and task-local Playwright. Additional Chromium jobs have separate provisioning and evidence. No browser binary was installed on PC2 by this pass.

## Next authorized hosted action

The owner must approve/provision the pinned wheel/model bundle or runner image, record origins/hashes and compatibility, configure paths, then manually dispatch the workflows on the final published ref after publication is authorized. Preserve a real-engine failure if prerequisites are missing. Local results do not establish hosted or rollout acceptance.
