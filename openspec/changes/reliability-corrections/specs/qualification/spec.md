## ADDED Requirements

### Requirement: Deterministic tests
Local and CI tests SHALL enumerate only intended source and script suites and budget subprocess time explicitly.

#### Scenario: Deterministic tests
- **WHEN** a nested release checkout exists
- **THEN** none of its fixtures run and routing tests have an explicit deadline
