# Offline recovery evidence inspection

`inspectPackageRecovery(packageId)` is read-only evidence, never permission to delete or unlock. A lock does not prove a running process; absence of a lock does not prove safe database or file state. Timestamps do not establish expiry. SQLite lock records cannot prove that an old process has terminated.

Before any future controlled offline maintenance:

1. Stop all related BrokerDesk services and processes. Verify this at the operating-system level on the machine hosting the local database; do not infer it from a PID saved in data or lock age. Prevent restart during maintenance.
2. Obtain and verify a consistent backup of the database (including its WAL state through an appropriate SQLite-aware backup procedure) and associated business files. A live copy of only the database file is not sufficient.
3. Review lock, recovery, formal import, Inbox, Case origin, registered Document paths and disk evidence together. UNKNOWN, contradictory evidence or uncertain process termination means stop and escalate for independent review.
4. Preserve untracked temporary files. Do not infer package ownership from random names. PENDING_PARTIAL is not PENDING_EMPTY; do not remove orphan Cases, directories or archives automatically.

This release provides no offline unlock procedure, maintenance SQL, automatic expiry, forced takeover or online unlock API. Any future mutation requires a separately reviewed maintenance procedure. Evidence is observational, not a database/filesystem atomic snapshot. Network shares, cross-machine access and external file/database replacement are outside the verified boundary. No file hashes are calculated by this inspection.
