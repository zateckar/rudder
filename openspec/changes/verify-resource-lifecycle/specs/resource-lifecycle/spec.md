# Resource lifecycle

## ADDED Requirements

### Requirement: Independent lifecycle state
Rudder SHALL distinguish desired state, generation, observed Podman identity and runtime, observation freshness, worker availability, deployment progress, routing acknowledgement, volume integrity and writer ownership. It SHALL preserve manual stops and reject observations collected across mutations.

#### Scenario: A pending candidate masks a missing predecessor
- **WHEN** a running application has a missing active generation and an observed pending candidate with the same logical name
- **THEN** the active container is reported missing and the candidate cannot prove availability

#### Scenario: Observation unavailable
- **WHEN** the worker list fails or ownership changes during observation
- **THEN** no empty snapshot is published as confirmed absence

### Requirement: Confirmed deletion
Every managed container deletion SHALL hold the relevant worker lock and preserve its row and reserved resources until Podman confirms removal or resource-specific absence.

#### Scenario: Lost delete response
- **WHEN** a cached missing row receives an ambiguous error, route-level 404 or timeout during removal
- **THEN** its identity remains available for retry

#### Scenario: Retried delete
- **WHEN** a serialized retry confirms that the same container is already absent
- **THEN** Rudder can forget that identity and invalidate its routing evidence

### Requirement: Storage integrity before replacement
Rudder SHALL distinguish initial named volume provisioning from loss of required named data. A missing required volume or confirmed damaged local backing directory SHALL prevent automatic substitution of empty storage and be reportable without data repair.

#### Scenario: Previously deployed named data disappeared
- **WHEN** a replacement still requests storage previously used by that application and the worker has lost it
- **THEN** the operation fails before destructive teardown or implicit Podman creation

#### Scenario: Detached broken volume
- **WHEN** worker storage accounting identifies a missing backing directory for a detached volume
- **THEN** report that evidence separately and retain container visibility

### Requirement: Recoverable writer transfer
Rudder SHALL serialize conflicting active and replacement writers across deploy and retained rollback, persist recovery evidence before remote effects and use current identity, role and intent when recovering.

#### Scenario: Interrupted before commit
- **WHEN** a controller restarts after displacing a writer and starting a candidate
- **THEN** recovery confirms the candidate is stopped or gone before resuming the still-authorized predecessor

#### Scenario: Interrupted after commit
- **WHEN** the candidate is already active
- **THEN** recovery preserves that generation and does not resurrect superseded writers

### Requirement: Lifecycle verification
The release pipeline SHALL check the abstract safety properties and implementation regressions. Tests SHALL exercise legal, rejected, interrupted and retried transitions with disposable resources.

#### Scenario: Counterexample
- **WHEN** a modeled transition violates a safety invariant or a checked proof fails
- **THEN** verification fails before publication

#### Scenario: Regression in worker cleanup
- **WHEN** a release reintroduces system-wide prune through the worker UI
- **THEN** the release checks reject it

### Requirement: Non-destructive housekeeping
Worker prune SHALL run under worker ownership and remove only dangling images. The UI SHALL identify this scope.

#### Scenario: Stopped active and retained workloads
- **WHEN** a worker contains stopped applications and rollback targets
- **THEN** housekeeping never submits a container, network or volume prune

### Requirement: Evidence under uncertainty
Rudder SHALL reject ambiguous worker observations and retain recovery evidence while safe restoration cannot be proved. Recovery SHALL run before external-stop adoption and generation cleanup.

#### Scenario: Paused or unknown writer
- **WHEN** an inspected writer may still own the volume and a stop cannot be confirmed
- **THEN** no conflicting start is authorized and retry evidence survives

#### Scenario: Failed rollback or manual stop
- **WHEN** a role switch reverts or the effective intent is stopped
- **THEN** only matching active identities with running intent may be resumed

#### Scenario: Damage on a different application
- **WHEN** aggregate volume accounting fails on unrelated storage
- **THEN** verify requested local volumes independently and restrict worker details to authorized operators
