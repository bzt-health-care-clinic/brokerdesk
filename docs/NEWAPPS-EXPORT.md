# NewApps originals ZIP and English email subject

Activity: implemented in the current local working tree. Before the subject-candidate fix below, the latest completed ordinary full rerun passed: 83 Node test files / 1,078 pass / 0 fail / 0 skip. A preceding native Worker exit remains undiagnosed and is retained below; a passing rerun is not a root-cause fix. The pre-feature baseline (82 files / 1,060 pass / 0 fail / 0 skip) is separate. No commit or deployment.

Source: Grace's NewApps request and NewApps Email Submission Guide - PCH Updated.pdf, business-owner-provided notice (2 pages, text read), with her explicit PCH/NB/CANC and URGENT clarifications. This feature prepares a subject and attachments only, not the guide's email bodies. It does not send email or operate insurer systems.

## User entry

Broker Case -> existing Broker submission panel -> NewApps attachments + email subject -> Preview NewApps export. The ordinary broker:local launcher is unchanged. Wait for Case save first. The current saved Case and current attachment list come from the local Broker service, under the existing loopback/origin and Broker-mode boundaries. Auditor BDZIP generation/import stays separate.

- Inspect current originals and select attachments. Standard known business originals default selected. Banking/payment, unclassified/internal and mixed unknown files default unchecked; changed/stale/unavailable originals are not selectable. Preview links open the existing original-file route. The download contains selected originals under documents/ in a plain .zip; no manifest.json, case.json, reviewed snapshot, re-rendered PDF or rewritten signed PDF. Duplicate filenames get distinct ZIP names; unsupported filename characters are replaced, bytes remain identical. Existing bounded ZIP writer limits apply (80 files, 32 MiB/file, 50 MiB sources).
- A single URGENT checkbox starts unchecked. It adds/removes the exact English prefix URGENT before the bracketed template. It does not create an urgent business exception or override.
- Subject format: optional URGENT, [PCH]/[NB]/[CANC], insurer, transaction effective date MM/DD/YYYY, Client Code, then slash and confirmed formal policy number(s) when applicable, then short detail. No signing/submission date substitution. NB with no formal policy has Client Code only; Quote numbers are cross-checks, never fallback formal policy numbers. CANC detail is Auto Only, Home Only or Home & Auto; no Flat/Short/Pro Rata calculation or wording is inserted.
- Compact editable subject fields hold only this preview's correction. Candidates are explicitly unverified until the operator confirms originals, subject values and disagreements. Copy is disabled before confirmation; field/URGENT edits require confirmation again. No changes are saved to Case, source, signature, approval or Ready/Keyed fields. Existing Key-in/Intact/MVR/bind gates remain in force.
- Reload/close/navigation starts a fresh unchecked preview. Before copying, re-read the current preview snapshot. Before downloading, server rechecks Case ownership, active selection, snapshot and actual file SHA. Normal source replacement/Case change requires reopening; historical/replaced documents are not offered as current attachments.

## Prefill and evidence bounds

The existing repository validates current manually signed application / change-authorization bindings and original hashes. These identify which source sections can supply signed-source candidates; parsing alone does not establish signing or authenticity. Additional current applications without a current signature binding are shown as unverified sources, never silently treated as signed. No durable bundle roster or extra signing workflow was introduced.

Reuse current active parsed fields with physical page evidence. Formal policy numbers additionally require explicit Policy Number / Auto Policy Number / Home Policy Number labels in the current section. A bare generic Policy alias (which can read a Policy Change heading as Change), Broker references and uncorroborated parsed candidates are not adopted. Repeated same-label formal policy contradictions stay manual; explicit same-date Auto/Home policy labels remain distinct permitted numbers. For currently saved page text, the preview reads only exact labelled values inside the relevant current application/change/cancellation section. It does not use free prose, prior policy labels or infer lines from policy numbers. Page extraction fingerprints are not file SHA-256; currentness is checked at the existing whole-file boundary. This is advisory extraction, not a stronger F3B evidence claim.

- NB: current applications first, with Case insurer/Client Code explicitly marked as candidates where no field-level attestation exists. Quote date/carrier can report disagreement only. Home/Auto dates differ: show separate date subjects and source warnings; no arbitrary first date.
- PCH: current authorized change source requestedEffectiveDate, formal policyNumber, clientCode, insurer, explicit requestedAction. Where missing/unreadable, leave the subject field manual or clearly identify a Case-only candidate; do not manufacture an action from ambiguous instructions.
- CANC: there is no general cancellation parser in the existing ingestion pipeline. This preview alone supports explicit same-line labels: Requested Cancellation Effective Date / Cancellation Effective Date; Policy Number / Auto Policy Number / Home Policy Number; Line of Business / Cancellation Line / Lines to Cancel; and Insurer / Carrier / Insurance Company / Client Code. ISO dates and unambiguous MM/DD/YYYY only. Unknown layouts, split labels, missing or conflicting values require manual entry. Existing source references/page ranges remain visible. A cancellation request without a current manual authorization binding is not described as confirmed.
- Different Home/Auto cancellation dates produce separate subjects per date; unassigned-date sources and a lone Case policy number cannot automatically be borrowed by another date group. Same-date explicit Auto/Home forms may list both formal policies and Home & Auto. All remain subject to the operator's final confirmation.

This read-only preview does not create a verification record. It cannot establish commercial template accuracy, certificate authenticity, a missing signature, eligibility or external approval. A manually entered subject is labelled manual, not auto-verified.

## Initial verification activity (historical counts)

Final focused Node run: 15 pass / 0 fail / 0 skip, exit 0 (12 new NewApps tests + 3 existing handoff tests). Final full-app headless run: 9 checks / 0 failures / 0 page errors, exit 0; owned launcher tree, browser contexts and temporary store cleaned. TypeScript and syntax/scoped diff checks passed. Commands:

    node --experimental-transform-types --disable-warning=ExperimentalWarning --test --test-concurrency=1 tests/newapps-export.test.mjs tests/current-broker-auditor-handoff.test.mjs tests/current-reviewed-v04-handoff.test.mjs
    node --experimental-transform-types --disable-warning=ExperimentalWarning tests/newapps-export.browser.mjs <existing-runtime-playwright/index.mjs> <temporary-launcher-log>
    node node_modules/typescript/bin/tsc --noEmit --incremental false


- tests/newapps-export.test.mjs: synthetic well-formed PDF -> production text-layer parser -> temporary SQLite repositories; NB/PCH/CANC subjects, all cancellation line templates, same/different cancellation dates, Quote exclusion, unreadable/conflicting fields, ordinary local HTTP ZIP, exact original bytes, Case isolation, banking/stale defaults, no state/audit writes and replacement invalidation.
- tests/newapps-export.browser.mjs: actual current full Broker frontend and scripts/run-local.mjs --broker, isolated random loopback ports/store, Chrome headless, synthetic PDFs. Preview/selection, unchecked URGENT, confirmation/copy, real browser ZIP download, transient correction/reload, all subject templates, split-date cancellation, changed-source guard. Clipboard is a recording double so Grace's system clipboard is untouched; no service response or download is mocked.
- Existing current-broker-auditor-handoff and current-reviewed-v04-handoff integration tests check that the separate BDZIP workflow remains intact. TypeScript, syntax and scoped whitespace checks accompany this slice.

At this initial checkpoint, visible Windows download/clipboard and a green post-feature full run were still outstanding. Subsequent actual evidence is recorded below. Actual NewApps email sending, commercial/customer document accuracy and external Portal/approvals remain untested. No customer fixtures are used.

## Changed files in this slice

New: components/newapps-export-panel.tsx; lib/newapps-export.ts; local-server/newapps-export.mjs; tests/helpers/newapps.mjs; tests/newapps-export.test.mjs; tests/newapps-export.browser.mjs; docs/NEWAPPS-EXPORT.md.

Deliberate additive integration edits: components/submission-panel.tsx; lib/pilot-client.ts; local-server/server.mjs. All other pre-existing worktree entries retained byte-for-byte; HEAD and empty index unchanged.

## Follow-through acceptance (2026-12-02)

Observed and fixed one narrow NewApps adoption defect: a synthetic PCH source with only Broker Policy Number and no formal policy number produced the generic parser observation policyNumber=Change from the heading Policy Change; the preview adopted it. The generic parser/observation and original file are preserved. Only NewApps adoption now demands explicit formal-number label evidence, identifies missing/conflicting formal fields and retains manual correction. Date uncertainty is tracked independently of policy-only notices. No commercial parser or business eligibility change.

Final NewApps focused run: 18 pass / 0 fail / 0 skip, exit 0. Added signed-form effective vs expiry/signature and formal vs Broker number checks for NB/PCH/CANC, Broker-only missing formal number, conflicting formal-policy labels, and normal attachment removal. Enhanced actual full-app headless run: 12 checks / 0 failure / 0 page error, exit 0; added same-page saved-Case switch, cancel/close preview and unreadable source manual subject completion. Existing URGENT, copy confirmation, split-date CANC, selected multi-original byte fidelity and stale-preview tests remain. This headless clipboard is a recording double; subsequent native Windows evidence is recorded below. Real NewApps mail sending remains untested. TypeScript, syntax and scoped diff checks passed.

Ordinary complete Node run (83 .test.mjs files, no name filter or exclusions): 1,066 reported test results; 1,065 pass / 1 fail / 0 skip / 0 cancelled; exit 1; 356,635.6456 ms. Log: [private local evidence packet] Normal user-selected rapidocr_onnx was used with no parent OCR overrides; its real scan persist/reopen and image smoke checks passed in this run.

Only failure: tests/p0-v1-worker-lifecycle.test.mjs, child exitCode 3221225477, signal null, ERR_TEST_FAILURE, after NATIVE_CONCURRENT_PAIR_COMPLETED 1/2 in the existing ordinary synthetic pair test (test source around lines 312-326). No specific assertion or faulting native module was reported. The file aborted; checks after the exit are not credited as passing. Worker scheduler/test code was not changed in this feature, and this path does not import NewApps; that does not establish a root cause or prove independence. At that checkpoint no repeated native trial, Worker patch or full-suite rerun had been performed. That failed run is preserved independently of the later controlled passing runs below; no crash root cause has been established.

Commands:

    node --experimental-transform-types --disable-warning=ExperimentalWarning --test --test-concurrency=1 tests/newapps-export.test.mjs
    node --experimental-transform-types --disable-warning=ExperimentalWarning tests/newapps-export.browser.mjs <existing-runtime-playwright/index.mjs> <temporary-launcher-log>
    $testFiles = @(Get-ChildItem tests -File -Filter '*.test.mjs' | Sort-Object Name | ForEach-Object { 'tests/'+$_.Name })
    node --experimental-transform-types --disable-warning=ExperimentalWarning --test --test-concurrency=1 --test-reporter=tap @testFiles

This follow-through changed only lib/newapps-export.ts, tests/newapps-export.test.mjs, tests/newapps-export.browser.mjs and this document; no other existing work or Git state was intentionally changed.


## Subsequent baseline and Windows evidence (2026-12-02)

One controlled standalone Worker run passed 36 / 0 fail / 0 skip (exit 0), followed by an ordinary full run of all 83 test files: 1,078 pass / 0 fail / 0 skip, exit 0. Logs: [private local evidence packet] and [private regression log] in the same directory. The earlier exit 3221225477 has not been diagnosed; these passes do not establish that native Windows stability is fixed.

The coordinating thread reports actual foreground Windows Edge checks with isolated synthetic NB data: Grace downloaded the plain ZIP and it was complete/readable with CRC checks; the genuine Copy English subject button was clicked and native Ctrl+V in an unsaved test-page search field matched URGENT [NB] Intact 12/10/2026 SYNEXPORT Tenant. This was actual clipboard use, not the headless recording double. It was not a Notepad or mail-client acceptance. No customer records or real emails were used. The owned services were subsequently stopped and disposable storage removed. Original-byte comparisons are additionally covered by the automated ZIP tests, not implied solely by CRC.

## Subject-candidate follow-through (current development slice)

Confirmed two ordinary synthetic business defects before the fix: different formal policies on separate same-date Auto Only signed cancellations were silently joined without a disagreement; manually entering a saved Quote identifier could produce a final confirmed subject. The focused before-fix run retained 4 failures (the cancellation case and NB/PCH/CANC manual Quote cases).

The preview now retains each source's formal policy candidates and explicit line scope. Different numbers on overlapping or unknown lines stay blank with a source disagreement, even when a Case policy exists. The original source references/pages and candidates remain visible under Sources and disagreements. The operator must explicitly enter the intended policy number(s) and confirm again. Equivalent repeated numbers are not disagreements. Explicitly scoped same-date Auto plus Home policies remain supported; an explicitly corrected and confirmed legitimate multi-policy transaction remains possible. The same conservative subject-only comparison covers NB and PCH. No source, coverage, signing, approval or Case fields are written.

Known Quote identifiers are supplied as non-editable preview context from saved Case quote fields and current same-Case sources. Only exact current labels on complete embedded-text pages, or unambiguous current parsed quote fields with physical page evidence and the existing 0.9 confidence floor, contribute source identifiers. Stale/replaced/withdrawn and foreign-Case sources are excluded. Prefill and the final manual NB/PCH/CANC formatter use the same list; a known Quote among several formal numbers keeps Copy disabled despite confirmation. No unknown identifier is guessed to be a Quote from its appearance or a substring. Multiple formal identifiers use the existing spaced slash ( / ), comma or semicolon separators; an internal slash without surrounding spaces stays part of a single identifier.

Verification closeout (2026-12-03 UTC): focused NewApps Node run 27 pass / 0 fail / 0 skip, exit 0; actual full-app headless harness 14 checks / 0 failure / 0 page error, exit 0; TypeScript and syntax checks passed. The first browser attempt stopped after 12 checks because the new test looked for a button instead of the existing summary control; that failed log is retained, the locator alone was corrected, and the complete 14-check pass followed. Two newly appended CRLF endings in the Node test were normalized; the original test prefix was retained byte-for-byte, and the browser test had no line-ending issue.

The first full.tap was interrupted at ok 269, with no final summary or saved exit evidence and no remaining test process on reconnect. It is not a completed result. After confirming it was idle, the ordinary 83-file command was run once, with no filters/exclusions and no parent OCR overrides. full-resume.tap and full-resume-exit.txt confirm 1,074 reported results: 1,068 pass / 6 fail / 0 skip / 0 cancelled, exit 1, duration 318,244.3333 ms. Five failures are real OCR checks (saved scan HTTP/persist/reopen, clean/rotated image smoke, scan/mixed saved extraction); selected rapidocr_onnx reports OFFLINE. One failure is the Worker lifecycle child process exit 3221225477; its remaining unreported assertions are not credited as passes or skips. No Worker change or additional native retry was made. This full run is non-green, independently of the earlier 1,078-pass baseline.

One ordinary OCR health diagnostic found the configured Python launcher and model directory present, but the launcher exits 103 with No Python at the old OpenAI.CodexPrimaryRuntime.v26-1130-1169-0 Python base path. That exact old base file is absent. No OCR runtime, user settings, dependencies, security policy or production data were changed. The failure is a concrete environment prerequisite; the Worker native cause remains unknown.

One additional isolated synthetic check, outside the repository suite, passed 1 / 0 fail / 0 skip, exit 0: current signed Intact NB plus retained Aviva prior property policy, and a separate current signed Aviva cancellation. NewApps retained Intact for NB, Aviva for CANC, exact source/page references and no preview/status writeback. It does not cover a commercial layout or an ambiguous insurer label inside an application.

Evidence packet: [private local evidence packet] (focused.tap, browser.log, browser-first-summary-locator-failure.log, original full.tap, full-resume.tap, full-resume-exit.txt, full-resume-summary.json, carrier-only.test.mjs/carrier-only.tap and ocr-health-diagnostic.json). The exact commands remain above; carrier-only used node --experimental-transform-types --disable-warning=ExperimentalWarning --test --test-concurrency=1 --test-reporter=tap <packet>/carrier-only.test.mjs.

Commercial layouts, real policy documents, mail sending and production use are outside this evidence. This slice does not repeat the completed Windows desktop checks.
