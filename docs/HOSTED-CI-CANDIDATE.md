# Hosted Windows OCR acceptance candidate

## Scope and approval

The CI branch combines the validated 44-path source-only delivery with the focused hosted-CI adapter. Its public baseline is c651990310421bd6417eb397ec1cbbf1ce394f71. Application startup, evidence eligibility, normal Upload/Re-read/background saves, Ready/Keyed rules and package locks are unchanged by the CI adapter. No live Re-extract activation, legacy business database migration, workstation installation or configuration is included.

The owner explicitly approved the Astral Windows x64 CPython 3.12.16 build solely for GitHub CI on December 7. The previous interpreter-source hold is superseded by this specific approval, not by a version downgrade or a different unreviewed distribution. Both workflow jobs use standard GitHub-hosted windows-2022; no runner registration, repository setting or secret change is required.

## Exact publisher source and integrity

- Publisher: astral-sh/python-build-standalone.
- Immutable release: [20261201](https://github.com/astral-sh/python-build-standalone/releases/tag/20261201), published 2026-12-01.
- Publisher source/workflow commit: f629dd15aab2fc16cfaf0ac089b620702e08d379.
- Exact asset: cpython-3.12.16+20261201-x86_64-pc-windows-msvc-install_only.tar.gz.
- SHA-256: 67d952ecde2c1e0b8d1ccc2912944e44399a7b6d67e5d23184d63c8ae6e8f4fa.

The release asset API digest and separately fetched publisher SHA256SUMS both match that exact archive. Publisher attestations exist for the same SHA-256, including SLSA provenance with the release.yml workflow and the source commit above. Reading those statements is not cryptographic verification. On the hosted runner, the script first downloads the archive with normal HTTPS, verifies its bytes, then requires successful gh attestation verify against that repository, signer workflow and exact signer/source commit before extracting or executing Python. No certificate, policy or verification bypass is used. Publisher provenance identifies the publishing workflow; it does not independently certify every upstream build step.

Only the supported baseline x86_64-pc-windows-msvc distribution is selected. Before dependency installation its actual interpreter must report CPython 3.12.16 and 64 bits. The existing wheels target cp312 Windows x64, compatible abi3 or pure Python; the actual native dependency/worker health and real recognition gates must still succeed on that runner. An archive or metadata match alone is not an OCR acceptance result.

## Reproducible CI provisioning

scripts/ci-ocr-sources.json contains only public metadata: the exact Python asset, 21 reviewed wheel filenames/URLs/hashes, and the existing three model URLs/hashes. All wheel pins were reconciled with official PyPI metadata; all model pins with RapidOCR v3.10.0's official registry. No binary, model, customer document or machine configuration is committed.

scripts/provision-ci-ocr.mjs refuses execution outside GitHub-hosted Windows, the intended repository and an explicitly named ci/brokerdesk-ocr-* branch push/manual run, or a same-repository pull_request from that prefix to main. The latter reads only the GitHub event head/base identity, requires the merge ref plus matching head/base variables, and refuses forks, other bases/branches and self-hosted runners. It creates a new directory inside RUNNER_TEMP and:

1. Verifies the Python archive SHA and cryptographic publisher attestation before extraction/execution.
2. Confirms the exact interpreter version/ABI.
3. Downloads the 21 exact official wheel URLs, verifying every SHA before use.
4. Installs only that wheelhouse with pip --no-index --only-binary=:all: --no-deps --require-hashes and the existing lock. It does not resolve or fetch alternative packages.
5. Downloads only the three pinned models from the versioned official ModelScope registry, checking every SHA.
6. Runs the existing metadata/model/production-worker health gate, then sets process-scoped paths through GITHUB_ENV for later steps in that job. No repository variable, user setting, PATH or normal launcher default is changed.

The built-in github.token is supplied only to the provisioning step for public attestation verification. It is never stored in source or reported. Both jobs retain contents:read. Missing artifacts, attestation, runtime, permissions, hash/version match or worker health fail the job; there is no fallback, continue-on-error, skip or alternate provider to turn a failure green. Network provisioning is separate from recognition, whose worker uses only the pinned local models and refuses Python socket operations. This is not a claim of an OS network sandbox.

## Actions entry and true OCR gate

Both .github/workflows/step5b-acceptance.yml and browser-acceptance-readiness.yml accept a push to ci/brokerdesk-ocr-*. This works without a main merge and is the intended entry; workflow_dispatch availability on a non-default branch must not be assumed.

Provisioning is followed by scripts/verify-ci-ocr.mjs and mandatory real tests:

    node --experimental-transform-types --test tests/local-rapidocr-engine-smoke.test.mjs tests/local-ocr-real-engine-app-path.test.mjs

Those tests require actual recognition, saved original bytes, physical page/source provenance and NEEDS_REVIEW after reopen, without automatic signature or Ready/Keyed changes. The browser A-E gate separately requires genuine OCR through the ordinary isolated launcher. The Step5B manifest count guard and current Open/Re-read/Replace/More controls are retained; retired Tesseract is not restored.

Only fixed provisioning metadata is uploaded: source/version/hash identities, attestation success, artifact counts and worker readiness. That report deliberately says recognitionPerformed false. Recognition success must come from the subsequent real tests and actual run/job logs. Synthetic A-E reports/traces are separate. No runtime/model archives, installed environment or user data are uploaded as artifacts.

## Verification boundaries

Accepted branch focused readiness/provisioning checks: 33 passed, zero failed/skipped, exit 0. The local release-candidate adds two ordinary event-context regressions for the same-repository main PR path; its new exact result is reported separately. Positive runtime/health and artifact transport use explicit doubles; digest/exclusive-file cleanup and real CLI refusal are ordinary local checks. No Astral runtime was downloaded, installed or executed on the workstation. YAML/embedded PowerShell syntax and outgoing source/privacy/history are reviewed separately before push.

The preserved earlier application evidence is 1,079/1,079 Node checks and A-E five scenarios/36 checks on Windows with synthetic data; it was not repeated for this CI-only addition. Hosted run IDs, results, real OCR and artifact evidence must be recorded after the actual run. No hosted pass, desktop/rollout acceptance or historical native Worker crash root-cause closure is inferred from local checks.

## Licensing and provenance limits

RapidOCR engineering code is Apache-2.0; its MODEL_LICENSES.md separates PaddleOCR model copyrights. Official PaddlePaddle cards declare Apache-2.0 for the relevant detection family and English recognition model; exact converted ONNX byte identity comes from the RapidOCR registry hashes, not those model cards. Python includes its upstream/component notices; the archive is not rewritten or redistributed in this repository. Wheel metadata declarations are below. Retain bundled native-library notices when provisioning; metadata checks do not constitute an independent legal audit.

- https://github.com/RapidAI/RapidOCR/blob/v3.10.0/python/MODEL_LICENSES.md
- https://github.com/RapidAI/RapidOCR/blob/v3.10.0/python/rapidocr/default_models.yaml
- https://github.com/RapidAI/RapidOCR/blob/v3.10.0/LICENSE
- https://huggingface.co/PaddlePaddle/PP-OCRv3_mobile_det
- https://huggingface.co/PaddlePaddle/en_PP-OCRv4_mobile_rec
| Distribution | Version | Publisher-declared license |
| --- | --- | --- |
| certifi | 2026.11.20 | MPL-2.0 |
| charset-normalizer | 3.5.3 | MIT |
| colorama | 0.4.6 |  |
| colorlog | 6.12.0 | MIT License |
| flatbuffers | 25.12.19 | Apache 2.0 |
| idna | 3.20 | BSD-3-Clause |
| numpy | 2.5.5 | BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0 |
| omegaconf | 2.4.0 |  |
| onnxruntime | 1.32.0 | MIT License |
| opencv-python-headless | 5.1.0.95 | Apache 2.0 |
| packaging | 26.4 | Apache-2.0 OR BSD-2-Clause |
| pillow | 12.2.0 | MIT-CMU |
| protobuf | 7.36.2 | 3-Clause BSD License |
| pyclipper | 1.4.0 | MIT |
| PyYAML | 6.0.4 | MIT |
| rapidocr | 3.10.0 | Apache-2.0 |
| requests | 2.34.2 | Apache-2.0 |
| shapely | 2.2.0 | BSD-3-Clause |
| six | 1.17.0 | MIT |
| tqdm | 4.70.1 | MPL-2.0 AND MIT |
| urllib3 | 2.8.0 | MIT |
