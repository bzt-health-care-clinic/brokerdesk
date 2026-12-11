# Review correctness follow-through

Based on published c651990310421bd6417eb397ec1cbbf1ce394f71.

Notes are queued by originating Case and note type. Writes are serialized, a failed
write retains its pending value, and ordinary navigation flushes the queue before
loading the next Case. Mock JSON import saves then uses the ordinary full loading
path, including the destination's notes and documents. Loading a Case never
queues a note write. Completed Case notes remain editable.

Incomplete import Cases are hidden from ordinary lists, bootstrap selection and
opening/editing. Recovery registrations, archives and source documents remain.
Only the existing synchronous importer lifecycle temporarily accesses an incomplete
Case, with access restored in finally. Completed imports reappear normally.
Recovery tests inspect retained SQLite rows separately from ordinary visibility.

The shared date rule recognizes the explicit known names Intact, Intact Insurance,
and Intact Insurance Company after Unicode, whitespace and case normalization.
Specialty names and other insurers retain their existing rules. This does not
alter draft handoff or historical viewing.

For a property-labelled Case containing Auto, current Auto application/quote
sections establish that MVR review is applicable. An explicit Auto quote number,
or a retained prior mixed-Auto MVR confirmation, also signals an unresolved Auto
review. These signals never establish an effective date by themselves.
The Auto effective date comes from current hashed Auto source sections and
physical-page field evidence. Missing, invalid or conflicting dates remain
unverified/conflicting. Standalone property has no MVR requirement.
Each driver is reviewed against that Auto effective date. At 30 days the existing
hard hold applies. Mixed-Auto confirmations bind to the current Auto source
snapshot and date, so replacing the source requires rechecking.
No alternative mixed-Auto effective-date entry workflow is introduced here.

## Reproducible checks

Generate the source-only P0 fixtures first if absent.

    node --experimental-transform-types tests/helpers/generate-p0-v1.mjs
    node --experimental-transform-types --test tests/review-correctness.test.mjs
    node --experimental-transform-types tests/case-note-navigation.browser.mjs

The browser check uses installed Windows Edge in headless mode, the ordinary
local launcher, unused loopback ports, synthetic Cases and a disposable store.
A synthetic HTTP failure response checks preservation of pending notes.
It also checks bootstrap/open/edit exclusion of an incomplete import.
The default suite additionally covers dates, ordinary completion, recovery,
retry and current Broker/Auditor transfer. Formal visible desktop acceptance,
the full regression with separately held binary fixtures, and the historical
native Worker crash remain outside this batch.

## Final local evidence

Node 24.22.3 on Windows. Ten related Node files passed 156 tests, with zero
failures, cancellations or skips, exit 0. Earlier intermediate runs exposed an
importer-hook regression and incorrect test-edit assumptions. Those were
corrected before this final run. Counts from repeated runs are not added.
The separate real headless Edge check passed five application-path assertions,
exit 0. TypeScript, framework build, server syntax checks and git diff --check
also exited 0.

The final related test command was:

    node --experimental-transform-types --disable-warning=ExperimentalWarning --test --test-concurrency=1 --test-reporter=tap tests/review-correctness.test.mjs tests/keyin-date-review.test.mjs tests/inbox-recovery-readonly.test.mjs tests/current-broker-auditor-handoff.test.mjs tests/signing-record-missing.test.mjs tests/import-recovery-m1-2.test.mjs tests/import-recovery-m1-3a.test.mjs tests/import-recovery-m1-3a2.test.mjs tests/import-recovery-m1-3b1.test.mjs tests/inspect-package-recovery.test.mjs

Other executed checks:

    node --experimental-transform-types --disable-warning=ExperimentalWarning tests/case-note-navigation.browser.mjs
    node node_modules/typescript/bin/tsc --noEmit --incremental false --pretty false
    node scripts/run-framework.mjs build
    node --check local-server/repositories.mjs
    node --check local-server/server.mjs
    node --check local-server/submission-service.mjs
    git diff --check

No full-suite rerun was used for this batch. The four previously documented
delivery/test-asset issues and other review findings remain separate.
