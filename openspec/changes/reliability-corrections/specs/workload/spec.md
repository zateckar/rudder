## ADDED Requirements

### Requirement: Replica planning and truthful status
All deploy paths SHALL validate and plan 1–10 Kubernetes replicas, allocate distinct identities and ports, reject unsafe shared writes, and count only active replicas grouped by workload with durable rollout failure status.

#### Scenario: Replica planning and truthful status
- **WHEN** a three-replica two-container deployment replaces a retained generation
- **THEN** six containers are planned and the old generation contributes no readiness

#### Scenario: Replica safety and identity
- **WHEN** a Deployment declares zero, fractional, nonnumeric or more than ten replicas, or scaling would duplicate a writable host path or persistent claim
- **THEN** planning SHALL fail before worker mutation. Valid replicas SHALL share service aliases, route names and digest keys while using distinct Podman names and host ports.

#### Scenario: Resource quantities
- **WHEN** Kubernetes replicas declare CPU cores, millicores or decimal and binary memory units
- **THEN** quota admission and runtime requests SHALL use the same converted limits for all members. Unsupported quantities SHALL fail before deployment.

#### Scenario: Scale ambiguity
- **WHEN** an application contains multiple workloads or a standalone Pod
- **THEN** a Deployment scale request SHALL fail before mutation. Ordinary deployment SHALL retain each workload's declared count. Scale of a single YAML Deployment SHALL change the persisted manifest.

#### Scenario: Partial availability
- **WHEN** a sidecar is missing or stopped, a new generation is pending, or the latest rollout failed
- **THEN** readiness SHALL require every member of an active replica to be running. Subsequent reads SHALL reflect the recorded rollout outcome, including when a previous generation is still serving.

### Requirement: Lossless deployment editing
Kubernetes reads and supported edits SHALL preserve sidecars, mounts and environment without disclosing protected values. Unsupported or lossy changes SHALL be refused before writing.

#### Scenario: Lossless deployment editing
- **WHEN** a client submits a partial update or replays a redacted read
- **THEN** omitted protected configuration survives or the edit fails without mutation

#### Scenario: Supported update boundaries
- **WHEN** a caller edits a projected deployment with a merge patch
- **THEN** edits SHALL apply to the stored Deployment, preserving omitted fields, with conflicts rejected on stale writes. A concealed literal, standalone Pod, multi-document configuration, or incompatible application type SHALL never be silently replaced by the public projection. Unsupported patch formats SHALL return explicit errors.

### Requirement: Stable rollback and safe replacement
Both rollback paths SHALL restore recorded capacity and deploy inputs consistently, tolerate legacy history explicitly, and refuse destructive ad hoc recreation.

#### Scenario: Stable rollback and safe replacement
- **WHEN** the retained generation has expired after a scale
- **THEN** historical rollback uses the recorded replica count and never silently reinterprets unsupported inputs


#### Scenario: Resource limit failure
- **WHEN** a worker rejects or cannot confirm an in-place resource change
- **THEN** Rudder SHALL keep the container identity, report failure and avoid undercharging quota
