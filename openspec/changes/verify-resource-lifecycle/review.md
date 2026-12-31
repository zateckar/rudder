# Adversarial review before implementation

| Counterexample | Required correction |
|---|---|
| A legacy UI calls worker system prune while a rollback target is stopped | Make the endpoint image-only under worker ownership and update confirmation. No system-wide container or volume sweep. |
| A proxy returns a route-level 404, or a stale cached absence survives recreation | Require resource-specific absence or a complete fresh list with the exact ID absent. Recheck assignment and identity under lock. |
| A successful list is malformed or an inspect response has an unfamiliar runtime | Reject malformed evidence. Refuse uncertain writer transitions. Treat paused, stopping and restarting as potentially holding storage. |
| A new app deliberately introduces a new volume | Preserve first provisioning of a genuinely new implicit name. Use serving history and actual inspect evidence rather than treating every registry entry as provisioned. Include fixed-port and recreate paths. |
| Disk accounting fails on an unrelated detached directory | Report only the implicated volume at worker scope. Use individual read-only evidence for other requested volumes. Never send another team's inventory to application users. |
| A crash occurs after the stop request leaves or before a lost start response is read | Persist the full IDs first. Recovery must precede boot policy adoption and cleanup. Retry from durable roles, never from a cached running flag. |
| A rollback target changes role, an ACK times out, or the user requests Stop | Active roles and current intent prevail. Exclude candidates before resuming writers. No automatic replay for ambiguous ownership. |
| Passing model tests hide a real serialization bug | Exercise real SQLite and Podman boundaries independently. CI must require proof audits and worker tests. Distinguish abstract coverage from real deployment qualification. |

Limits include external host changes outside worker ownership, an administrator concurrently changing Podman, aliases of a bind source, writes within an explicitly shared workload, database format compatibility and permanent worker loss. A data restore is a separate operator action.
