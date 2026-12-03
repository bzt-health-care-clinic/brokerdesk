# Opt-in RapidOCR adapter

This adapter is disabled by default. It uses the existing /local-ocr endpoint and OCR action. No dependency installation, automatic download, settings update or additional UI action is included.

## Deployment configuration

Only after workplace approval and isolated Windows testing, supply all three server process variables:

- BROKERDESK_LOCAL_OCR_PROVIDER=rapidocr_onnx
- BROKERDESK_RAPIDOCR_PYTHON must be an absolute path to the approved interpreter.
- BROKERDESK_RAPIDOCR_MODELS must be an absolute local directory containing the three pinned ONNX files.

Missing configuration returns NOT_CONFIGURED. A configured runtime that cannot load the pinned dependencies/models returns OFFLINE. There is no fallback to a different provider after an explicit RapidOCR selection. With no provider setting, existing legacy behavior continues.

The worker requires RapidOCR 3.10.0 and ONNX Runtime CPU 1.32.0. Its model constants include SHA-256 values checked against the RapidOCR v3.10.0 default_models.yaml manifest:
https://github.com/RapidAI/RapidOCR/blob/v3.10.0/python/rapidocr/default_models.yaml

- en_PP-OCRv3_det_mobile.onnx
- en_PP-OCRv4_rec_mobile.onnx
- ch_ppocr_mobile_v2.0_cls_mobile.onnx

Provisioning must include a separately reviewed Windows-specific dependency lock, hashes, Python/Pillow/OpenCV prerequisites and enterprise permission to execute native libraries. No installation is performed by the application. A model or version mismatch fails before recognition. Models are explicitly local; Python socket connect/DNS/send/bind operations are refused, and ONNX Runtime telemetry is disabled. This Python guard is not an OS network sandbox. Native-library network behavior still requires an approved isolated offline deployment check.

## Contract

Only rendered PNG/JPEG pages up to 8 MB are accepted. Each worker invocation loads and checks the local models, uses CPU, is limited to 45 seconds for extraction, and returns bounded JSON with text, boxes and confidence. The service serializes page requests and removes its own temporary page after the invocation completes or fails. Worker health allows 30 seconds to load models.

The transport preserves rapidocr_onnx as the source identity. Page analysis remaps the worker's single rendered image to the original PDF physical page. Geometry orientation remains unverified. OCR result completion is advisory and requires manual review; signatures, business evidence and Ready/Keyed are not automatically confirmed.

## Verification boundary

tests/local-rapidocr-adapter.test.mjs uses explicit runner/fetch/PDF adapter doubles. It tests default opt-in behavior, identity, cleanup and retry, invalid/empty output, physical page 2, mandatory review, temporary DB persistence/reopen, original bytes and unchanged Case/signing/date state. Existing missing-engine app-path tests cover the ordinary unavailable/manual path.

The identical new Python worker was also executed in the isolated Linux proof environment with the already provisioned models. Health and the expected three synthetic English lines passed (2/2). No Python/OCR packages were installed or enabled on PC2.

Windows real-engine execution, normal launcher with approved RapidOCR dependencies, full browser workflow and OS-enforced offline validation remain deployment prerequisites. Linux proof and mocked Windows adapter tests do not establish Windows native-library approval.

## PC2 daily launcher configuration (2026-12-02)

Grace authorized persistent per-user RapidOCR after the successful PC2 synthetic trial. The daily broker:local/local launcher now reads %LOCALAPPDATA%/BrokerDesk/ocr.json when process/project OCR values are absent. The file accepts only version, provider, python and models. Explicit process/project settings take precedence. Invalid/unreadable settings disable OCR and preserve manual review.

PC2 install is %LOCALAPPDATA%/BrokerDeskTools/rapidocr-3.10.0. Its requirements-windows.lock pins all 21 distributions and their previously verified official PyPI hashes. Installation used --only-binary=:all: --require-hashes. Model hashes are checked by the worker at each startup. No recognition-time provisioning occurs.

Rollback: copy the install's ocr-disabled.json over %LOCALAPPDATA%/BrokerDesk/ocr.json, then close and open BrokerDesk normally. ocr-config-before.json records the exact earlier config state (it did not exist on this PC). Removing this newly created config restores the earlier launcher discovery behavior. Keep the install until no owned process is using it. No global PATH, machine policy or other app settings were changed.

The venv uses the already installed signed Codex Python 3.12.16 as its base. If a Codex runtime update removes that base path, the launcher may reuse the current already-installed signed Codex CPython 3.12.16 with the existing pinned site-packages and models. Recovery is limited to this known per-user install, requires the old base to be absent, checks the candidate Authenticode signature/version/architecture and real pinned OCR health, and passes package settings only to the BrokerDesk child process. It never rewrites ocr.json, pyvenv.cfg or global settings, downloads dependencies, or switches away from an existing denied/failing base. Explicit process/project settings and custom runtimes stay authoritative. If any check fails, ordinary OFFLINE/manual review remains available; a different Python ABI still requires separately approved reprovisioning.

BROKERDESK_LOCAL_FRONTEND_PORT permits a separate loopback frontend port for local validation. Omitting it retains the existing daily frontend port.

Verification: local-ocr-launcher-config plus the existing focused OCR checks passed 42/42. With all OCR overrides removed from the launcher parent, a real cold start read the durable user config, returned rapidocr_onnx ONLINE and passed seven isolated workflow checks for clean scan, embedded first page/scanned physical page 2, unreadable scan, original hashes and pending state after full DB reopen. Testing uses the real Node PDF.js renderer and backend upload/parse path; frontend HTTP readiness was checked. Browser button/desktop acceptance and OS-enforced offline tracing remain separate.
A second normal launcher run with explicit missing-runtime process overrides passed 5/5 checks: OFFLINE, NEEDS_OCR, unchanged original, NEEDS_REVIEW after reopen, and no Case/signature/date upgrade. Durable config was not changed by this negative run.

## 2026-12-03 runtime compatibility follow-through

The normal no-override broker launcher was cold-started against disposable storage and loopback ports. Real RapidOCR recognized the synthetic saved scan, retained physical page 1, exact original bytes and NEEDS_REVIEW after database reopen, with no signature/date/Ready/Keyed upgrade. This is a backend application-path check with frontend readiness, not new browser/desktop acceptance. The adapter carries its explicitly scoped environment to both health and recognition; incompatible or unavailable providers remain OFFLINE and do not auto-confirm anything. The focused environment regression uses a runner double and is not itself real-engine evidence.
