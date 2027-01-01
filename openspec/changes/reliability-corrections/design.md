# Reliability corrections implementation plan

Use independent slices with regressions for each failure. Run bun test with explicit relative test paths after each slice and bun run check plus the complete scoped suite after integration.

1. db/index.ts, database-restore.ts, instance-lease.ts — acquire a separate SQLite guard with BEGIN IMMEDIATE for process lifetime. Test competing opens, interrupted recovery and stale heartbeats.
2. kubernetes.ts, k8s/mapper.ts and routes/k8s — compare planned counts and identities for 0, 1, 3 and 11. Test status with mixed generations, failed history and protected edit round trips.
3. deploy.ts, rollback.ts and schema.ts — add nullable history snapshots and test both retained and expired paths. Keep the resource limits UI and replace destructive recreation with an in-place Podman update and readback.
4. workers/provision, provisioning/restart.ts — test lock conflict, token continuity, incomplete boot and unavailable routing using local substitutes.
5. backup.ts — exercise concurrent snapshots and signed pagination with mocked Azure responses. alerts.ts, ws/handlers.ts and worker page — simulate failed delivery, overlapping input and cancellation. Exercise export/import against privileged and unsupported configuration.
6. package.json, scripts and CI — enumerate explicit test paths, rerun with nested checkout present. Review migration, diff, test failures and residual limits.
