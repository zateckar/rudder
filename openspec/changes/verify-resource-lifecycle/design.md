# Design

## Baseline and scope

The inventory in formal/lifecycle-inventory.md and formal/lifecycle-sources.md precedes this change. Preserve the existing application operation, scale receipt, routing revision, generation and boot protocols. Model their intersections as guarded transitions. Keep current controller lease and worker lock assumptions.

## Decisions

1. Intent, observed runtime, generation role, storage evidence and routing evidence are independent. Distinguish invalid inputs, stale evidence and known contradictions. Unknown is never an empty inventory.
2. Use a single policy for confirmed removal. Preserve the identity and port on uncertain failure across Kubernetes, REST and cleanup. A recognized resource absence permits idempotent retry.
3. Derive named sources from realized mounts and the previous deployment. Inspect worker metadata without mounting by name. Separate initial provisioning from loss and report a damaged backing directory separately from a missing container. Do not repair implicitly.
4. Save the predecessor and candidate IDs before remote writer effects under the worker lock. Choose recovery from durable role evidence. Verify candidate exclusion before restoring eligible predecessors. Keep unresolved work durable. Do not replay a whole deployment or infer the outcome from task progress.
5. Check finite transition spaces, prove abstract safety properties and run actual implementation traces with injected failures. Exercise a disposable Podman workload. Document what those checks cannot prove.

## Rollout and rollback

Local and CI only. Rehearse migration on disposable data. A future rollout requires a matching database backup, one controller, acknowledged routing and an empty recovery journal before downgrading. Repair of existing missing containers or storage requires separate evidence and authorization.
