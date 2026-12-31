# Verify resource lifecycle and recovery

## Why

A controller crash can lose stopped writer identities. A failed removal can erase the row needed to retry. Podman may silently create a new empty volume when an existing application loses its backing store. These are different hazards and cannot be diagnosed from a single status field.

## What Changes

- Make the lifecycle inventory and transition rules reviewable and executable.
- Restrict worker prune to dangling images so stopped and retained workloads survive.
- Preserve identity and intent across deletion, failed observations, interrupted updates and rollback.
- Validate named storage before replacement. Surface damaged or uncertain resources separately from ordinary application drift.
- Add a durable writer recovery record and verify recovery with model exploration, Lean, SQLite and disposable worker tests.
- Require the lifecycle verification in release CI.

## Impact

A new SQLite migration records recovery evidence. Unsafe operations can now return conflict or worker errors. Existing clients retain the same success responses. No production rollout, worker mutation, automatic data repair or removal of pre-existing resources is included.
