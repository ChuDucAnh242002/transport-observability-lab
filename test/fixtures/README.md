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
