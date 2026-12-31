# Lifecycle verification record

The [inventory](lifecycle-inventory.md) describes the baseline. The [OpenSpec change](../openspec/changes/verify-resource-lifecycle/specs/resource-lifecycle/spec.md) defines the guarantees. Production remediation is outside this change.

## Review and coverage

| Boundary | Evidence and review outcome |
|---|---|
| Intent, ownership, observations | Runtime policy, reconciliation, quota, routing and cutover suites exercise active, pending and draining roles, stopped overrides, expiry, concurrent changes and rejected observations. A pending candidate cannot satisfy a missing active identity. |
| Deletion and maintenance | lifecycle-boundaries.test.ts uses an authenticated Kubernetes request, SQLite and an HTTP worker. Busy and unauthorized calls have no effects. Lost replies and route 404s retain rows. A specific missing-container reply permits deletion. The test also asserts the dangling image request and rejects malformed inventories. |
| Replacement | lifecycle-cutover.test.ts blocks a fixed-port deployment on lost serving data before removal. volume-inventory.test.ts covers first creation, missing storage, unrelated accounting failure, damaged backing and unknown evidence. Authorization precedes storage checks and is repeated after remote probes. Empty measurements and absent measurements differ. |
| Writer recovery | resource-lifecycle.test.ts enumerates 256 role combinations for two predecessors and two candidates, 18 storage input combinations and both running flags for each modeled runtime status. Failure injection covers inspection and both sides of each remote effect. SQLite replay covers precommit, committed, conflicting, untracked and manually stopped identities. A worker with unresolved evidence remains blocked. |
| ACK and compensation | Review found that an exception after reverting roles could misreport the new generation as serving. The deploy path tracks pending exclusion separately so candidates survive an unconfirmed routing revert. |
| Persistence | Migration 0016 adds nullable physical volume names and the worker transfer journal. A populated disposable 0015 database retained its deployment with a null snapshot. Foreign key and integrity checks passed. The built server also initialized a fresh database. |
| Worker boundary | Podman 5.4.2 on disposable Debian reproduced the lock conflict and missing directory. The old writer, candidate and resumed writer appended exactly three bytes. The damaged detached volume caused disk accounting to fail while inspection still worked. Cleanup left no containers, images or volumes. |
| Release | The publication job depends on Bun checks, Go checks and a separate Lean and Podman job. Local builds and tests cannot establish the result of a hosted workflow. |

## Reproduction

Run `bun run check`, `bun test ./src/ ./scripts/crowdsec-learning-alerts.test.ts ./scripts/crowdsec-learning-compare.test.ts`, `bun run build` and `bun run verify:lifecycle`. Use the pinned Lean binary via LEAN_BIN. Run `go vet ./...` and `go test -race ./...` under worker on Linux. The existing worker integration fixture requires its own runner and skips without it.

Only on a disposable rootful Linux worker with standard local storage, Bun, Podman, tar and a static C toolchain, run `RUDDER_ISOLATED_LIFECYCLE=1 bash scripts/lifecycle-podman.sh`. This intentionally removes the empty data directory of a freshly created test volume.

## Boundaries

Historical names depend on retained successful or committed history and reconstruction of legacy configuration. A missing historical definition cannot establish the contents of a volume. The checks establish presence and reported storage health. They cannot establish application consistency or detect every way data may have been replaced. Bind aliases, external writers, concurrent host changes, permanent worker loss and power loss inside external services remain outside the proof. Fixed-port replacement still has a downtime window. Recovery can remain blocked when a predecessor disappears or a remote result stays ambiguous. No data restoration or automatic missing-container recreation runs during observation.

## Separate incident investigation

For a missing container, preserve controller rows, complete Podman IDs, worker identity, generation roles, intent, route acknowledgement and timestamps. Compare a fresh full inventory with direct inspection and retained Podman events. Check host cleanup records and controller audit records before attributing removal.

For missing backing storage, capture metadata, mountpoint, filesystem and mount availability, references from all generations, backup inventory and disk errors. Avoid mounting the volume by name, pruning it or creating an empty replacement. For an interrupted transfer, preserve the journal and compare all recorded identities with actual writer state and committed roles. Never clear a journal solely to unblock an operation. Decide on repair and rollout separately.
