## ADDED Requirements

### Requirement: Bounded backups and complete listings
Manual and scheduled backups SHALL serialize, clean up unique snapshots, bound network waits and follow Azure continuation markers.

#### Scenario: Bounded backups and complete listings
- **WHEN** another backup starts during an upload or Azure returns multiple pages
- **THEN** no snapshot is overwritten and all listed backups remain discoverable

### Requirement: Notification retries and terminal commands
Failed sends SHALL retry independently of event deduplication with bounded attempts. Terminal commands SHALL execute in order with isolated input, visible exit failures and honest cancellation semantics.

#### Scenario: Notification retries and terminal commands
- **WHEN** a notification fails or new input arrives during SSH execution
- **THEN** delivery retries without duplicate events and commands cannot merge or replay

#### Scenario: Delivery survives a restart
- **WHEN** a channel returns false, throws, or a process exits between claiming and completing a send
- **THEN** the scheduler SHALL retry from the same persisted event, with at most three total attempts, without waiting for a new breach. A disabled or retargeted rule SHALL stop pending deliveries. Ambiguous external outcomes can produce duplicate notifications.

#### Scenario: Interruption during a host command
- **WHEN** input arrives while a command runs
- **THEN** the terminal SHALL serialize it or explicitly reject it. Ctrl+C SHALL interrupt the local wait, discard queued input and warn that remote completion is unknown. A disconnect SHALL discard unsent commands.

### Requirement: Portable configuration
Application exports SHALL be versioned and account for network policy, AppSec exclusions and idle scaling without exposing credentials or granting privileged settings on import.

#### Scenario: Portable configuration
- **WHEN** an imported setting cannot be applied safely
- **THEN** the caller receives an explicit refusal or warning before an unsafe change

#### Scenario: Policy ownership and backwards compatibility
- **WHEN** importing an unversioned template or a versioned export
- **THEN** the application SHALL validate portable team settings with the normal policy checks, reject unknown versions and refuse administrator-managed policy transfers. Exports SHALL disclose the presence of a required administrator policy without including its contents. Secret-flagged environment values and credentials managed outside the manifest SHALL remain redacted.
