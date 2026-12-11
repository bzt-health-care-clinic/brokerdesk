# Synthetic development saved-PDF action

The current application uses **Open**, **Re-read file**, **Replace** and **More**.
The former separate Re-extract and cached-text Reparse buttons are absent.
Standalone component/controller tests for the protected development adapter are
internal coverage and do not establish a mounted application action.

Run the current application-control check without an external browser package:

    node --experimental-transform-types tests/p0-v1-f3b2b-launcher.browser.mjs

It uses installed Windows Edge headlessly and the exact disposable launcher
below. It verifies real saved-PDF rereading, unchanged original bytes, physical
page 1, unchanged Case signing/status, and orderly shutdown. Visible desktop,
native picker and commercial templates are separate verification.

## Explicit isolation

Ordinary `local`, `local:storage`, `broker:local` and server startup are unchanged.
No existing startup file imports the development service or initializes F3B2B.
The standalone command is deliberately separate:

```powershell
node --experimental-transform-types scripts/run-synthetic-saved-pdf.mjs --enable-synthetic-saved-pdf
```

This creates a NEW disposable synthetic temporary directory and database, seeds
only a source-authored benign synthetic application PDF, and launches the ordinary local API
against that same directory. It does not accept an existing database, repository,
API or storage path. The frontend API URL is always the newly owned local API;
no default/live API is selected. The frontend is bound explicitly to 127.0.0.1,
a browser is not opened, and the new parser service also binds 127.0.0.1 only.
The command rejects missing/extra arguments. It is development-only and is not a
deployment command. Use synthetic files only; do not put client files in it.
The temporary storage is disposable; orderly shutdown cleans owned resources.
After an interrupted process, preserve its temporary artifacts for inspection.

The session factory returns null without filesystem/database work unless BOTH
`enabled: true` and `synthetic: true` are explicitly supplied. It rejects production
mode and requires an exact loopback frontend origin before creating storage.
Schema initialization occurs only in its new temporary database. Existing storage
paths/environment defaults cannot redirect it to another database.

The client additionally requires development mode, the explicit public feature
flag, exact selected local API and frontend origins, the ephemeral parser endpoint,
and a matching session ID/token. It verifies the session identity and selected
local API before each POST. The service reuses the existing local origin validator,
restricts it to this exact frontend and checks the ephemeral session capability.
This is a single-user loopback synthetic development boundary, not a new LAN,
Auditor authorization, business approval or production authentication design.
Tokens are ephemeral development capabilities; never configure a production build
or expose this frontend externally. No authentication/role code is modified.

## Protected operation and UI meaning

Only IDs go from the new button to the service. Its POST uses the existing real
immutable-byte extraction integration and conditional publication. GET reads only
the current binding, without historical fallback. Responses contain a fixed
allowlist of status, document/publication/version IDs, revision/generation and the
two authority flags false. Errors contain known codes and, where applicable,
transaction operation/outcome metadata; no raw exceptions, paths, PDF bytes,
text, analysis or personal fields. No automatic retries occur, including uncertain
commit outcomes; reconcile the development operation before explicitly retrying.

The action shows running, completed as unverified, stale/changed or unavailable.
Completion is a saved snapshot, not a continuously live status or approval. Before
showing completion, the client reads back and requires the identical publication,
version, revision and generation. Replaced or materially changed source work is
rejected by the existing backend. A pending/newer result is not replaced by a
historical success. Synchronous client busy state guards duplicate clicks; the
service also refuses a duplicate in-flight POST for that document. Existing shared
Worker limits, timeout and confirmed-exit cleanup remain in use.

Case/document identity plus a conservative record fingerprint delimit the UI
context. A monotonic client epoch invalidates late results, including leave and
return to an identical record. A changed render hides old completion immediately;
callbacks carry their original context, and unmount suppresses their updates.
Changing context does not terminate an active server Worker or pretend its slot
was freed. The original lifecycle owns completion and cleanup.

## Targeted verification

`tests/p0-v1-f3b2b-development-action.test.mjs` covers explicit off/no storage work,
configuration selection, POST/current GET, synchronous duplicate clicks, pending
read-back, replacement/navigation/away-and-back and disposal with ordinary
synthetic asynchronous substitutes.

`tests/p0-v1-f3b2b-development-action.browser.mjs` mounts the ACTUAL IngestionPanel
and actual HttpDocumentRepository in a disposable headless harness, using this
session's ordinary local API and real production parser/publication service.
It uses existing esbuild and installed Playwright/Chrome; no installation occurs.
The harness implements the existing Vite PDF worker asset imports using their
real asset bytes. Browser OCR/PDF extraction itself is not exercised by that
asset setup. Controlled normal response latency checks running UI and late
responses without substituting parser output or generating fault inputs.

It checks off/default, real save/current metadata, no new-path Case/document
writeback, unchanged actual local Reparse persistence and OCR label, ordinary
replacement, a newer generation before read-back, navigation, and browser errors.
It does not start a formal desktop or test full application menu/visual layout.
The standalone full frontend launcher, manual shutdown behavior, OCR, cross-machine
operation and native Windows crash root cause remain separate verification.

```powershell
node --experimental-transform-types --disable-warning=ExperimentalWarning --test --test-concurrency=1 tests/p0-v1-f3b2b-development-action.test.mjs
node --experimental-transform-types --disable-warning=ExperimentalWarning tests/p0-v1-f3b2b-development-action.browser.mjs <existing-playwright-index.mjs> <existing-output-directory>
node node_modules/typescript/bin/tsc --noEmit --incremental false
```

No business eligibility, activation, approvals, signatures, BDZIP, Key-in rules,
production startup, live migration or deployment is added. Nothing writes
activeParsedSources. All other worktree changes are retained.

## Standalone launcher verification follow-up

The full standalone entry was exercised against its own new synthetic store,
not only a component harness. It reached the real full frontend ingestion panel,
completed the new action as unverified, kept the original Reparse control and
had no uncaught browser error. A separate complete targeted browser run passed
all seven existing checkpoints in one run.

The synthetic launcher now owns terminal input. Its frontend child has ignored
stdin and forwarded stdout/stderr, and nonzero child exits propagate. Enter `q`
then Enter for an orderly stop (also usable through a controlled stdin pipe).
EOF closes this standalone session as well. Ordinary startup is unchanged.
The original shared-stdin launch did not reach a ready frontend within its
bounded test window; the independent-input launch passed. Do not treat that
observation as a general framework/root-cause diagnosis.

`tests/p0-v1-f3b2b-launcher.browser.mjs` is the retained full-entry regression.
It invokes the documented exact standalone command with inherited synthetic
session setup, uses installed headless Chrome/Playwright, sends normal `q`, then
checks exit 0, frontend refusal and removal of that run's announced owned root.

```powershell
node tests/p0-v1-f3b2b-launcher.browser.mjs <existing-output-directory> <existing-playwright-index.mjs>
```

This closes the earlier unexecuted launcher check. Formal desktop/visual
acceptance, Ctrl+C behavior, OCR and native crash root cause remain outside this
verification. No live database or deployment was used.
