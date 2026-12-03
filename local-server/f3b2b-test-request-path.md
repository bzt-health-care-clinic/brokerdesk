# Isolated test-only saved-PDF request path

This development slice adds only `tests/helpers/current-extraction-request.mjs`
and its focused request integration tests. No production route, startup option,
UI, migration or business consumer is installed. The client Reparse button still
calls `reparseDocument(record)` on cached text and saves that existing record.
It is not silently redirected to this path.

The helper owns a newly created disposable store. It pre-seeds one checked-in
benign text-layer PDF through the normal repository lifecycle, offline. No file
is uploaded by HTTP. It accepts no external repository/data directory. Only the
literal helper option `enabled: true` initializes the independent store and
connects a private test request adapter to the protected production parser.
The omitted/default option returns 404 and does not initialize F3B2B tables.
Nothing imports or starts this helper in the application.

The ephemeral loopback test facade accepts GET/POST with Case and Document IDs
only at `/_test/cases/:caseId/documents/:documentId/current-extraction`. POST
calls the existing immutable-byte parser/publication function; GET reads only
the current binding, with no historical fallback. Responses use a fixed metadata
allowlist: pending/current, document ID, current publication/version/revision/
generation, and both authority flags false. No PDF bytes, text, analysis, fields,
paths, raw exceptions or source observations are returned through this facade.
The POST response rechecks the current publication rather than blindly reporting
that a historical publication is still current. Errors do not cause retries;
an uncertain commit retains operation metadata for internal reconciliation.
This is a test contract, not an approved product API or authentication design.

Tests use real parser code, three serial one-page Worker runs and separate fresh
stores. A test-only event signals when parsing has begun, allowing ordinary
replacement or a newer generation before publication without modifying the
parser or injecting failures. Stale work cannot publish; GET remains pending or
reports the retired document missing. Authored historical storage fixtures are
labelled and retained only to prove no fallback, not parser accuracy.

The default-config test also starts the unchanged real local server as an owned
background child against this fresh isolated store, checks its ordinary saved
PDF document-list GET, and verifies both test URL methods remain 404 with no
F3B2B current tables. No content endpoint, desktop or upload is exercised.
Cleanup waits for owned parsing and closes only owned server/database resources;
recursive deletion is restricted to the helper's own verified temporary root.

Run from repository root with Node 24:

```powershell
node --experimental-transform-types --disable-warning=ExperimentalWarning --test --test-concurrency=1 tests/p0-v1-f3b2b-request-integration.test.mjs
```

This does not add a user-visible reparsing operation, activeParsedSources,
business eligibility or execution authorization. Production request integration,
controlled schema rollout, UI feedback and authorization remain separate future
decisions. OCR, production template coverage, formal desktop, old versions and
native Windows crash closure are not established by these headless checks.
