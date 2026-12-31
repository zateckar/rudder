# Lifecycle source inventory at 7072eeb

Line numbers refer to the baseline before implementation. This index covers direct effect sites, mutation entry points, worker processes and test suites. See [the state inventory](lifecycle-inventory.md) for semantics and indirect callers.

## Container, storage, network and boot effects

| Source | Operations and lines |
| --- | --- |
| `src/lib/server/app-lifecycle.ts` | `startContainer` 41 · `stopContainer` 42 · `restartContainer` 43 · `suppressContainerRestart` 102 · `restoreContainerRestart` 103 |
| `src/lib/server/application-delete.ts` | `ensureContainerRemoved` 35 · `removeNetwork` 36 |
| `src/lib/server/deploy.ts` | `ensureContainerRemoved` 417, 471, 1138 · `createContainer` 1184 · `restoreContainerRestart` 1263, 1300, 1321, 1402, 1770, 1779, 1808 · `suppressContainerRestart` 1291, 1317, 1732, 1752, 1796 · `stopContainer` 1350, 1760, 1815, 1827 |
| `src/lib/server/deployment-prune.ts` | `removeImage` 291 |
| `src/lib/server/image-updates.ts` | `pullImage` 78 |
| `src/lib/server/networks.ts` | `createNetwork` 162 · `removeNetwork` 218 |
| `src/lib/server/podman.ts` | `pullImage` 920 · `removeContainer` 1117 |
| `src/lib/server/runtime-policy.ts` | `createContainer` 54 · `startContainer` 65 · `removeContainer` 70 · `suppressContainerRestart` 75, 162 · `restoreContainerRestart` 79, 163 |
| `src/lib/server/storage-handoff.ts` | `stopContainer` 55, 70 · `startContainer` 63, 73 |
| `src/lib/server/volume-inventory.ts` | `createContainer` 30 · `startContainer` 38 · `removeContainer` 51 |
| `src/lib/server/volume-ops.ts` | `createContainer` 78, 151 · `startContainer` 99, 169 · `removeContainer` 105, 142 · `removeVolume` 302 · `createVolume` 322, 363, 380 |
| `src/routes/api/applications/[id]/volumes/[name]/+server.ts` | `removeVolume` 47 |
| `src/routes/api/containers/[id]/+server.ts` | `startContainer` 40 · `stopContainer` 44 · `restartContainer` 48 · `ensureContainerRemoved` 58 · `suppressContainerRestart` 113 · `restoreContainerRestart` 118 |
| `src/routes/api/containers/[id]/recreate/+server.ts` | `pullImage` 78 · `stopContainer` 86 · `removeContainer` 88 · `createContainer` 99 · `restoreContainerRestart` 125 · `suppressContainerRestart` 126 · `startContainer` 128 |
| `src/routes/api/volumes/[id]/+server.ts` | `removeVolume` 130 |
| `src/routes/api/workers/[id]/prune/+server.ts` | `systemPrune` 8, including stopped workloads outside deletion guards |
| `src/routes/api/workers/[id]/images/+server.ts` | `pullImage` 30 · `removeImage` 45 |
| `src/routes/api/workers/[id]/networks/+server.ts` | `createNetwork` 42 · `removeNetwork` 57 |
| `src/routes/k8s/api/v1/[...path]/+server.ts` | `removeContainer` 174 |

## Persistence and operation boundaries

| Source | Operations and lines |
| --- | --- |
| `src/hooks.server.ts` | `recoverInterruptedDeploys` 238 · `startImageUpdateChecks` 299 |
| `src/lib/server/app-discovery.ts` | `insert(applications)` 336 · `insert(deployments)` 372 · `insert(containers)` 391 |
| `src/lib/server/app-lifecycle.ts` | `runLifecycleAction` 62 · `workerDeployLock` 67 · `update(applications)` 90 · `update(containers)` 92, 112 · `update(workers)` 94, 114 |
| `src/lib/server/application-delete.ts` | `deleteApplication` 13 · `delete(containers)` 48 · `delete(deployments)` 49 · `delete(applications)` 52 · `update(workers)` 54 · `workerDeployLock` 62 |
| `src/lib/server/application-operations.ts` | `applicationTask` 95 |
| `src/lib/server/deploy.ts` | `delete(containers)` 423, 496, 1142 · `update(containers)` 527, 1258, 1306, 1352, 1741, 1762, 1781, 1816, 1829 · `sweepExpiredGenerations` 563 · `workerDeployLock` 570, 617, 768, 1568 · `executeApplicationDeploy` 744 · `update(applications)` 851, 1382, 1846 · `insert(deployments)` 1057, 1593 · `insert(containers)` 1218 · `update(deployments)` 1333, 1384, 1460, 1606, 1611 · `executeFastRollback` 1554 |
| `src/lib/server/deployment-prune.ts` | `delete(deployments)` 308 · `workerDeployLock` 340 |
| `src/lib/server/image-updates.ts` | `executeApplicationDeploy` 123 · `startImageUpdateChecks` 147 |
| `src/lib/server/instance-lease.ts` | `insert(instanceLease)` 55 · `delete(instanceLease)` 63 |
| `src/lib/server/lifecycle-cutover.ts` | `update(containers)` 20, 23, 40, 43, 66, 69 · `update(workers)` 26, 46, 74 · `update(deployments)` 28, 48, 73 · `update(applications)` 30, 50, 72 |
| `src/lib/server/locks.ts` | `workerDeployLock` 90, 115, 120 |
| `src/lib/server/mcp/tools.ts` | `applicationTask` 226 · `executeApplicationDeploy` 367, 448 · `runLifecycleAction` 420 |
| `src/lib/server/metrics.ts` | `update(containers)` 339 · `update(workers)` 348, 366, 464 · `sweepExpiredGenerations` 694 |
| `src/lib/server/network-access-store.ts` | `update(workers)` 115 · `update(applications)` 146 |
| `src/lib/server/quota.ts` | `insert(applications)` 26 |
| `src/lib/server/reconcile.ts` | `reconcileWorker` 889, 1128 · `insert(reconcileReports)` 1012 |
| `src/lib/server/recover.ts` | `recoverInterruptedDeploys` 40 · `update(deployments)` 76 |
| `src/lib/server/rollback.ts` | `executeFastRollback` 60 · `executeApplicationDeploy` 67 |
| `src/lib/server/routing-convergence.ts` | `update(workers)` 41 |
| `src/lib/server/runtime-policy.ts` | `adoptOutOfBandStop` 94, 151 · `update(containers)` 116 · `update(workers)` 118 · `workerDeployLock` 129 |
| `src/lib/server/scale-to-zero-runtime.ts` | `workerDeployLock` 58, 204 · `insert(applicationScaleOperations)` 78 · `update(applicationScaleGenerations)` 86, 153, 178, 216 · `update(applicationScaleOperations)` 123, 150, 175, 211 |
| `src/lib/server/traefik-config.ts` | `update(workers)` 486 |
| `src/lib/server/volume-ops.ts` | `backupVolume` 124 · `restoreVolume` 187 · `withVolumeHelper` 200, 207, 221, 254 · `cloneVolume` 291 · `restoreFromCopy` 414 |
| `src/routes/api/applications/[id]/deployments/+server.ts` | `applicationTask` 99 |
| `src/routes/api/applications/[id]/reconcile/+server.ts` | `reconcileWorker` 48 · `applicationTask` 77 · `executeApplicationDeploy` 78 |
| `src/routes/api/applications/[id]/scale/+server.ts` | `applicationTask` 30 · `executeApplicationDeploy` 31 |
| `src/routes/api/applications/[id]/volumes/[name]/+server.ts` | `workerDeployLock` 44 · `delete(volumes)` 51 |
| `src/routes/api/applications/[id]/volumes/[name]/backup/+server.ts` | `backupVolume` 36 |
| `src/routes/api/applications/[id]/volumes/[name]/copy/+server.ts` | `workerDeployLock` 31 · `cloneVolume` 104 · `restoreFromCopy` 157 |
| `src/routes/api/applications/[id]/volumes/[name]/restore/+server.ts` | `workerDeployLock` 48 · `restoreVolume` 60 |
| `src/routes/api/applications/[id]/webhook/trigger/+server.ts` | `applicationTask` 107 · `executeApplicationDeploy` 108 |
| `src/routes/api/applications/appsec-rules/+server.ts` | `update(applications)` 111 |
| `src/routes/api/applications/deploy/+server.ts` | `deleteApplication` 32 · `applicationTask` 62 · `executeApplicationDeploy` 65 · `runLifecycleAction` 73 |
| `src/routes/api/containers/[id]/+server.ts` | `delete(containers)` 72 · `update(containers)` 73, 103 · `update(workers)` 74, 105 · `workerDeployLock` 90 |
| `src/routes/api/containers/[id]/recreate/+server.ts` | `workerDeployLock` 45 · `update(containers)` 115, 130 · `update(workers)` 121, 131 |
| `src/routes/api/volumes/+server.ts` | `insert(volumes)` 58 |
| `src/routes/api/volumes/[id]/+server.ts` | `update(volumes)` 96 · `workerDeployLock` 128 · `delete(volumes)` 144 |
| `src/routes/api/workers/+server.ts` | `insert(workers)` 32 |
| `src/routes/api/workers/[id]/+server.ts` | `update(workers)` 47 · `delete(reconcileReports)` 76 · `delete(workers)` 79 |
| `src/routes/api/workers/[id]/collect/+server.ts` | `update(workers)` 49 |
| `src/routes/api/workers/[id]/config-auth/+server.ts` | `update(workers)` 78, 103 |
| `src/routes/api/workers/[id]/info/+server.ts` | `update(workers)` 168 |
| `src/routes/api/workers/[id]/oidc/+server.ts` | `update(workers)` 109, 120 |
| `src/routes/api/workers/[id]/reconnect/+server.ts` | `update(workers)` 66 |
| `src/routes/api/workers/[id]/traefik-config/+server.ts` | `update(workers)` 16 |
| `src/routes/api/workers/check/+server.ts` | `update(workers)` 30 |
| `src/routes/api/workers/provision/+server.ts` | `update(workers)` 207, 241, 260, 273, 293, 314, 342 |
| `src/routes/api/workers/register/+server.ts` | `update(workers)` 111 |
| `src/routes/applications/[id]/edit/+page.server.ts` | `update(applications)` 190 |
| `src/routes/k8s/api/v1/[...path]/+server.ts` | `delete(containers)` 182 |
| `src/routes/k8s/apis/apps/v1/[...path]/+server.ts` | `deleteApplication` 363 · `executeApplicationDeploy` 397, 532 · `update(applications)` 473 |
| `src/routes/templates/+page.server.ts` | `insert(applications)` 264 |
| `src/routes/workers/[id]/edit/+page.server.ts` | `update(workers)` 68 |
| `src/routes/workers/new/+page.server.ts` | `insert(workers)` 58 |

## Mutation and observation interfaces

| Source | Operations and lines |
| --- | --- |
| `src/routes/api/applications/[id]/appsec/+server.ts` | `GET` 38 |
| `src/routes/api/applications/[id]/appsec/learning/+server.ts` | `POST` 28 · `GET` 37 · `DELETE` 47 |
| `src/routes/api/applications/[id]/deployments/prune/+server.ts` | `GET` 22 · `POST` 33 |
| `src/routes/api/applications/[id]/network-access/+server.ts` | `GET` 11 · `PUT` 24 |
| `src/routes/api/applications/[id]/network-access/traffic/+server.ts` | `GET` 6 |
| `src/routes/api/applications/[id]/operations/+server.ts` | `GET` 6 |
| `src/routes/api/applications/[id]/volumes/+server.ts` | `GET` 22 |
| `src/routes/api/applications/[id]/volumes/[name]/+server.ts` | `DELETE` 30 · `GET` 98 |
| `src/routes/api/applications/[id]/volumes/[name]/backup/+server.ts` | `GET` 21 |
| `src/routes/api/applications/[id]/volumes/[name]/copy/+server.ts` | `POST` 77 · `PUT` 128 |
| `src/routes/api/applications/[id]/volumes/[name]/restore/+server.ts` | `POST` 28 |
| `src/routes/api/applications/appsec-rules/+server.ts` | `POST` 32 |
| `src/routes/api/applications/import/+server.ts` | `POST` 36 |
| `src/routes/api/containers/[id]/+server.ts` | `GET` 15 · `PATCH` 79 |
| `src/routes/api/containers/[id]/exec/+server.ts` | `POST` 43 · `GET` 95 |
| `src/routes/api/containers/[id]/image/+server.ts` | `GET` 9 |
| `src/routes/api/containers/[id]/metrics/+server.ts` | `GET` 17 |
| `src/routes/api/containers/[id]/recreate/+server.ts` | `POST` 31 |
| `src/routes/api/containers/[id]/stats/+server.ts` | `GET` 6 |
| `src/routes/api/containers/[id]/terminal/+server.ts` | `GET` 14 |
| `src/routes/api/containers/logs/+server.ts` | `GET` 6 |
| `src/routes/api/volumes/+server.ts` | `GET` 9 · `POST` 40 |
| `src/routes/api/volumes/[id]/+server.ts` | `GET` 53 · `PATCH` 63 · `DELETE` 116 |
| `src/routes/api/volumes/candidates/+server.ts` | `GET` 48 |
| `src/routes/api/workers/+server.ts` | `GET` 9 · `POST` 22 |
| `src/routes/api/workers/[id]/+server.ts` | `GET` 32 · `PATCH` 37 · `DELETE` 54 |
| `src/routes/api/workers/[id]/adopt/+server.ts` | `GET` 15 · `POST` 25 |
| `src/routes/api/workers/[id]/appsec-config/+server.ts` | `GET` 18 |
| `src/routes/api/workers/[id]/collect/+server.ts` | `POST` 12 |
| `src/routes/api/workers/[id]/config-auth/+server.ts` | `GET` 33 · `PUT` 39 · `DELETE` 98 |
| `src/routes/api/workers/[id]/crowdsec/+server.ts` | `GET` 75 · `POST` 208 · `DELETE` 343 |
| `src/routes/api/workers/[id]/events/+server.ts` | `GET` 6 |
| `src/routes/api/workers/[id]/prune/+server.ts` | `systemPrune` 8, including stopped workloads outside deletion guards |
| `src/routes/api/workers/[id]/images/+server.ts` | `GET` 6 · `POST` 21 · `DELETE` 34 |
| `src/routes/api/workers/[id]/info/+server.ts` | `POST` 27 |
| `src/routes/api/workers/[id]/metrics/+server.ts` | `GET` 6 |
| `src/routes/api/workers/[id]/network-access/+server.ts` | `GET` 11 · `PUT` 29 |
| `src/routes/api/workers/[id]/network-access/traffic/+server.ts` | `GET` 6 |
| `src/routes/api/workers/[id]/networks/+server.ts` | `GET` 9 · `POST` 28 · `DELETE` 46 |
| `src/routes/api/workers/[id]/oidc/+server.ts` | `GET` 40 · `PUT` 46 · `DELETE` 116 |
| `src/routes/api/workers/[id]/ping/+server.ts` | `GET` 9 |
| `src/routes/api/workers/[id]/prune/+server.ts` | `POST` 6 |
| `src/routes/api/workers/[id]/reconnect/+server.ts` | `POST` 10 |
| `src/routes/api/workers/[id]/syslog/+server.ts` | `GET` 21 · `POST` 22 |
| `src/routes/api/workers/[id]/terminal/+server.ts` | `POST` 7 |
| `src/routes/api/workers/[id]/traefik-config/+server.ts` | `GET` 10 · `POST` 28 |
| `src/routes/api/workers/[id]/traefik/+server.ts` | `GET` 18 |
| `src/routes/api/workers/caddy/+server.ts` | `POST` 19 |
| `src/routes/api/workers/check/+server.ts` | `POST` 10 |
| `src/routes/api/workers/containers/+server.ts` | `GET` 15 |
| `src/routes/api/workers/provision/+server.ts` | `POST` 128 |
| `src/routes/applications/+page.server.ts` | `load` 16 |
| `src/routes/applications/[id]/+page.server.ts` | `load` 10 |
| `src/routes/applications/[id]/edit/+page.server.ts` | `load` 19 · `actions` 98 |
| `src/routes/applications/new/+page.server.ts` | `load` 17 · `actions` 43 |
| `src/routes/mcp/+server.ts` | `POST` 30 · `GET` 79 · `DELETE` 83 |
| `src/routes/volumes/+page.server.ts` | `load` 10 |
| `src/routes/workers/+page.server.ts` | `load` 5 |
| `src/routes/workers/[id]/+page.server.ts` | `load` 8 |
| `src/routes/workers/[id]/edit/+page.server.ts` | `load` 10 · `actions` 19 |
| `src/routes/workers/new/+page.server.ts` | `load` 8 · `actions` 12 |

## Worker runtime and provisioning

| Source | Operations and lines |
| --- | --- |
| `src/lib/server/provisioning/index.ts` | `podman` 19, 44, 45, 421 · `export function usableTokenHeaders` 160 · `export function appOidcMiddlewareName` 198 · `export function renderGlobalOidcConfig` 349 · `export function generateProvisioningScript` 408 · `export function usesGlobalOidc` 580 · `export function isPlainPathPrefix` 598 · `export function generateTraefikConfigForApp` 661 |
| `src/lib/server/provisioning/shell/provision.sh` | `podman` 187, 188, 192, 193, 196, 205, 206, 214, 227, 228, 229, 260, 261, 262, 263, 264, 265, 266, 267, 355, 356, 463, 464, 466, 467, 468, 469, 483, 483, 506, 516, 517, 523, 523, 566, 567, 569, 570, 663, 669, 686, 690, 694, 748, 905, 916, 917, 923, 923, 925, 926, 931, 932 · `ExecStart` 381 · `ExecStop` 382 |
| `src/lib/server/provisioning/shell/scripts/rudder-container-boot.sh` | `PODMAN` 18, 18, 33, 43, 51, 72, 101, 104 · `podman` 18 |
| `src/lib/server/provisioning/shell/scripts/rudder-crowdsec-register.sh` | `podman` 23, 24 |
| `src/lib/server/provisioning/shell/scripts/rudder-netavark-cleanup.sh` | `podman` 12, 26, 27, 34 |
| `src/lib/server/provisioning/shell/units/crowdsec-container.service` | `podman` 3, 3, 5, 9, 10, 11, 23 · `ExecStartPre` 9, 10 · `ExecStart` 11 · `ExecStop` 23 |
| `src/lib/server/provisioning/shell/units/podman-api-socket.service` | `podman` 3, 9, 9, 9, 14 · `ExecStart` 9 |
| `src/lib/server/provisioning/shell/units/podman-api-tcp.service` | `podman` 3, 4, 6, 10, 15 · `ExecStart` 10 |
| `src/lib/server/provisioning/shell/units/rudder-appsec-config.service` | `ExecStart` 8 |
| `src/lib/server/provisioning/shell/units/rudder-container-boot.service` | `podman` 3, 4, 6 · `ExecStart` 11 · `ExecStop` 12 |
| `src/lib/server/provisioning/shell/units/rudder-crowdsec-register.service` | `ExecStart` 8 |
| `src/lib/server/provisioning/shell/units/rudder-metrics-http.service` | `ExecStart` 6 |
| `src/lib/server/provisioning/shell/units/rudder-metrics.service` | `ExecStart` 5 |
| `src/lib/server/provisioning/shell/units/rudder-netavark-cleanup.service` | `ExecStart` 5 |
| `src/lib/server/provisioning/shell/units/rudder-traefik-config.service` | `ExecStart` 8 |
| `src/lib/server/provisioning/shell/units/rudder-updates.service` | `ExecStart` 5 |
| `src/lib/server/provisioning/shell/units/traefik-container.service` | `podman` 3, 8, 9, 10, 17 · `ExecStartPre` 8, 9 · `ExecStart` 10 · `ExecStop` 17 |
| `src/lib/server/provisioning/worker-runtime-package.ts` | `export function runtimeArchitecture` 15 · `packageForInventory` 31 · `readRuntimePackage` 73 |
| `worker/cmd/rudder-app-proxy/main.go` | `func main` 22 · `func loadManifest` 86 · `func reloadManifest` 102 |
| `worker/cmd/rudder-app-runtime/main_linux.go` | `podman` 18, 18, 68, 78, 84 · `func main` 22 · `func run` 32 · `func execute` 54 · `func (hostPodman) Marker` 60 · `func (hostPodman) Managed` 65 · `func (hostPodman) Start` 75 · `func (hostPodman) Stop` 81 |
| `worker/internal/proxy/handler.go` | `func NewHandler` 59 · `func (h *handler) ServeHTTP` 71 · `func (h *handler) writeStatus` 143 · `func (h *handler) forward` 163 · `func isUpgrade` 195 · `func isNavigation` 199 |
| `worker/internal/proxy/loading.go` | `func writeWaiting` 16 |
| `worker/internal/proxy/routes.go` | `func (r *route) upstream` 33 · `func (r *Routes) Load` 48 · `func (r *Routes) lookup` 88 · `func (r *Routes) Digest` 96 · `func validIdentifier` 103 · `func validUpstream` 116 |
| `worker/internal/proxy/unix.go` | `func (g *UnixGate) Session` 21 · `func NewUnixGate` 23 · `func (g *UnixGate) Admit` 51 · `func (g *UnixGate) Wake` 55 · `func (g *UnixGate) Status` 60 · `func (g *UnixGate) call` 65 |
| `worker/internal/runtime/admission_linux.go` | `func ServeAdmission` 30 · `func serveAdmission` 70 · `func validRequest` 112 · `func validResponse` 127 · `func matchPeerUID` 140 |
| `worker/internal/runtime/coordinator.go` | `func NewCoordinator` 53 · `func (c *Coordinator) CheckIdle` 66 · `func (c *Coordinator) Phase` 80 · `func (c *Coordinator) Handle` 86 · `func (c *Coordinator) release` 143 · `func newOperationID` 150 · `func (c *Coordinator) start` 162 · `func (c *Coordinator) settle` 187 · `func (c *Coordinator) complete` 197 |
| `worker/internal/runtime/execute.go` | `func Execute` 38 · `podman` 38, 40, 41, 45, 45, 48, 48 · `func rollBack` 68 |
| `worker/internal/runtime/job_linux.go` | `func (j *Journal) Dispatch` 22 · `func (j *Journal) RunJob` 74 |
| `worker/internal/runtime/journal_linux.go` | `func (r Receipt) Unit` 47 · `func BootID` 75 · `func OpenJournal` 87 · `func removeAbandonedTemps` 120 · `func (j *Journal) InstallGeneration` 137 · `func (j *Journal) RegisterSession` 155 · `func (j *Journal) Gate` 183 · `func (j *Journal) CloseGate` 199 · `func (j *Journal) OpenGate` 224 · `func (j *Journal) Stage` 243 · `func (j *Journal) Claim` 277 · `func (j *Journal) Finish` 292 · `func (j *Journal) Receipt` 311 · `func (j *Journal) Reconcile` 326 · `func (j *Journal) matchesGate` 338 · `func unresolved` 342 · `func orderedSubset` 347 · `func (j *Journal) update` 360 · `func readState` 398 · `func writeState` 417 |
| `worker/internal/runtime/types.go` | `func (o Outcome) Unchanged` 58 · `func validMembers` 62 |

## Database and routing triggers

| Source | Operations and lines |
| --- | --- |
| `drizzle/0001_auth_type_default_and_orphan_indexes.sql` | `DROP TABLE `applications` 86 |
| `drizzle/0002_deployment_failure_logs.sql` | `ALTER TABLE `deployments` 1 |
| `drizzle/0003_desired_runtime_state.sql` | `ALTER TABLE `applications` 2 · `ALTER TABLE `containers` 5 |
| `drizzle/0004_lifecycle_safety.sql` | `ALTER TABLE workers` 1, 3 · `ALTER TABLE containers` 5, 7 · `ALTER TABLE deployments` 11 · `CREATE TRIGGER applications_invalidate_routing` 15 · `CREATE TRIGGER workers_invalidate_routing` 23 · `CREATE TRIGGER containers_insert_invalidate_routing` 31 · `CREATE TRIGGER containers_delete_invalidate_routing` 37 · `CREATE TRIGGER containers_update_invalidate_routing` 43 |
| `drizzle/0005_automatic_image_updates.sql` | `ALTER TABLE applications` 1, 3, 5 · `DROP TRIGGER IF` 7 · `CREATE TRIGGER applications_invalidate_routing` 11 |
| `drizzle/0006_deployed_resource_limits.sql` | `ALTER TABLE `containers` 1, 2 |
| `drizzle/0007_application_operations.sql` | `CREATE TABLE `application_operations` 1 |
| `drizzle/0008_network_access.sql` | `ALTER TABLE `applications` 1, 2 · `ALTER TABLE `workers` 3 · `DROP TRIGGER applications_invalidate_routing` 5 · `CREATE TRIGGER applications_invalidate_routing` 7 · `DROP TRIGGER workers_invalidate_routing` 20 · `CREATE TRIGGER workers_invalidate_routing` 22 |
| `drizzle/0009_scale_to_zero_policy.sql` | `ALTER TABLE `applications` 1 |
| `drizzle/0010_scale_to_zero_runtime.sql` | `CREATE TABLE `application_scale_generations` 1 · `CREATE TABLE `application_scale_operations` 16 |
| `drizzle/0011_instance_lease.sql` | `CREATE TABLE `instance_lease` 1 |
| `drizzle/0014_control_plane_routing.sql` | `DROP TRIGGER workers_invalidate_routing` 1 · `ALTER TABLE workers` 3, 5 · `CREATE TRIGGER workers_invalidate_routing` 7 |

## Existing automated checks

Test entry points include adjacent suites that exercise the same database, routing and authorization boundaries.

- `formal/Lifecycle.lean`
- `scripts/crowdsec-learning-alerts.test.ts`
- `scripts/crowdsec-learning-compare.test.ts`
- `scripts/crowdsec-learning-ingress/ingress_test.go`
- `scripts/verify-lifecycle.ts`
- `src/lib/appsec-rules.test.ts`
- `src/lib/client/lifecycle-controls.test.ts`
- `src/lib/db/control-plane-routing.test.ts`
- `src/lib/format.test.ts`
- `src/lib/manifest-volumes.test.ts`
- `src/lib/rate-limit-settings.test.ts`
- `src/lib/server/admin-lifecycle.test.ts`
- `src/lib/server/alerts.test.ts`
- `src/lib/server/api-keys.test.ts`
- `src/lib/server/app-discovery.test.ts`
- `src/lib/server/app-urls.test.ts`
- `src/lib/server/app-volumes-db.test.ts`
- `src/lib/server/app-volumes.test.ts`
- `src/lib/server/appsec.test.ts`
- `src/lib/server/audit.test.ts`
- `src/lib/server/background-jobs.test.ts`
- `src/lib/server/backup.test.ts`
- `src/lib/server/compose.test.ts`
- `src/lib/server/concurrency.test.ts`
- `src/lib/server/cross-origin.test.ts`
- `src/lib/server/crowdsec-exemptions.test.ts`
- `src/lib/server/crowdsec-learning.test.ts`
- `src/lib/server/crowdsec.test.ts`
- `src/lib/server/database-restore.test.ts`
- `src/lib/server/deploy-verify.test.ts`
- `src/lib/server/deploy/failure-logs.test.ts`
- `src/lib/server/deploy/lifecycle.test.ts`
- `src/lib/server/deploy/plan.test.ts`
- `src/lib/server/deployment-prune.test.ts`
- `src/lib/server/deployment-volumes.test.ts`
- `src/lib/server/domains-regression.test.ts`
- `src/lib/server/domains.test.ts`
- `src/lib/server/exec-stream.test.ts`
- `src/lib/server/fast-rollback-db.test.ts`
- `src/lib/server/generations.test.ts`
- `src/lib/server/geo-network-policy.test.ts`
- `src/lib/server/image-digests.test.ts`
- `src/lib/server/image-reference.test.ts`
- `src/lib/server/image-update-settings.test.ts`
- `src/lib/server/image-updates.test.ts`
- `src/lib/server/import-route.test.ts`
- `src/lib/server/instance-lease.test.ts`
- `src/lib/server/k8s/channel.test.ts`
- `src/lib/server/k8s/mapper.test.ts`
- `src/lib/server/kubernetes.test.ts`
- `src/lib/server/lifecycle-cutover.test.ts`
- `src/lib/server/lifecycle-freshness-db.test.ts`
- `src/lib/server/mcp/mcp.test.ts`
- `src/lib/server/metrics-batch.test.ts`
- `src/lib/server/metrics-prune.test.ts`
- `src/lib/server/mounts.test.ts`
- `src/lib/server/network-access.test.ts`
- `src/lib/server/networks.test.ts`
- `src/lib/server/notifications.test.ts`
- `src/lib/server/oidc-identity.test.ts`
- `src/lib/server/oidc.test.ts`
- `src/lib/server/out-of-band-stop-db.test.ts`
- `src/lib/server/platform-versions.test.ts`
- `src/lib/server/podman-client-cache.test.ts`
- `src/lib/server/podman-exec-race.test.ts`
- `src/lib/server/podman-remove-container.test.ts`
- `src/lib/server/podman-usage.test.ts`
- `src/lib/server/podman-volumes.test.ts`
- `src/lib/server/ports.test.ts`
- `src/lib/server/provisioning/appsec-fetch.test.ts`
- `src/lib/server/provisioning/index.test.ts`
- `src/lib/server/provisioning/routing-ack.test.ts`
- `src/lib/server/provisioning/worker-runtime-package.test.ts`
- `src/lib/server/quota.test.ts`
- `src/lib/server/rate-limit.test.ts`
- `src/lib/server/reconcile.test.ts`
- `src/lib/server/redact.test.ts`
- `src/lib/server/redaction.test.ts`
- `src/lib/server/retention.test.ts`
- `src/lib/server/routing-convergence.test.ts`
- `src/lib/server/runtime-intent-db.test.ts`
- `src/lib/server/runtime-policy.test.ts`
- `src/lib/server/scale-to-zero-runtime.test.ts`
- `src/lib/server/single.test.ts`
- `src/lib/server/ssh-target.test.ts`
- `src/lib/server/storage-handoff.test.ts`
- `src/lib/server/tar.test.ts`
- `src/lib/server/template-environment.test.ts`
- `src/lib/server/traefik-config.test.ts`
- `src/lib/server/traffic-sources.test.ts`
- `src/lib/server/volume-inventory.test.ts`
- `src/lib/server/volume-restore.test.ts`
- `src/lib/server/volumes-route.test.ts`
- `src/lib/server/volumes.test.ts`
- `src/lib/server/worker-config-endpoint.test.ts`
- `src/lib/server/yaml-errors.test.ts`
- `src/lib/terminal-protocol.test.ts`
- `src/routes/api/auth/oidc/generic/callback/claim-mapping.test.ts`
- `src/routes/api/auth/oidc/generic/callback/team-sync.test.ts`
- `src/routes/application-delete.test.ts`
- `src/routes/applications/new/examples.test.ts`
- `src/routes/auth-boundary.test.ts`
- `src/routes/users/users-list.test.ts`
- `worker/integration/podman_linux_test.go`
- `worker/internal/proxy/browser_test.go`
- `worker/internal/proxy/handler_test.go`
- `worker/internal/runtime/admission_linux_test.go`
- `worker/internal/runtime/coordinator_test.go`
- `worker/internal/runtime/execute_test.go`
- `worker/internal/runtime/journal_linux_test.go`
