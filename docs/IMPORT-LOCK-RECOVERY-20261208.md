# Local import-lock ownership and explicit recovery — 2026-12-08

December 8 development branch `review/import-lock-owner-20261207`, base
`354c1484fb382c41cbf96d7eea27052e18b918d9` (PR #5 head used for this batch).
This is source development and isolated synthetic Windows validation, not a release,
visible-desktop acceptance, hosted CI result or migration of any live database.

## Delivered behavior

New IMPORT/RETRY/DISCARD operation locks may retain server-captured ownership in
an additive `package_operation_lock_owners` table. Package/client metadata never
supplies this identity. Ordinary acquisition/release remains supported even when
identity capture is unavailable; such a lock cannot use explicit recovery.
Existing lock rows are not backfilled or inferred from age or PID.

The supported probe uses Windows' built-in PowerShell and documented local .NET
Process / CIM APIs, without installs, native add-ons, remote queries, process kills,
execution-policy overrides or system changes. It binds PID + actual process creation
FILETIME to machine fingerprint, OS boot observation, local volume and native
canonical database location. The fingerprint hashes MachineGuid + local machine
name; raw registry values and filesystem paths are not returned to the Inbox.
The process handle is bound before creation time is read. A missing process or a
different creation instance at the same PID is positive evidence that the recorded
instance ended, only when all other identity/context checks agree. An exact live
instance stays protected. This is operational provenance, not cryptographic proof
against privileged OS/direct SQLite writers; the existing cooperating-process,
one-machine/local-SQLite contract remains.

Recovery is deliberately restricted to native-resolved standard private
`%LOCALAPPDATA%/BrokerDesk` or `%LOCALAPPDATA%/Temp` locations on a fixed NTFS volume.
It does not certify arbitrary configured, redirected, synchronised or shared
storage merely because a drive reports NTFS. Root junctions, non-local locations,
unsupported probes, missing permissions and identity mismatches fail closed.
Native realpath resolves Windows 8.3 and long names consistently; no path aliases
or historical identities are invented in stored records.

Auditor Inbox -> Interrupted imports -> Inspect interrupted lock is the actual
entry point. An enabled local Auditor sees LIVE, UNKNOWN, or a terminated-holder
confirmation. Confirmation is unchecked by default, Cancel performs no recovery,
and Broker mode cannot inspect/recover. The existing read-only recovery list still
does not authorize mutations or probe every process automatically.

The preview contains only package ID, owner-state/reason, an opaque current-record
confirmation digest and `execution_authorized: false`. That digest binds all lock
fields (including the random owner token and exact identity JSON) and the complete
recovery registration, not just a timestamp. POST re-probes the prior instance
outside the write transaction. Then BEGIN IMMEDIATE rechecks the exact unchanged
lock, identity, registration, enabled Auditor and absence of successful import/
Inbox rows. The exact lock/metadata removal and PACKAGE_LOCK_RECOVERED audit are
one transaction. The audit retains the original operational identity and proof
reason, without exposing owner tokens through the preview.

The persistent lock plus SQLite writer transaction is the admission barrier for
cooperating operations: new imports must acquire it; another recovery or new owner
cannot silently replace the row between proof and removal. A new owner token or
changed registration invalidates the old confirmation. A lost commit acknowledgement
is reported as uncertain and requires refresh, never a blind retry/success claim.

Recovery removes only an exited-holder lock. It does not import, retry, discard,
change Case status, remove pending archives/files, rewrite history or satisfy any
business evidence/Ready/Keyed requirement. Partial material remains manual when the
existing retry criteria say so. The separate original-package Retry path retains
its existing checks and exactly-once success behavior.

## Explicitly protected/unsupported cases

- Legacy locks without verified owner identity; identity is never retrofitted.
- Live or inaccessible process, unavailable CIM/registry/process probe, unknown
  instance, different machine, boot, volume or canonical database location.
- OS reboot/boot mismatch, copied or moved database, shared/network/arbitrary
  custom storage, unsupported platforms. Application restart in the same boot is
  verified; OS reboot takeover is not enabled or claimed.
- Completed/conflicting/uncertain import records. Pending recovery only is in scope.
- No time-only expiry, automatic cleanup, forced override or termination of a
  holding process. No identity/certificate/customer-document verification feature.

No operational override decision is needed to keep these paths blocked. Supporting
them later requires separately verified topology/liveness evidence and authorization,
not a permissive fallback or security/settings change.

## Exact checks and entry points

Runtime: GRACEL-PC2, Node v24.22.3; actual provider invokes built-in Windows
PowerShell 5.1.26100.10068. The initial feasibility shell was PowerShell 7.7.0;
that alone was not counted as testing the built-in provider.

```text
node --experimental-transform-types scripts/prepare-test-fixtures.mjs

node --experimental-transform-types --disable-warning=ExperimentalWarning --test --test-concurrency=1 --test-timeout=90000 --test-reporter=tap tests/import-lock-recovery.test.mjs tests/package-operation-locks.test.mjs tests/retry-interrupted-import.test.mjs tests/inbox-retry.test.mjs tests/inbox-discard.test.mjs tests/inbox-recovery-readonly.test.mjs

BROKERDESK_PLAYWRIGHT_MODULE=<existing installed module> node --experimental-transform-types --disable-warning=ExperimentalWarning tests/import-lock-recovery.browser.mjs

node node_modules/typescript/bin/tsc --noEmit --incremental false
node scripts/run-framework.mjs build
node --check <each changed .mjs source/test/helper>
git diff --check
```

December 8 mixed-tree candidate: **65 Node tests passed, 0 failed, 0 skipped, exit 0**
(24 new ownership/recovery cases plus 41 directly related existing cases);
**8/8 Windows headless Chrome application stages, exit 0**; TypeScript, build,
all changed .mjs syntax and git diff checks exit 0. The build retains the existing
vinext static route-classification notice. Exact log and source hashes are in
the private handoff manifest; overlapping exploratory runs are not added together. No whole-project
regression/hosted CI or prior Worker crash campaign was repeated.

The new tests distinguish real local probes from deterministic observation doubles:
real live child -> its normal IPC-driven exit 0 -> positive observation -> explicit
recovery, double attempt, normal retry and independent DB reopen; actual independent
recovery processes race with one success/audit; pure doubles cover PID reuse,
permissions/unavailable state, machine/boot/volume/location mismatch, stale
registration/new acquisition, disabled Auditor, partial archive retention, and
atomic final-write/commit-ack failure. No actual PID reuse, machine reboot, remote
share, malicious input or native crash is manufactured.

Eight Windows headless Chrome stages use `scripts/run-local.mjs`, fresh temporary
storage and unused loopback ports:

1. Actual Inbox identifies the live holder and exposes no recovery; ordinary
   opening/listing still hides the incomplete reserved Case.
2. A legacy lock remains unknown despite its old acquisition date.
3. Holding child exits normally; confirmation starts unchecked; checking then
   cancelling leaves the lock, audit and original archive unchanged.
4. Explicit UI recovery writes one audit, preserves pending files/status and does
   not retry or expose the reserved Case automatically.
5. User separately chooses the original synthetic BDZIP and clicks Retry, then
   Take/Open Case: one import, two retained sources at physical page 1, no Keyed.
6. App services stop; independent database reopen shows one recovery and one
   successful import/Inbox record, no duplicate success.
7. Fresh normal launcher and new browser context retain the task and original
   archive, without stale lock resurrection/startup deletion.
8. Normal Broker-mode launcher returns 403 for GET and POST recovery routes.

The original package is byte-compared before/after. No email, upload to an external
service, real client record, OCR recognition or visible desktop/native chooser
acceptance is involved. Only owned test services are stopped for cleanup; lock
recovery never kills a holder. No source change to OCR or any insurance rule.

## Earlier test-development evidence retained

The disconnected December 7 write did not land; all prior 15 hashes were checked
before resuming. The first concurrent test harness waited after a child failed
schema initialization; that owned waiting test runner was explicitly cleaned up
(exit 4294967295), not used as proof of holder death and not a native Worker crash.
The repaired child opens the already-prepared synthetic database, detects early
exit, and runs with a test deadline. The actual two-process race then passed.

The first browser pass completed three recovery stages, then timed out on a retired
File intake heading. Saved UI showed the Case already open. Its assertion now checks
the current visible insured heading and exact reserved Case identity; no old UI
control was restored. The added private-root guard initially rejected a real
Windows short-name TEMP path; native canonicalization fixed it without widening
allowed roots. Earlier failure logs are retained and not counted as passes.

## Source attribution and preservation

This batch changes only:

- `local-server/database.mjs`, `local-server/package-operation-locks.mjs`,
  `local-server/lock-owner-process.mjs` (new),
  `local-server/import-lock-recovery.mjs` (new), `local-server/server.mjs`.
- `lib/pilot-client.ts`, `app/inbox/page.tsx`,
  `components/import-lock-recovery.tsx` (new).
- `tests/import-lock-recovery.test.mjs`, `tests/import-lock-recovery.browser.mjs`,
  `tests/helpers/lock-owner-child.mjs`, `tests/helpers/lock-recover-child.mjs` (new).
- This new handoff document.

The December 8 validation tree carried forward 15 previously reviewed NewApps and
completion files. Those earlier worktrees and hash handoffs remain unchanged.

### December 10 standalone persistence and local commit preparation

Authorized persistence uses a separate local repository under
`%USERPROFILE%/Documents/Codex/<isolated-import-lock-review>`, branch
`review/import-lock-owner-persisted-20261210`, with sole base
`354c1484fb382c41cbf96d7eea27052e18b918d9`. Only the thirteen paths listed above
are included. The preceding fifteen uncommitted paths are deliberately not copied.
Twelve production/test files match the December 8 reviewed bytes; this document
adds the current composition/provenance record. Dependencies are reused from
already installed tooling, not bundled or upgraded; fixtures are generated from
tracked wholly synthetic source. No customer materials, database, local settings,
credentials, logs or runtime/model binaries are part of the commit.

Standalone results: **63 Node tests passed, 0 failed, 0 skipped, exit 0** and
**8/8 Windows headless Chrome stages, exit 0**, using the exact commands above.
The two-count difference from 65 is the two tests in the preceding uncommitted
recovery patch, not omitted tests from this batch or changed assertions.
TypeScript, build, syntax and diff checks also pass. Source/data separation,
parent/file-list/blob checks and the actual local commit SHA are retained in the
separate private handoff receipt. No whole-suite rerun is claimed.

The original worktree/branch/index and both prior patches are protected. This
follow-through permits a local-only commit using Grace's existing authorized
repository-local identity; no global identity or workstation configuration changes.
The older temporary copies are left intact; this new source repository is outside
TEMP. No GitHub push, new PR, change to PR #5, merge, release or deployment occurs.
The current upload scope is a decision: earlier remote approval specifically
covered the prior candidate and LAN fixture repair, not this new feature.

An additive Hosted CI workflow is prepared separately for review, not applied to
this thirteen-path commit. Existing workflow selectors do not discover the new
ownership tests. The proposed gate must run them explicitly, preserve the mandatory
real RapidOCR baseline gate, and fail rather than skip if Windows private-storage,
process-query or supported browser prerequisites are missing. Static YAML checks
are not a hosted result. Publishing it would add one separately reviewable path.

Visible native desktop acceptance was not performed: no action that could steal
Grace's focus was attempted. The actual normal launcher, browser app controls,
server writes and restart were tested headlessly on Windows; this is not native
visible-picker or desktop acceptance. No machine/storage/transfer settings changed.

Remaining gates: independent source review/publication if later authorized, hosted
CI and any visible-desktop acceptance. Prior green PR #5 jobs are not results for
this unpublished patch. The historical native Worker 0xC0000005 root cause remains
unconfirmed and under observation; no claim of resolution follows from these checks.
