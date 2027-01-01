## Why
The reliability review reproduced stale recovery snapshots, ignored replicas and misleading workload state. Maintenance, backup and terminal failures also cross operation boundaries.

## What Changes
Enforce exclusive recovery, accurate deployment semantics, safe maintenance and bounded retries. Replace destructive recreation with verified in-place resource updates and reject unsupported updates explicitly.

## Impact
SQLite migrations, worker provisioning, Kubernetes clients, monitoring, backup, terminal UI and CI. Existing history and credentials must remain readable. No live remediation.
