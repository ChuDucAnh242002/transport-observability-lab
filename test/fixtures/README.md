# Scenario data lineage and review

The scenario catalog is the source of truth for each fixture's scenario ID,
purpose, provenance, SHA-256 checksum and review record. The current profiles
are hand-authored synthetic values. They contain no customer or production data
and have not been calibrated against customer measurements.

## Reviewing a scenario

Review the fixture and its expected outcomes together with the service-policy
and simulation limitations documented in the repository README. In particular,
check that:

- the values, units, sample intervals and time sequence make sense for the
  stated service and scenario intent;
- the thresholds and expected route/workflow outcomes agree with the
  requirements or explicit model assumptions cited by the scenario;
- the profile is representative only to the extent supported by its cited
  evidence, and its remaining limitations are clear.

Do not use “domain-reviewed” to mean merely that the JSON parses or that the
simulator produces the expected result. A domain reviewer must assess the
transport meaning of the inputs. Use `reference-validated` only when the values
have been checked against a specific, cited reference; this is distinct from
customer validation.

After review, update that scenario's catalog entry:

- set `review.status` to `domain-reviewed` or `reference-validated`;
- record the reviewer using an approved name or role identifier, the review date
  in `YYYY-MM-DD` form, and at least one stable evidence reference such as a
  requirement ID and version;
- copy the current fixture SHA-256 into `review.reviewedFixtureSha256`.

The test verifies that this reviewed checksum matches the fixture's current
bytes. If a reviewed fixture changes, update its catalog `fixtureSha256` and
return its review record to `not-reviewed` until the changed data is reviewed
again. Never add raw customer data, confidential documents or credentials as
review evidence; cite an approved, sanitized reference instead.

## Review status at introduction

All eight implemented scenarios are `not-reviewed`. No domain expert has
reviewed these profiles as part of this change, and no customer or production
measurements were introduced. The checksum establishes which fixture bytes the
catalog describes; it does not establish that the values are realistic or
correct.

## Worked example: uplink backup capacity drops during verification

Fixture: `customer-uplink-capacity-drops.json`

Scenario ID: `uplink-failover-capacity-drops`

### Testable lab requirement

For this simulator, a route trial must roll back if any of its three distinct,
fresh verification samples shows that the backup fails the modeled service
throughput check. A later passing sample must not erase that earlier failure.
After rollback, the simulator must not immediately retry while the original
route remains degraded.

This is an explicit lab policy for exercising failover behavior. It is not an
Ericsson, customer, or transport-standard requirement.

### Inputs, units, and expected behavior

- The fictional uplink-heavy service has a demand of **60 Mbps** and a modeled
  minimum delivered throughput of **50 Mbps**.
- Samples are **2,000 ms (2 seconds)** apart. The simulator starts a trial
  after **three** fresh degraded samples on active route A, then checks **three**
  distinct fresh samples after switching to backup route B.
- The fixture estimates delivered throughput as
  `min(demand, capacity * (1 - utilization)) * (1 - lossRatio)`.
  Capacity and demand are in Mbps; utilization and loss ratio are fractions.
- The first backup verification sample passes: capacity **98 Mbps**,
  utilization **0.32**, and loss ratio **0.005** produce an estimated
  **59.70 Mbps**.
- The second verification sample fails: capacity **60 Mbps**, utilization
  **0.30**, and loss ratio **0.004** produce **41.83 Mbps**, below the
  **50 Mbps** minimum.
- The third verification sample recovers: capacity **94 Mbps**, utilization
  **0.26**, and loss ratio **0.004** produce **59.76 Mbps**. Despite this
  recovery, the earlier failed sample requires the trial to roll back to route
  A by the end of verification. The subsequent sample keeps route A selected
  and does not immediately start another trial.

### Limits of this evidence

These are fixed, hand-authored synthetic values, not measured network traffic
or customer data. Throughput is the simulator's backhaul estimate, not an
end-to-end measurement; the **2-second** interval, three-sample windows, and
rollback rule are lab assumptions. This case checks one deterministic sequence
and does not establish production performance, a failure probability, or
customer representativeness. Its expected behavior should be reviewed against
an approved requirement or documented lab policy before being described as
domain-validated.
