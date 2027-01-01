## ADDED Requirements

### Requirement: Worker operation exclusion and credential continuity
Provisioning and reboot SHALL exclude worker mutations and preserve a working worker token through failed reprovisioning. A new boot SHALL be distinguished from verified workload and routing recovery.

#### Scenario: Worker operation exclusion and credential continuity
- **WHEN** a restore holds the worker lock or provisioning fails before remote installation
- **THEN** maintenance is refused on contention and credentials remain usable after failure

#### Scenario: An interrupted token rotation is retried
- **WHEN** SSH disconnects after the worker may already have received the new credential
- **THEN** the control plane SHALL retain the previous token and one encrypted candidate, reuse that candidate on retry and retire the previous token only on a valid routing acknowledgement using the candidate

#### Scenario: The host comes back without its workloads
- **WHEN** a new boot ID and active systemd units are observed but an expected container is missing, running against intent, unhealthy or routing has no fresh installation acknowledgement
- **THEN** the response SHALL distinguish a verified new boot from incomplete recovery and report the missing evidence, respecting operator stops and sleeping workloads

#### Scenario: Provisioning and worker lifecycle operations race
- **WHEN** provisioning executes, including the reboot observation window after uncertain SSH delivery
- **THEN** the same worker mutation lock SHALL exclude overlapping deployments, storage transfers and target edits, reject unfinished storage and scale transitions, and never retry a reboot command after losing its response
