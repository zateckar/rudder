# Critical review before implementation

* A lock inside the replaced database cannot protect the replacement. Use a sibling SQLite lock held across the entire serving lifetime. Retain the old lease as a second check, fail closed on prolonged heartbeat errors and require a stopped old release for upgrades. Refresh a prepared recovery snapshot only while the original database and candidate both exist, preserving the previous recovery copy. Never refresh after rename.
* Resource limits still have an active UI caller. Keep the route, reject image changes and issue only an in-place update. Check quota under the worker and team locks, reserve conservatively across ambiguous errors and require inspect readback.
* A count inferred from retained rows can be incomplete. Persist versioned deployment inputs in addition to the existing manifest, volumes and environment. Preserve live access policies and worker assignment. Legacy history needs an explicit fallback. Restore the prior configuration if routing cutover fails.
* An opaque continuation token must be encoded in the URL but signed in decoded form. Refuse cycles and malformed or incomplete responses. Snapshot names must remain unique even after a fast successful upload.
* Tests must run against isolated data. Validate the package entry point itself with duplicate checkouts present. Do not mask timing regressions by globally raising test deadlines.

## Implementation review and verification

* Checked scale entry points against the shared deployment planner. A quota refusal for three two-container replicas against a five-container limit leaves stored configuration intact. Tested historical rollback after retained containers expire, including the recorded replica count.
* Checked failure boundaries for database replacement, credential rotation, worker recovery, notification dispatch and host commands. A new boot alone cannot establish service recovery. Cancellation cannot guarantee a remote process stopped. A lost notification response can cause a repeat delivery.
* Ran `bun run test` with a nested checkout present. All 1,620 tests across 106 files passed. `bun run check` reported zero errors and warnings. The production build passed.
* Ran a local release smoke test with jobs disabled and an isolated pre-0017 database. Verified fixture preservation, migration head, SQLite integrity and foreign keys, login and assets, and refusal of a competing process.
* Windows worker tests and vet passed. Linux vet and the runtime and proxy test binaries passed with the browser deep-link test skipped in WSL. Verified 59 lifecycle theorems.
* Strict validation passed for this change. Live Podman, host reboot, Azure, browser interaction and hosted CI remain outside this local verification.
