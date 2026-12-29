# Ericsson-Focused QA Requirements and Traceability Matrix

## Purpose

This matrix turns the transport observability lab into a quality engineering
portfolio artifact. Each requirement below is an explicit **lab policy** or
testable **lab behavior**. It is not an Ericsson, 5G, customer, or transport
standard requirement unless a requirement owner records and cites an approved
external basis.

The lab also uses synthetic, deterministic fixtures. Passing these requirements
demonstrates test coverage and software behavior; it does not establish
production readiness, network realism, or customer compliance.

## Status definitions

- **Covered**: the behavior is implemented and exercised by the identified
  automated test.
- **Partial**: behavior has implementation coverage, but evidence or traceability
  is incomplete.
- **Planned**: the behavior is identified for future implementation or
  automation.
- **Unreviewed**: synthetic input or expected output has not been reviewed by a
  transport-domain reviewer.

## Matrix

| Requirement ID | Priority | Testable lab requirement | Automated evidence | Status | Scenario or review gap |
|---|---|---|---|---|---|
| TOL-QA-001 | P0 | A route remains unchanged until three consecutive fresh degraded samples are collected. | `test/workflow.test.mjs`; `test/simulator.test.mjs`; `test/dashboard-e2e.test.mjs`; `robot/healthy_backup_path.robot` | Covered | Base lab policy is not externally approved. |
| TOL-QA-002 | P0 | An eligible backup must meet link health and modeled service checks before a trial starts. | `test/simulator.test.mjs`; `test/dashboard-e2e.test.mjs`; `robot/healthy_backup_path.robot`; `robot/blocked_backup_path.robot` | Partial | Backup fixtures are synthetic and unreviewed. |
| TOL-QA-003 | P0 | If the alternate is link-healthy but violates service policy, the route stays on its active path and the workflow becomes blocked. | `interactive-failover-blocked` fixture; `test/dashboard-e2e.test.mjs`; `robot/blocked_backup_path.robot` | Unreviewed | Needs domain review of the RTT 30 ms and jitter assumptions. |
| TOL-QA-004 | P0 | After switching, every verification sample must meet modeled service checks. Any failed sample requires rollback, even if a later sample recovers. | `uplink-failover-capacity-drops`; `test/workflow.test.mjs`; `test/simulator.test.mjs`; `robot/rollback_backup_path.robot` | Unreviewed | Needs service-capacity review and repeatability evidence. |
| TOL-QA-005 | P0 | A completed or rolled-back trial must not immediately retry while the original fault remains unchanged. | `test/workflow.test.mjs`; `test/dashboard-e2e.test.mjs`; `robot/rollback_backup_path.robot` | Covered | Verify the behavior across repeated and distributed faults. |
| TOL-QA-006 | P0 | A verification trial must use three distinct, fresh post-switch observations and time out when fresh observations are unavailable. | `test/simulator.test.mjs`; `test/dashboard-e2e.test.mjs` | Covered | Timeout timing is a lab assumption, not a production requirement. |
| TOL-QA-007 | P0 | Paused, stale, missing, or unreadable telemetry must not produce an unsafe route switch or a false pass. | `test/workflow.test.mjs`; `test/simulator.test.mjs`; `test/concurrency.test.mjs` | Partial | Expand stale and missing telemetry into a dedicated scenario matrix. |
| TOL-QA-008 | P1 | Service-only violations must not independently trigger a route switch. | `interactive-busy-hour`; `test/dashboard-e2e.test.mjs` | Unreviewed | Needs approval of service-policy boundary behavior. |
| TOL-QA-009 | P1 | The interactive service throughput, loss, RTT, and jitter checks must use the modeled values and explicit units from the scenario fixture. | `interactive-*` fixtures; `test/dashboard-e2e.test.mjs`; `test/simulator.test.mjs` | Unreviewed | Fixtures contain no customer or calibrated measurements. |
| TOL-QA-010 | P1 | The uplink-heavy service throughput and loss checks must use the modeled demand and delivered-throughput estimate. | `uplink-*` fixtures; `test/dashboard-e2e.test.mjs`; `test/simulator.test.mjs` | Unreviewed | Throughput is a modeled backhaul estimate, not end-to-end measurement. |
| TOL-QA-011 | P0 | Concurrent site workflows must collect, switch, verify, complete, or roll back independently. | `test/concurrency.test.mjs`; `test/workflow.test.mjs`; `test/dashboard-e2e.test.mjs` | Covered | Add more repeated overlapping-fault combinations. |
| TOL-QA-012 | P1 | A read-only or concurrent dashboard operation must not advance sample counts or mutate active workflow state. | `test/concurrency.test.mjs`; `test/server.test.mjs` | Covered | Add browser-level mutation checks if UI automation is introduced. |
| TOL-QA-013 | P1 | GNSS loss switches to PTP only after the lab's configured fresh checks and PTP verification succeed. | `test/simulator.test.mjs`; `test/server.test.mjs` | Partial | Timing behavior is deterministic simulation, not PTP protocol validation. |
| TOL-QA-014 | P1 | Loss of both timing references enters holdover and estimated error plus uncertainty grow with elapsed holdover time. | `test/simulator.test.mjs` | Partial | Rates and uncertainty are explicitly modeled assumptions. |
| TOL-QA-015 | P1 | Source disagreement is reported as uncertain; it must not be presented as spoofing or used as proof of which source is faulty. | `test/simulator.test.mjs`; `test/server.test.mjs` | Covered | Documentation and UI wording should remain explicit. |
| TOL-QA-016 | P1 | Scenario fixture changes must invalidate review status until the fixture checksum is reviewed again. | `test/fixtures/README.md`; `test/dashboard-e2e.test.mjs` | Covered | Applies to the catalog and fixture implementation. |

## Implemented scenario coverage

| Scenario ID | Decision category | Requirement links | Fixture | Current review |
|---|---|---|---|---|
| `interactive-baseline` | `remain` | TOL-QA-001, TOL-QA-007, TOL-QA-009 | `customer-interactive-baseline.json` | `not-reviewed` |
| `interactive-busy-hour` | `remain` | TOL-QA-008, TOL-QA-009 | `customer-interactive-busy-hour.json` | `not-reviewed` |
| `interactive-failover-viable` | `switch-and-retain` | TOL-QA-001, TOL-QA-002, TOL-QA-006, TOL-QA-009 | `customer-interactive-failover.json` | `not-reviewed` |
| `interactive-failover-blocked` | `block` | TOL-QA-002, TOL-QA-003, TOL-QA-009 | `customer-interactive-failover-blocked.json` | `not-reviewed` |
| `uplink-baseline` | `remain` | TOL-QA-001, TOL-QA-007, TOL-QA-010 | `customer-uplink-baseline.json` | `not-reviewed` |
| `uplink-busy-hour-capacity-blocked` | `block` | TOL-QA-002, TOL-QA-010 | `customer-busy-hour.json` | `not-reviewed` |
| `uplink-failover-viable` | `switch-and-retain` | TOL-QA-001, TOL-QA-002, TOL-QA-006, TOL-QA-010 | `customer-uplink-failover.json` | `not-reviewed` |
| `uplink-failover-capacity-drops` | `switch-and-rollback` | TOL-QA-004, TOL-QA-005, TOL-QA-006, TOL-QA-010 | `customer-uplink-capacity-drops.json` | `not-reviewed` |

The scenario catalog is the source of truth for fixture filenames, checksums,
review state, and scenario IDs:
[test/fixtures/scenario-catalog.json](../test/fixtures/scenario-catalog.json).
The catalog currently records all eight implemented profiles as
`not-reviewed`.

## Quality engineering exit criteria

For this portfolio baseline, a change is ready to merge only when:

- All P0 requirements with implemented behavior pass.
- No P0 fixture has an unexplained mismatch or incomplete trace.
- The scenario catalog and fixture checksums remain valid.
- A change to fixture values invalidates and re-performs its review record.
- Repeatability, Kubernetes recovery, and packet-lab evidence are recorded
  for the applicable change.
- Synthetic and review limitations remain visible in reports and documentation.

This matrix should be updated whenever a requirement, scenario, test name,
fixture, or release gate changes.
