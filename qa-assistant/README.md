# AI-assisted QA: stale telemetry during verification

## Requirement and proposal

For this demonstration, the user confirmed the following simulator
requirement: if backup-path telemetry becomes stale during a route trial,
the simulator must roll back rather than retain the backup. This is a lab
policy, not an Ericsson or customer requirement.

The assistant inspected the existing simulator and tests, then proposed
[`proposals/stale-verification.mjs`](proposals/stale-verification.mjs).
The existing dashboard tests cover stale or missing backup telemetry before a
trial; the proposed case exercises staleness during verification. It pauses
sampling, checks that the trial is still active at the 6,000 ms freshness
boundary, and checks rollback at 6,001 ms, before the 10,000 ms trial timeout.
It also checks the workflow status, reason, and the other site's route.
The thresholds are current simulation rules, not domain-validated values.

## Review gate

**Test review: pending. Domain review: not performed.** The user confirmed
the requirement, not the generated test or its domain realism. No test data
was generated; the case uses the simulator's existing synthetic inputs.

The proposal is deliberately outside Node's default test discovery and is
not part of `npm test` or CI. A human must inspect the requirement, setup,
assertions and evidence before accepting it. After approval, a contributor can
move the case into the regular test suite, adjust its import, and record the
reviewer and decision in the change review. This is a manual review gate, not
an authentication or enforcement mechanism.

## Run and evidence

From the repository root:

```sh
node qa-assistant/check-stale-verification.mjs
```

The script runs the proposal against the current simulator. It then copies
the source and proposal into a temporary directory, removes only the
verification freshness check in that copy, and reruns the same proposal.
The check succeeds only when the baseline passes and the mutant fails at the
specific rollback assertion. It removes the temporary directory afterward;
it does not modify the working simulator or contact an AI service.

Observed in this session:

- Baseline: 1 proposed test passed.
- Controlled mutant: the rollback assertion failed, with route B instead of A
  at 6,001 ms. The command correctly reported 1 of 1 mutants detected.
- Regular `npm test`: 112 tests passed; the proposal was not discovered.

The mutant demonstrates sensitivity to one deliberately removed safeguard;
it does not prove broad fault detection, production behavior or test
correctness. The candidate itself still needs human review. Re-run the
command after changes; a previous result is not proof for changed inputs.

Evidence was observed at commit `82358e4` with existing uncommitted work. The
following SHA-256 values identify the principal files tested, not the full
environment or all transitive inputs:

```text
db4ece27766c8b37aac1ecd4eac77dee6dd6078d0517882d45fc398f72c7c316  src/simulator.mjs
da52d183efae21c1cc64000c1f797a33f531659fbf4f9ee9d778de73c2d3b5e4  qa-assistant/proposals/stale-verification.mjs
31f8b5130b02eb98190414a508e2e1595a91786e22e04f6ef876ade6771feaea  qa-assistant/check-stale-verification.mjs
```

The current Copilot assistant produced and ran the proposal using repository
tools. This is a recorded human-in-the-loop example, not a separately
implemented autonomous agent or a claim that AI reviewed its own output
independently.
