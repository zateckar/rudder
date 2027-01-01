## ADDED Requirements

### Requirement: Exclusive restore and bounded lease failure
Rudder SHALL hold an OS-released exclusive database-volume guard before restoring, migrating or serving, and stop if lease renewal fails for a stale interval.

#### Scenario: Exclusive restore and bounded lease failure
- **WHEN** a second process starts while another serves or recovery resumes after a prepared journal
- **THEN** it cannot touch active state and a retry preserves the latest committed recovery copy


#### Scenario: Interrupted before replacement
- **WHEN** a prepared candidate still exists and the original received late commits
- **THEN** preserve both the earlier recovery image and the latest committed state before replacing the original

#### Scenario: Lost heartbeat
- **WHEN** renewal errors persist for a lease interval
- **THEN** exit before continuing worker operations
