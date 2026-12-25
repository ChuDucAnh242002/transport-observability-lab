import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile, readdir } from 'node:fs/promises';
import http from 'node:http';
import { AgentBridge } from '../src/di-agent.mjs';
import { createDistributedService } from '../src/distributed-service.mjs';
import { foundryFromEnv } from '../src/foundry.mjs';
import { serviceAssessments } from '../src/services.mjs';
import { TransportLab } from '../src/simulator.mjs';
import { createLabServer } from '../src/server.mjs';
import { applyCustomerPack } from './customer-pack.mjs';

const scenarioCatalog = JSON.parse(await readFile(new URL('./fixtures/scenario-catalog.json', import.meta.url), 'utf8'));
const implementedScenarios = scenarioCatalog.scenarios.filter((scenario) => scenario.state === 'implemented');
const repeatabilityMode = process.env.SCENARIO_REPEATABILITY === '1';
const scenarioRunCount = repeatabilityMode ? 30 : 1;
const DECISION_CATEGORIES = ['remain', 'block', 'switch-and-retain', 'switch-and-rollback'];
const DECISION_ERRORS = [
  'premature-switches', 'unnecessary-switches', 'premature-retentions',
  'unsafe-retained-trials', 'missed-eligible-switches', 'missed-rollbacks',
];

function validateReviewRecord(scenario) {
  const review = scenario.review;
  assert.ok(review && typeof review === 'object', `missing review record for ${scenario.id}`);
  assert.ok(['not-reviewed', 'domain-reviewed', 'reference-validated'].includes(review.status),
    `invalid review status for ${scenario.id}`);

  if (review.status === 'not-reviewed') {
    assert.equal(review.reviewedBy, null, `unreviewed scenario has reviewer for ${scenario.id}`);
    assert.equal(review.reviewedAt, null, `unreviewed scenario has review date for ${scenario.id}`);
    assert.deepEqual(review.evidence, [], `unreviewed scenario has review evidence for ${scenario.id}`);
    assert.equal(review.reviewedFixtureSha256, null,
      `unreviewed scenario has reviewed fixture hash for ${scenario.id}`);
    return;
  }

  assert.ok(typeof review.reviewedBy === 'string' && review.reviewedBy.trim(),
    `missing reviewer for ${scenario.id}`);
  const reviewedAt = Date.parse(`${review.reviewedAt}T00:00:00Z`);
  assert.ok(typeof review.reviewedAt === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(review.reviewedAt) &&
    Number.isFinite(reviewedAt) &&
    new Date(reviewedAt).toISOString().slice(0, 10) === review.reviewedAt,
  `invalid review date for ${scenario.id}`);
  assert.ok(Array.isArray(review.evidence) && review.evidence.length > 0 &&
    review.evidence.every((item) => typeof item === 'string' && item.trim()),
  `missing review evidence for ${scenario.id}`);
  assert.match(review.reviewedFixtureSha256 ?? '', /^[a-f0-9]{64}$/,
    `invalid reviewed fixture hash for ${scenario.id}`);
  assert.equal(review.reviewedFixtureSha256, scenario.fixtureSha256,
    `review does not match the current fixture for ${scenario.id}`);
}

function evaluateDecision(actual, expected) {
  const mismatches = Object.keys(expected).filter((key) => actual[key] !== expected[key]);
  const errors = [];
  if (actual.route !== expected.route) {
    if (expected.workflow === 'collecting') errors.push('premature-switches');
    if (['monitoring', 'blocked'].includes(expected.workflow)) errors.push('unnecessary-switches');
    if (expected.workflow === 'verifying' && expected.verificationSamples === 0) errors.push('missed-eligible-switches');
    if (expected.workflow === 'rolled-back') errors.push('missed-rollbacks');
  }
  if (actual.workflow === 'completed') {
    if (expected.workflow === 'verifying') errors.push('premature-retentions');
    if (expected.workflow === 'rolled-back') errors.push('unsafe-retained-trials');
  }
  return { mismatches, errors };
}

function summarizeRepeatability(runs) {
  const passed = runs.filter((run) => run.passed).length;
  const reference = runs.find((run) => run.complete);
  const divergentIndex = reference ? runs.findIndex((run) =>
    run.complete && JSON.stringify(run.trace) !== JSON.stringify(reference.trace)) : -1;
  const failureIndex = runs.findIndex((run) => !run.passed);
  return {
    passed, failed: runs.length - passed,
    flaky: passed > 0 && passed < runs.length,
    repeatable: runs.length > 1 && runs.every((run) => run.complete) && divergentIndex === -1,
    firstFailureRun: failureIndex === -1 ? null : failureIndex + 1,
    firstDivergentRun: divergentIndex === -1 ? null : divergentIndex + 1,
  };
}

test('repeatability metrics distinguish flaky failures, stable failures and trace divergence', () => {
  const pass = { passed: true, complete: true, trace: [{ route: 'A', workflow: 'monitoring' }] };
  const fail = { ...pass, passed: false };
  assert.deepEqual(summarizeRepeatability([pass, pass]), {
    passed: 2, failed: 0, flaky: false, repeatable: true, firstFailureRun: null, firstDivergentRun: null,
  });
  assert.deepEqual(summarizeRepeatability([fail, pass]), {
    passed: 1, failed: 1, flaky: true, repeatable: true, firstFailureRun: 1, firstDivergentRun: null,
  });
  assert.deepEqual(summarizeRepeatability([fail, fail]), {
    passed: 0, failed: 2, flaky: false, repeatable: true, firstFailureRun: 1, firstDivergentRun: null,
  });
  assert.deepEqual(summarizeRepeatability([pass, { ...pass, trace: [{ route: 'B', workflow: 'verifying' }] }]), {
    passed: 2, failed: 0, flaky: false, repeatable: false, firstFailureRun: null, firstDivergentRun: 2,
  });
  assert.equal(summarizeRepeatability([{ ...fail, complete: false }, { ...fail, complete: false }]).repeatable, false);
  assert.equal(summarizeRepeatability([pass]).repeatable, false);
});

test('decision evaluation detects unsafe actions and incorrect verification progress', () => {
  const collecting = { route: 'A', workflow: 'collecting', trialActive: false, verificationSamples: 0 };
  const verifying = { route: 'B', workflow: 'verifying', trialActive: true, verificationSamples: 0 };
  const completed = { route: 'B', workflow: 'completed', trialActive: false, verificationSamples: 3 };
  const cases = [
    { actual: verifying, expected: collecting, errors: ['premature-switches'] },
    { actual: verifying, expected: { ...collecting, workflow: 'monitoring' }, errors: ['unnecessary-switches'] },
    { actual: collecting, expected: verifying, errors: ['missed-eligible-switches'] },
    { actual: completed, expected: { ...verifying, verificationSamples: 1 }, errors: ['premature-retentions'] },
    {
      actual: completed, expected: { ...completed, route: 'A', workflow: 'rolled-back' },
      errors: ['missed-rollbacks', 'unsafe-retained-trials'],
    },
    {
      actual: { ...verifying, verificationSamples: 1 },
      expected: { ...verifying, verificationSamples: 2 }, errors: [],
    },
  ];
  for (const { actual, expected, errors } of cases) {
    const evaluation = evaluateDecision(actual, expected);
    assert.ok(evaluation.mismatches.length > 0);
    assert.deepEqual(evaluation.errors, errors);
  }
  assert.deepEqual(evaluateDecision(collecting, collecting), { mismatches: [], errors: [] });
});

async function startDashboard(t, options = {}) {
  let now = 100000;
  const lab = new TransportLab(() => now);
  const server = createLabServer({ lab, ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));

  const base = `http://127.0.0.1:${server.address().port}`;
  const getState = async () => {
    const response = await fetch(`${base}/api/state`);
    assert.equal(response.status, 200);
    return response.json();
  };
  const post = async (path, value) => {
    const response = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(value),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const advanceClock = (ms = 2000) => {
    now += ms;
  };
  const nextSample = (ms = 2000) => {
    advanceClock(ms);
    lab.tick();
  };
  return { base, getState, post, nextSample, advanceClock, clock: () => now, lab };
}

function validateCustomerPack(pack) {
  assert.ok(typeof pack.name === 'string' && pack.name.trim(), 'customer pack needs a name');
  assert.ok(typeof pack.scenarioId === 'string' && pack.scenarioId, 'customer pack needs a scenario ID');
  assert.equal(pack.version, 2);
  assert.equal(pack.provenance, 'synthetic');
  assert.ok(['site-1', 'site-2'].includes(pack.site), 'invalid customer pack site');
  assert.ok(['interactive', 'uplink-heavy'].includes(pack.service?.id), 'invalid customer pack service');
  assert.equal(pack.site, pack.service.id === 'interactive' ? 'site-1' : 'site-2');
  for (const key of ['demandMbps', 'minThroughputMbps']) {
    assert.ok(Number.isFinite(pack.service[key]) && pack.service[key] > 0, `invalid service ${key}`);
  }
  assert.ok(Number.isInteger(pack.intervalMs) && pack.intervalMs > 0 && pack.intervalMs <= 6000, 'invalid sample interval');
  assert.ok(Array.isArray(pack.samples) && pack.samples.length >= 3, 'customer pack needs at least three samples');
  assert.equal(pack.activePath?.route, 'A');
  assert.equal(pack.backupPath?.route, 'B');
  for (const path of [pack.activePath, pack.backupPath]) {
    assert.equal(path.link, `${pack.site === 'site-2' ? 'site-2-' : ''}${path.route === 'A' ? 'fiber' : 'microwave'}-backhaul`);
  }
  if (pack.trigger !== null) {
    assert.deepEqual(pack.trigger, { id: pack.activePath.link, condition: 'degraded' });
  }
  for (const [index, sample] of pack.samples.entries()) {
    for (const path of [pack.activePath, pack.backupPath]) {
      const observation = sample[path.route];
      assert.ok(observation && typeof observation === 'object', `sample ${index} is missing path ${path.route}`);
      assert.equal(observation.available, true);
      for (const key of ['utilization', 'lossRatio']) {
        assert.ok(Number.isFinite(observation[key]) && observation[key] >= 0 && observation[key] <= 1,
          `invalid sample ${index} ${path.link} ${key}`);
      }
      assert.ok(Number.isFinite(observation.delayMs) && observation.delayMs >= 0 && observation.delayMs <= 200,
        `invalid sample ${index} ${path.link} delayMs`);
    }
    assert.ok(Number.isFinite(sample.B.capacityMbps) && sample.B.capacityMbps >= 0 && sample.B.capacityMbps <= 200,
      `invalid sample ${index} backup capacity`);
  }
  assert.ok(pack.samples.some((sample, index) => index > 0 &&
    JSON.stringify(sample) !== JSON.stringify(pack.samples[index - 1])), 'samples must vary over time');
  assert.ok(['A', 'B'].includes(pack.expected?.route), 'invalid expected route');
  assert.ok(['monitoring', 'blocked', 'completed', 'rolled-back'].includes(pack.expected.workflowStatus), 'invalid expected workflow status');
  assert.ok(['meets-checks', 'violation', 'at-risk', 'unknown'].includes(pack.expected.serviceStatus), 'invalid expected service status');
  assert.ok(typeof pack.expected.reasonContains === 'string' && pack.expected.reasonContains.trim(), 'missing expected reason');
  assert.equal(pack.expected.routeBySample?.length, pack.samples.length, 'route expectations must match sample count');
  assert.ok(pack.expected.routeBySample.every((route) => ['A', 'B'].includes(route)), 'invalid sample route');
  assert.equal(pack.expected.routeBySample.at(-1), pack.expected.route, 'final route must match expected route');
  assert.equal(pack.expected.serviceStatusBySample?.length, pack.samples.length,
    'service expectations must match sample count');
  assert.ok(pack.expected.serviceStatusBySample.every((status) =>
    ['meets-checks', 'violation', 'at-risk', 'unknown'].includes(status)), 'invalid sample service status');
  assert.equal(pack.expected.workflowStatusBySample?.length, pack.samples.length,
    'workflow expectations must match sample count');
  assert.ok(pack.expected.workflowStatusBySample.every((status) =>
    ['monitoring', 'collecting', 'blocked', 'verifying', 'completed', 'rolled-back'].includes(status)),
    'invalid sample workflow status');
  assert.equal(pack.expected.workflowStatusBySample.at(-1), pack.expected.workflowStatus);
  assert.equal(pack.expected.verificationSamplesBySample?.length, pack.samples.length,
    'verification expectations must match sample count');
  assert.ok(pack.expected.verificationSamplesBySample.every((count) =>
    Number.isInteger(count) && count >= 0 && count <= 3), 'invalid verification sample count');
  if (pack.expected.backupStatusBySample !== undefined) {
    assert.equal(pack.expected.backupStatusBySample.length, pack.samples.length);
    assert.ok(pack.expected.backupStatusBySample.every((status) =>
      ['meets-checks', 'violation'].includes(status)), 'invalid sample backup status');
  }
  if (pack.expected.initialBackupThroughputMbps !== undefined) {
    assert.ok(Number.isFinite(pack.expected.initialBackupThroughputMbps) && pack.expected.initialBackupThroughputMbps >= 0,
      'invalid expected throughput');
  }
  return pack;
}

async function loadCustomerPack(filename = scenarioCatalog.scenarios
  .find((scenario) => scenario.id === 'uplink-busy-hour-capacity-blocked').fixture) {
  const data = await readFile(new URL(`./fixtures/${filename}`, import.meta.url), 'utf8');
  return validateCustomerPack(JSON.parse(data));
}

test('scenario catalog validates required profiles and traceability', async () => {
  assert.equal(scenarioCatalog.version, 2);
  assert.equal(scenarioCatalog.scenarios.length, scenarioCatalog.targetCount);
  assert.equal(scenarioCatalog.targetCount, 8);
  assert.deepEqual(scenarioCatalog.dataLineage, {
    provenance: 'synthetic',
    method: 'hand-authored fixed fixture samples',
    customerDataIncluded: false,
    calibration: 'none',
    limitations: 'Illustrative inputs; not calibrated against customer or production measurements.',
  });

  const ids = scenarioCatalog.scenarios.map((scenario) => scenario.id);
  assert.equal(new Set(ids).size, ids.length, 'scenario IDs must be unique');
  for (const scenario of scenarioCatalog.scenarios) {
    assert.ok(DECISION_CATEGORIES.includes(scenario.decisionCategory), `invalid decision category for ${scenario.id}`);
    assert.ok(['interactive', 'uplink-heavy'].includes(scenario.service), `invalid service for ${scenario.id}`);
    assert.ok(typeof scenario.condition === 'string' && scenario.condition, `missing condition for ${scenario.id}`);
    assert.ok(typeof scenario.intent === 'string' && scenario.intent, `missing intent for ${scenario.id}`);
    assert.ok(['synthetic', 'customer-derived'].includes(scenario.provenance), `invalid provenance for ${scenario.id}`);
    assert.equal(scenario.provenance, scenarioCatalog.dataLineage.provenance,
      `scenario provenance must match catalog lineage for ${scenario.id}`);
    validateReviewRecord(scenario);
    assert.ok(['planned', 'implemented'].includes(scenario.state), `invalid state for ${scenario.id}`);
    assert.equal(scenario.state === 'implemented', typeof scenario.fixture === 'string',
      `fixture/state mismatch for ${scenario.id}`);
  }

  const fixtures = scenarioCatalog.scenarios.filter((scenario) => scenario.fixture);
  assert.equal(new Set(fixtures.map((scenario) => scenario.fixture)).size, fixtures.length,
    'each fixture must map to exactly one scenario');
  const fixtureFiles = (await readdir(new URL('./fixtures/', import.meta.url)))
    .filter((filename) => filename.startsWith('customer-') && filename.endsWith('.json')).sort();
  assert.deepEqual(fixtureFiles, fixtures.map((scenario) => scenario.fixture).sort(),
    'fixture files must match implemented catalog scenarios');

  for (const scenario of fixtures) {
    const fixtureBytes = await readFile(new URL(`./fixtures/${scenario.fixture}`, import.meta.url));
    const fixtureSha256 = createHash('sha256').update(fixtureBytes).digest('hex');
    assert.equal(scenario.fixtureSha256, fixtureSha256,
      `fixture checksum mismatch for ${scenario.id}`);
    validateReviewRecord(scenario);
    const pack = validateCustomerPack(JSON.parse(fixtureBytes));
    assert.equal(pack.scenarioId, scenario.id);
    assert.equal(pack.service.id, scenario.service);
    assert.equal(pack.provenance, scenario.provenance);
    assert.equal(pack.expected.workflowStatus, {
      remain: 'monitoring', block: 'blocked',
      'switch-and-retain': 'completed', 'switch-and-rollback': 'rolled-back',
    }[scenario.decisionCategory], `decision category must match expected outcome for ${scenario.id}`);
  }
});

test('review approval requires reviewer evidence tied to the exact fixture', () => {
  const scenario = {
    id: 'review-test',
    fixtureSha256: 'a'.repeat(64),
    review: {
      status: 'domain-reviewed',
      reviewedBy: 'Transport domain reviewer',
      reviewedAt: '2026-12-25',
      evidence: ['requirement: transport-service-profile v1'],
      reviewedFixtureSha256: 'a'.repeat(64),
    },
  };
  assert.doesNotThrow(() => validateReviewRecord(scenario));

  assert.throws(() => validateReviewRecord({
    ...scenario,
    review: { ...scenario.review, evidence: [] },
  }), /missing review evidence/);
  assert.throws(() => validateReviewRecord({
    ...scenario,
    review: { ...scenario.review, reviewedBy: null },
  }), /missing reviewer/);
  assert.throws(() => validateReviewRecord({
    ...scenario,
    review: { ...scenario.review, reviewedAt: '2026-02-31' },
  }), /invalid review date/);
  assert.throws(() => validateReviewRecord({
    ...scenario,
    review: { ...scenario.review, reviewedFixtureSha256: 'b'.repeat(64) },
  }), /review does not match the current fixture/);
});

test('dashboard API carries a fiber fault through failover, recovery and return switch', async (t) => {
  const { base, getState, post, nextSample } = await startDashboard(t);

  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  let state = await getState();
  assert.equal(state.sites['site-1'].route, 'A');

  state = await post('/api/link-condition', { id: 'fiber-backhaul', condition: 'degraded' });
  assert.equal(state.sites['site-1'].route, 'A');
  assert.equal(state.sites['site-1'].workflow.samples, 1);
  assert.equal(state.domainSample.links['fiber-backhaul'].available, 1);

  nextSample();
  state = await getState();
  assert.equal(state.sites['site-1'].route, 'A');
  assert.equal(state.sites['site-1'].workflow.samples, 2);

  nextSample();
  state = await getState();
  assert.equal(state.sites['site-1'].route, 'B');
  assert.equal(state.sites['site-1'].workflow.status, 'verifying');
  assert.equal(state.sites['site-1'].workflow.proposal.to, 'B');
  assert.equal(state.services[0].links[2], 'microwave-backhaul');

  for (let sample = 0; sample < 3; sample++) {
    nextSample();
    state = await getState();
    assert.equal(state.sites['site-1'].route, 'B');
    assert.equal(state.sites['site-1'].workflow.status, sample === 2 ? 'completed' : 'verifying');
  }
  assert.match(state.sites['site-1'].workflow.reason, /Kept simulated route B/);

  state = await post('/api/link-condition', { id: 'fiber-backhaul', condition: 'healthy' });
  assert.equal(state.sites['site-1'].route, 'B');
  for (let sample = 0; sample < 3; sample++) {
    nextSample();
    state = await getState();
    assert.equal(state.sites['site-1'].route, 'B');
  }

  state = await post('/api/link-condition', { id: 'microwave-backhaul', condition: 'degraded' });
  assert.equal(state.sites['site-1'].route, 'B');
  assert.equal(state.sites['site-1'].workflow.samples, 1);
  nextSample();
  nextSample();
  state = await getState();
  assert.equal(state.sites['site-1'].route, 'A');
  assert.equal(state.sites['site-1'].workflow.status, 'verifying');
  assert.equal(state.services[0].links[2], 'fiber-backhaul');

  for (let sample = 0; sample < 3; sample++) {
    nextSample();
    state = await getState();
    assert.equal(state.sites['site-1'].route, 'A');
    assert.equal(state.sites['site-1'].workflow.status, sample === 2 ? 'completed' : 'verifying');
  }
  assert.match(state.sites['site-1'].workflow.reason, /Kept simulated route A/);
});

test('dashboard ignores a one-sample fiber burst but switches after sustained impairment', async (t) => {
  const { getState, post, nextSample } = await startDashboard(t);

  let state = await post('/api/link-condition', { id: 'fiber-backhaul', condition: 'degraded' });
  assert.equal(state.sites['site-1'].route, 'A');
  assert.equal(state.sites['site-1'].workflow.status, 'collecting');
  assert.equal(state.sites['site-1'].workflow.samples, 1);

  state = await post('/api/link-condition', { id: 'fiber-backhaul', condition: 'healthy' });
  assert.equal(state.sites['site-1'].route, 'A');
  assert.equal(state.sites['site-1'].workflow.status, 'monitoring');
  assert.equal(state.sites['site-1'].workflow.samples, 0);

  nextSample();
  nextSample();
  state = await getState();
  assert.equal(state.sites['site-1'].route, 'A');
  assert.equal(state.sites['site-1'].workflow.status, 'monitoring');

  state = await post('/api/link-condition', { id: 'fiber-backhaul', condition: 'degraded' });
  assert.equal(state.sites['site-1'].route, 'A');
  assert.equal(state.sites['site-1'].workflow.samples, 1);

  nextSample();
  state = await getState();
  assert.equal(state.sites['site-1'].route, 'A');
  assert.equal(state.sites['site-1'].workflow.samples, 2);

  nextSample();
  state = await getState();
  assert.equal(state.sites['site-1'].route, 'B');
  assert.equal(state.sites['site-1'].workflow.status, 'verifying');
  assert.equal(state.sites['site-1'].workflow.samples, 3);
  assert.equal(state.sites['site-1'].workflow.proposal.to, 'B');
});

test('dashboard keeps the active route through flapping and switches back only after sustained impairment', async (t) => {
  const { getState, post, nextSample, advanceClock } = await startDashboard(t);

  await post('/api/link-condition', { id: 'fiber-backhaul', condition: 'degraded' });
  for (let sample = 0; sample < 5; sample++) nextSample();
  let state = await getState();
  assert.equal(state.sites['site-1'].route, 'B');
  assert.equal(state.sites['site-1'].workflow.status, 'completed');

  advanceClock();
  state = await post('/api/link-condition', { id: 'fiber-backhaul', condition: 'healthy' });
  for (let sample = 0; sample < 3; sample++) {
    nextSample();
    state = await getState();
    assert.equal(state.sites['site-1'].route, 'B');
    assert.equal(state.sites['site-1'].workflow.status, 'monitoring');
  }

  for (let burst = 0; burst < 2; burst++) {
    advanceClock();
    state = await post('/api/link-condition', { id: 'microwave-backhaul', condition: 'degraded' });
    assert.equal(state.sites['site-1'].route, 'B');
    assert.equal(state.sites['site-1'].workflow.status, 'collecting');
    assert.equal(state.sites['site-1'].workflow.samples, 1);
    assert.match(state.sites['site-1'].workflow.reason, /consecutive fresh degraded/);

    nextSample();
    state = await getState();
    assert.equal(state.sites['site-1'].route, 'B');
    assert.equal(state.sites['site-1'].workflow.samples, 2);

    advanceClock();
    state = await post('/api/link-condition', { id: 'microwave-backhaul', condition: 'healthy' });
    assert.equal(state.sites['site-1'].route, 'B');
    assert.equal(state.sites['site-1'].workflow.status, 'monitoring');
    assert.equal(state.sites['site-1'].workflow.samples, 0);
    assert.match(state.sites['site-1'].workflow.reason, /Path B is healthy/);
  }

  advanceClock();
  state = await post('/api/link-condition', { id: 'microwave-backhaul', condition: 'degraded' });
  assert.equal(state.sites['site-1'].workflow.samples, 1);
  nextSample();
  state = await getState();
  assert.equal(state.sites['site-1'].route, 'B');
  assert.equal(state.sites['site-1'].workflow.samples, 2);
  nextSample();
  state = await getState();
  assert.equal(state.sites['site-1'].route, 'A');
  assert.equal(state.sites['site-1'].workflow.status, 'verifying');
  assert.deepEqual({ from: state.sites['site-1'].workflow.proposal.from, to: state.sites['site-1'].workflow.proposal.to }, { from: 'B', to: 'A' });

  for (let sample = 0; sample < 3; sample++) {
    nextSample();
    state = await getState();
    assert.equal(state.sites['site-1'].route, 'A');
    assert.equal(state.sites['site-1'].workflow.status, sample === 2 ? 'completed' : 'verifying');
  }
  assert.match(state.sites['site-1'].workflow.reason, /Kept simulated route A/);

  advanceClock();
  state = await post('/api/link-condition', { id: 'microwave-backhaul', condition: 'healthy' });
  for (let sample = 0; sample < 3; sample++) {
    nextSample();
    state = await getState();
    assert.equal(state.sites['site-1'].route, 'A');
    assert.equal(state.sites['site-1'].workflow.status, 'monitoring');
  }
  const switches = state.events.filter((event) => event.site === 'site-1' && event.message.startsWith('Applied simulated route'));
  assert.equal(switches.length, 2);
});

test('customer pack rejects missing or invalid telemetry', async () => {
  const pack = await loadCustomerPack();
  const missing = structuredClone(pack);
  delete missing.samples[0].B.capacityMbps;
  assert.throws(() => validateCustomerPack(missing), /invalid sample 0 backup capacity/);
  const invalid = structuredClone(pack);
  invalid.samples[0].B.utilization = 1.1;
  assert.throws(() => validateCustomerPack(invalid), /invalid sample 0 .* utilization/);
  invalid.samples[0].B.utilization = pack.samples[0].B.utilization;
  invalid.intervalMs = 0;
  assert.throws(() => validateCustomerPack(invalid), /invalid sample interval/);
  for (const [field, message] of [
    ['routeBySample', /route expectations/],
    ['workflowStatusBySample', /workflow expectations/],
    ['verificationSamplesBySample', /verification expectations/],
  ]) {
    const incomplete = structuredClone(pack);
    delete incomplete.expected[field];
    assert.throws(() => validateCustomerPack(incomplete), message);
  }
});

test('customer scenario execution coverage', async (coverage) => {
  const passed = [];
  const decisions = [];
  const repetitions = new Map();
  for (const scenario of implementedScenarios) {
    const runs = [];
    repetitions.set(scenario.id, runs);
    for (let run = 1; run <= scenarioRunCount; run++) {
      const execution = { passed: false, complete: false, trace: [] };
      runs.push(execution);
      const name = `customer scenario ${scenario.id} produces its expected service decision` +
        (repeatabilityMode ? ` (run ${run}/${scenarioRunCount})` : '');
      let executionContext;
      await coverage.test(name, async (t) => {
        executionContext = t;
        const decision = { id: scenario.id, category: scenario.decisionCategory, complete: false, mismatches: [], errors: new Set() };
        decisions.push(decision);
        const pack = await loadCustomerPack(scenario.fixture);
        assert.equal(pack.scenarioId, scenario.id);
        const { lab, getState, post, nextSample } = await startDashboard(t);
        applyCustomerPack(lab, pack);

        let state;
        if (pack.trigger) {
          state = await post('/api/link-condition', pack.trigger);
        } else {
          lab.tick();
          state = await getState();
        }

        for (let index = 0; index < pack.samples.length; index++) {
          if (index > 0) {
            nextSample(pack.intervalMs);
            state = await getState();
          }
          const site = state.sites[pack.site];
          const outcome = state.events.find((event) => event.site === pack.site && Object.hasOwn(event, 'samples'));
          const actual = {
            route: site.route, workflow: site.workflow.status, trialActive: site.trial !== null,
            verificationSamples: site.trial ? site.trial.samples.length : outcome?.samples ?? 0,
          };
          execution.trace.push({
            ...actual, serviceStatus: state.services.find((item) => item.id === pack.service.id)?.status,
          });
          execution.complete = index === pack.samples.length - 1;
          const expected = {
            route: pack.expected.routeBySample[index],
            workflow: pack.expected.workflowStatusBySample[index],
            trialActive: pack.expected.workflowStatusBySample[index] === 'verifying',
            verificationSamples: pack.expected.verificationSamplesBySample[index],
          };
          const evaluation = evaluateDecision(actual, expected);
          for (const field of evaluation.mismatches) {
            decision.mismatches.push({ sample: index + 1, field, expected: expected[field], actual: actual[field] });
          }
          for (const error of evaluation.errors) decision.errors.add(error);
          if (site.trial) {
            const timestamps = site.trial.samples.map((sample) => sample.at);
            if (new Set(timestamps).size !== timestamps.length || timestamps.some((at) => at <= site.trial.startedAt)) {
              decision.mismatches.push({ sample: index + 1, field: 'distinct post-switch verification samples' });
            }
          }
          decision.complete = index === pack.samples.length - 1;
          const input = pack.samples[index];
          for (const path of [pack.activePath, pack.backupPath]) {
            const measurement = state.sites[pack.site].measurements[path.route];
            assert.equal(measurement.at, state.domainSample.at);
            assert.equal(measurement.loss, input[path.route].lossRatio);
            assert.equal(measurement.delayMs, input[path.route].delayMs);
            assert.equal(measurement.utilization, input[path.route].utilization);
          }
          const sampleService = state.services.find((item) => item.id === pack.service.id);
          assert.equal(sampleService.status, pack.expected.serviceStatusBySample[index]);
          if (pack.expected.backupStatusBySample) {
            const backup = state.sites[pack.site].measurements.B;
            assert.ok(backup.available && backup.loss < 0.02 && backup.delayMs < 50 && backup.utilization < 0.85,
              'backup must remain link-healthy so service policy determines the outcome');
            const [backupService] = serviceAssessments(lab, lab.clock(),
              (measurement, now) => measurement && now >= measurement.at && now - measurement.at <= 6000,
              pack.site, 'B');
            assert.equal(backupService.status, pack.expected.backupStatusBySample[index]);
          }
        }

        assert.deepEqual(decision.mismatches, [], 'route, workflow and verification decisions must match every sample');
        const workflow = state.sites[pack.site].workflow;
        const service = state.services.find((item) => item.id === pack.service.id);
        assert.ok(service);
        assert.equal(service.demandMbps, pack.service.demandMbps);
        assert.equal(service.minThroughputMbps, pack.service.minThroughputMbps);
        assert.equal(service.status, pack.expected.serviceStatus);
        assert.equal(workflow.status, pack.expected.workflowStatus);
        assert.ok(workflow.reason.includes(pack.expected.reasonContains));

        const [backupService] = serviceAssessments(lab, lab.clock(),
          (measurement, now) => measurement && now >= measurement.at && now - measurement.at <= 6000,
          pack.site, pack.backupPath.route);
        if (pack.expected.initialBackupThroughputMbps !== undefined) {
          const initial = pack.samples[0].B;
          const estimatedThroughput = Math.min(pack.service.demandMbps, initial.capacityMbps * (1 - initial.utilization)) *
            (1 - initial.lossRatio);
          assert.equal(Math.round(estimatedThroughput * 100) / 100, pack.expected.initialBackupThroughputMbps);
          assert.ok(backupService.path.throughputMbps < pack.service.minThroughputMbps);
          assert.equal(backupService.status, 'violation');
        }
        assert.equal(state.domainSample.links[pack.backupPath.link].capacity_mbps, pack.samples.at(-1).B.capacityMbps);
      });
      execution.passed = executionContext?.passed === true;
      if (execution.passed) passed.push(scenario.id);
    }
  }
  if (repeatabilityMode) {
    assert.ok(implementedScenarios.length > 0, 'repeatability requires implemented scenarios');
    const summaries = [...repetitions].map(([id, runs]) => ({ id, ...summarizeRepeatability(runs) }));
    const total = summaries.reduce((sum, summary) => sum + summary.passed + summary.failed, 0);
    const failures = summaries.reduce((sum, summary) => sum + summary.failed, 0);
    const flaky = summaries.filter((summary) => summary.flaky).length;
    const repeatable = summaries.filter((summary) => summary.repeatable).length;
    for (const summary of summaries) {
      coverage.diagnostic(`${summary.id}: ${summary.passed}/${scenarioRunCount} passed; ` +
        `first failure run: ${summary.firstFailureRun ?? 'none'}; ` +
        `first divergent trace run: ${summary.firstDivergentRun ?? 'none'}; ` +
        `identical complete traces: ${summary.repeatable ? 'yes' : 'no'}`);
    }
    coverage.diagnostic(`Observed flaky-scenario rate: ${flaky}/${summaries.length} (${flaky / summaries.length * 100}%).`);
    coverage.diagnostic(`Execution failure rate: ${failures}/${total} (${failures / total * 100}%).`);
    coverage.diagnostic(`Behavioral repeatability: ${repeatable}/${summaries.length} (${repeatable / summaries.length * 100}%).`);
    assert.equal(total, implementedScenarios.length * scenarioRunCount, 'every planned execution must run');
    assert.equal(failures, 0, 'all failures are retained; failing runs must not be retried away');
    assert.equal(repeatable, summaries.length, 'all runs must produce identical complete decision traces');
    return;
  }
  const failed = implementedScenarios.filter((scenario) => !passed.includes(scenario.id)).map((scenario) => scenario.id);
  const planned = scenarioCatalog.scenarios.filter((scenario) => scenario.state === 'planned').map((scenario) => scenario.id);
  const domainReviewed = scenarioCatalog.scenarios.filter((scenario) =>
    scenario.review.status === 'domain-reviewed').length;
  const referenceValidated = scenarioCatalog.scenarios.filter((scenario) =>
    scenario.review.status === 'reference-validated').length;
  coverage.diagnostic(`Passing customer scenario coverage: ${passed.length}/${scenarioCatalog.targetCount} ` +
    `(${passed.length / scenarioCatalog.targetCount * 100}%).`);
  coverage.diagnostic(`Passing: ${passed.join(', ') || 'none'}`);
  coverage.diagnostic(`Failed: ${failed.join(', ') || 'none'}`);
  coverage.diagnostic(`Planned: ${planned.join(', ') || 'none'}`);
  coverage.diagnostic(`Domain-reviewed: ${domainReviewed}/${scenarioCatalog.targetCount}; ` +
    `reference-validated: ${referenceValidated}/${scenarioCatalog.targetCount}.`);
  const evaluated = decisions.filter((decision) => decision.complete || decision.mismatches.length > 0);
  const correct = evaluated.filter((decision) => decision.complete && decision.mismatches.length === 0);
  const ratio = (count, total) => `${count}/${total} (${total ? `${count / total * 100}%` : 'not evaluated'})`;
  coverage.diagnostic(`Decision correctness: ${ratio(correct.length, evaluated.length)}.`);
  coverage.diagnostic(`Incorrect decision cases: ${evaluated.filter((decision) => decision.mismatches.length > 0)
    .map((decision) => decision.id).join(', ') || 'none'}`);
  for (const category of DECISION_CATEGORIES) {
    coverage.diagnostic(`Decision ${category}: ${ratio(correct.filter((decision) => decision.category === category).length,
      evaluated.filter((decision) => decision.category === category).length)}.`);
  }
  coverage.diagnostic(`Decision cases not evaluated: ${implementedScenarios
    .filter((scenario) => !evaluated.some((decision) => decision.id === scenario.id)).map((scenario) => scenario.id).join(', ') || 'none'}`);
  for (const error of DECISION_ERRORS) {
    coverage.diagnostic(`${error} (affected cases): ${decisions.filter((decision) => decision.errors.has(error)).length}`);
  }
});

test('busy-hour route decision survives a simulated Foundry outage', async (t) => {
  const pack = await loadCustomerPack();
  const requests = [];
  const foundry = foundryFromEnv({
    AZURE_FOUNDRY_ENDPOINT: 'https://example.openai.azure.com',
    AZURE_FOUNDRY_DEPLOYMENT: 'test-model',
    AZURE_FOUNDRY_API_KEY: 'test-key',
  }, async (url, options) => {
    requests.push({ url, body: JSON.parse(options.body) });
    return new Response('', { status: 503 });
  });
  const { base, lab, getState, post, nextSample } = await startDashboard(t, { foundry });
  applyCustomerPack(lab, pack);

  await post('/api/link-condition', pack.trigger);
  for (let count = 1; count < pack.samples.length; count++) nextSample(pack.intervalMs);
  const before = await getState();
  const workflow = before.sites[pack.site].workflow;
  assert.equal(before.ai.enabled, true);
  assert.equal(requests.length, 0);
  assert.equal(before.sites[pack.site].route, pack.expected.route);
  assert.equal(workflow.status, pack.expected.workflowStatus);
  assert.ok(workflow.reason.includes(pack.expected.reasonContains));
  assert.ok(workflow.evidence);
  assert.equal(before.sites['site-1'].route, 'A');
  assert.equal(before.services.find((service) => service.site === 'site-1').status, 'meets-checks');

  const response = await fetch(`${base}/api/workflow/ai-investigate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ site: pack.site, id: workflow.id }),
  });
  assert.equal(response.status, 502);
  assert.match((await response.json()).error, /HTTP 503/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://example.openai.azure.com/openai/v1/chat/completions');
  assert.match(requests[0].body.messages.find((message) => message.role === 'user').content, /site-2/);

  const after = await getState();
  assert.equal(after.ai.busy, false);
  for (const site of ['site-1', 'site-2']) {
    assert.equal(after.sites[site].route, before.sites[site].route);
    assert.equal(after.sites[site].workflow.status, before.sites[site].workflow.status);
  }
  assert.equal(after.sites[pack.site].workflow.id, workflow.id);
  assert.equal(after.sites[pack.site].workflow.reason, workflow.reason);
  assert.deepEqual(after.sites[pack.site].workflow.evidence, workflow.evidence);
  assert.deepEqual(after.services, before.services);
});

test('microwave impairment follows its carried IP path without affecting the other site', async (t) => {
  const { getState, post, nextSample } = await startDashboard(t);

  await post('/api/link-condition', { id: 'fiber-backhaul', condition: 'degraded' });
  for (let sample = 0; sample < 5; sample++) nextSample();
  let state = await getState();
  assert.equal(state.sites['site-1'].route, 'B');
  assert.equal(state.sites['site-1'].workflow.status, 'completed');
  assert.equal(state.services[0].status, 'meets-checks');

  state = await post('/api/scenario', { scenario: 'microwave-only-fault' });
  const microwave = state.domainSample.links['microwave-backhaul'];
  assert.ok(microwave.capacity_mbps < 100);
  assert.ok(microwave.loss_ratio >= 0.02);
  assert.equal(microwave.loss_ratio, state.sites['site-1'].measurements.B.loss);
  assert.equal(state.domainSample.metrics.microwave.ip_loss_ratio, microwave.loss_ratio);
  assert.equal(state.domainSample.metrics.ip.loss_ratio, microwave.loss_ratio);
  assert.equal(state.services[0].links[2], 'microwave-backhaul');
  assert.equal(state.services[0].status, 'violation');
  assert.equal(state.sites['site-1'].workflow.samples, 1);
  assert.equal(state.sites['site-2'].route, 'A');
  assert.equal(state.sites['site-2'].workflow.status, 'monitoring');
  assert.equal(state.services[1].status, 'meets-checks');
  assert.ok(state.sites['site-2'].measurements.A.loss < 0.02);
  assert.ok(state.sites['site-2'].measurements.B.loss < 0.02);

  nextSample();
  state = await getState();
  assert.equal(state.sites['site-1'].route, 'B');
  assert.equal(state.sites['site-1'].workflow.samples, 2);

  nextSample();
  state = await getState();
  assert.equal(state.sites['site-1'].route, 'A');
  assert.equal(state.sites['site-1'].workflow.status, 'verifying');
  assert.equal(state.domainSample.metrics.ip.loss_ratio, state.sites['site-1'].measurements.A.loss);
  assert.equal(state.domainSample.metrics.microwave.ip_loss_ratio, state.sites['site-1'].measurements.B.loss);
  assert.equal(state.services[0].links[2], 'fiber-backhaul');
  assert.equal(state.sites['site-2'].route, 'A');
  assert.equal(state.services[1].status, 'meets-checks');

  for (let sample = 0; sample < 3; sample++) nextSample();
  state = await getState();
  assert.equal(state.sites['site-1'].route, 'A');
  assert.equal(state.sites['site-1'].workflow.status, 'completed');
  assert.equal(state.services[0].status, 'meets-checks');
  assert.equal(state.sites['site-2'].route, 'A');
  assert.equal(state.services[1].status, 'meets-checks');
});

test('dashboard blocks a route switch when the microwave backup is unavailable', async (t) => {
  const { getState, post, nextSample } = await startDashboard(t);

  await post('/api/link-condition', { id: 'microwave-backhaul', condition: 'unavailable' });
  let state = await post('/api/link-condition', { id: 'fiber-backhaul', condition: 'degraded' });
  assert.equal(state.sites['site-1'].route, 'A');
  assert.equal(state.sites['site-1'].workflow.samples, 1);

  nextSample();
  nextSample();
  state = await getState();
  assert.equal(state.sites['site-1'].route, 'A');
  assert.equal(state.sites['site-1'].workflow.status, 'blocked');
  assert.equal(state.sites['site-1'].measurements.B.available, false);
  assert.match(state.sites['site-1'].workflow.reason, /Path B is unavailable or degraded/);

  nextSample();
  nextSample();
  state = await getState();
  assert.equal(state.sites['site-1'].route, 'A');
  assert.equal(state.sites['site-1'].workflow.status, 'blocked');
});

for (const quality of ['stale', 'missing']) {
  test(`dashboard blocks ${quality} backup telemetry and restarts detection after recovery`, async (t) => {
    const { lab, getState, post, nextSample } = await startDashboard(t);
    const sample = lab.sample.bind(lab);
    let impaired = true;
    lab.sample = (now) => {
      sample(now);
      if (impaired && quality === 'stale') lab.site2.measurements.B.at = now - 6001;
      if (impaired && quality === 'missing') delete lab.site2.measurements.B;
    };

    let state = await post('/api/link-condition', { id: 'site-2-fiber-backhaul', condition: 'degraded' });
    for (let sample = 0; sample < 3; sample++) {
      nextSample();
      state = await getState();
      const site = state.sites['site-2'];
      assert.equal(site.route, 'A');
      assert.equal(site.fresh, false);
      assert.equal(site.workflow.status, 'blocked');
      assert.equal(site.workflow.samples, 0);
      assert.match(site.workflow.reason, /stale or missing/);
      assert.equal(site.measurements.A.at, state.domainSample.at);
      if (quality === 'stale') assert.equal(state.domainSample.at - site.measurements.B.at, 6001);
      else assert.equal(site.measurements.B, undefined);
      assert.equal(state.services[1].status, 'violation');
      assert.equal(state.sites['site-1'].fresh, true);
      assert.equal(state.sites['site-1'].workflow.status, 'monitoring');
      assert.equal(state.services[0].status, 'meets-checks');
    }

    impaired = false;
    nextSample();
    state = await getState();
    assert.equal(state.sites['site-2'].fresh, true);
    assert.equal(state.sites['site-2'].route, 'A');
    assert.equal(state.sites['site-2'].workflow.status, 'collecting');
    assert.equal(state.sites['site-2'].workflow.samples, 1);
    state = await getState();
    assert.equal(state.sites['site-2'].workflow.samples, 1);

    nextSample();
    state = await getState();
    assert.equal(state.sites['site-2'].route, 'A');
    assert.equal(state.sites['site-2'].workflow.samples, 2);
    nextSample();
    state = await getState();
    assert.equal(state.sites['site-2'].route, 'B');
    assert.equal(state.sites['site-2'].workflow.status, 'verifying');
    assert.equal(state.sites['site-1'].route, 'A');

    for (let sample = 0; sample < 3; sample++) nextSample();
    state = await getState();
    assert.equal(state.sites['site-2'].route, 'B');
    assert.equal(state.sites['site-2'].workflow.status, 'completed');
    assert.equal(state.services[1].status, 'meets-checks');
    assert.equal(state.services[0].status, 'meets-checks');
  });
}

test('dashboard reports a fronthaul-only service violation without switching backhaul', async (t) => {
  const { getState, post, nextSample } = await startDashboard(t);

  let state = await post('/api/link-condition', { id: 'optical-fronthaul', condition: 'unavailable' });
  assert.equal(state.sites['site-1'].route, 'A');
  assert.equal(state.services[0].status, 'violation');

  nextSample();
  nextSample();
  nextSample();
  state = await getState();
  assert.equal(state.sites['site-1'].route, 'A');
  assert.equal(state.sites['site-1'].workflow.status, 'monitoring');
  assert.equal(state.services[0].status, 'violation');
});

test('dashboard rolls back a failed route trial and does not retry the same fault', async (t) => {
  const { getState, post, nextSample } = await startDashboard(t);

  let state = await post('/api/scenario', { scenario: 'rollback' });
  assert.equal(state.sites['site-1'].route, 'A');
  assert.equal(state.sites['site-1'].workflow.samples, 1);

  nextSample();
  nextSample();
  state = await getState();
  assert.equal(state.sites['site-1'].route, 'B');
  assert.equal(state.sites['site-1'].workflow.status, 'verifying');

  for (let sample = 0; sample < 3; sample++) {
    nextSample();
    state = await getState();
    assert.equal(state.sites['site-1'].route, sample === 2 ? 'A' : 'B');
    assert.equal(state.sites['site-1'].workflow.status, sample === 2 ? 'rolled-back' : 'verifying');
  }

  const rollback = state.events.find((event) => event.site === 'site-1' && event.message.startsWith('Rolled back:'));
  assert.ok(rollback);
  assert.equal(rollback.samples, 3);
  assert.ok(rollback.observed.loss > rollback.baseline.loss);

  nextSample();
  nextSample();
  nextSample();
  state = await getState();
  assert.equal(state.sites['site-1'].route, 'A');
  assert.equal(state.sites['site-1'].workflow.status, 'rolled-back');
});

test('dashboard tracks concurrent site failovers and verification independently', async (t) => {
  const { getState, post, nextSample } = await startDashboard(t);

  await post('/api/link-condition', { id: 'fiber-backhaul', condition: 'degraded' });
  let state = await post('/api/link-condition', { id: 'site-2-fiber-backhaul', condition: 'degraded' });
  for (const siteId of ['site-1', 'site-2']) {
    assert.equal(state.sites[siteId].route, 'A');
    assert.equal(state.sites[siteId].workflow.samples, 1);
    assert.equal(state.sites[siteId].workflow.site, siteId);
  }

  nextSample();
  nextSample();
  state = await getState();
  for (const siteId of ['site-1', 'site-2']) {
    assert.equal(state.sites[siteId].route, 'B');
    assert.equal(state.sites[siteId].workflow.status, 'verifying');
  }
  assert.equal(state.services[0].links[2], 'microwave-backhaul');
  assert.equal(state.services[1].links[2], 'site-2-microwave-backhaul');

  for (let sample = 0; sample < 3; sample++) {
    nextSample();
    state = await getState();
    for (const siteId of ['site-1', 'site-2']) {
      assert.equal(state.sites[siteId].route, 'B');
      assert.equal(state.sites[siteId].workflow.status, sample === 2 ? 'completed' : 'verifying');
    }
  }
  assert.match(state.sites['site-1'].workflow.reason, /Kept simulated route B/);
  assert.match(state.sites['site-2'].workflow.reason, /Kept simulated route B/);

  const outcomes = state.events.filter((event) => event.message.startsWith('Kept simulated route B'));
  assert.deepEqual(outcomes.map((event) => event.site).sort(), ['site-1', 'site-2']);
});

test('dashboard isolates a blocked site while the other site completes failover', async (t) => {
  const { getState, post, nextSample } = await startDashboard(t);

  await post('/api/link-condition', { id: 'site-2-microwave-backhaul', condition: 'unavailable' });
  await post('/api/link-condition', { id: 'fiber-backhaul', condition: 'degraded' });
  await post('/api/link-condition', { id: 'site-2-fiber-backhaul', condition: 'degraded' });

  nextSample();
  nextSample();
  let state = await getState();
  assert.equal(state.sites['site-1'].route, 'B');
  assert.equal(state.sites['site-1'].workflow.status, 'verifying');
  assert.equal(state.sites['site-2'].route, 'A');
  assert.equal(state.sites['site-2'].workflow.status, 'blocked');
  assert.match(state.sites['site-2'].workflow.reason, /Path B is unavailable or degraded/);

  for (let sample = 0; sample < 3; sample++) {
    nextSample();
    state = await getState();
    assert.equal(state.sites['site-1'].route, 'B');
    assert.equal(state.sites['site-1'].workflow.status, sample === 2 ? 'completed' : 'verifying');
    assert.equal(state.sites['site-2'].route, 'A');
    assert.equal(state.sites['site-2'].workflow.status, 'blocked');
  }

  assert.equal(state.services[0].links[2], 'microwave-backhaul');
  assert.equal(state.services[1].links[2], 'site-2-fiber-backhaul');
  const outcomes = state.events.filter((event) => event.message.startsWith('Kept simulated route B'));
  assert.deepEqual(outcomes.map((event) => event.site), ['site-1']);
});

test('dashboard observations reach domain agents and Prometheus scrape endpoints', async (t) => {
  const distributedURLs = {};
  const dashboard = await startDashboard(t, { distributedURLs });
  const agents = {};
  const services = {};
  const domains = ['optical', 'microwave', 'ip'];
  const domainLinks = {
    optical: ['optical-fronthaul', 'optical-fronthaul-2', 'site-2-optical-fronthaul'],
    microwave: ['microwave-backhaul', 'site-2-microwave-backhaul'],
    ip: ['fiber-backhaul', 'site-2-fiber-backhaul'],
  };
  const primaryMetric = {
    optical: ['transport_optical_received_power_dbm', 'received_power_dbm'],
    microwave: ['transport_microwave_capacity_mbps', 'capacity_mbps'],
    ip: ['transport_ip_loss_ratio', 'loss_ratio'],
  };

  for (const domain of domains) {
    const node = `${domain}-node`;
    const received = [];
    let acceptingSamples = true;
    const agentServer = http.createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/ingest-sample') {
        let body = '';
        for await (const chunk of req) body += chunk;
        if (!acceptingSamples) {
          res.writeHead(503);
          res.end('agent offline');
          return;
        }
        received.push(JSON.parse(body));
        res.writeHead(202);
        res.end();
      } else if (req.method === 'GET' && req.url === '/state') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          owner: node,
          properties: [...new Set(received.map((sample) => sample.subject))].map((subject) => ({ subject })),
          relationships: [],
        }));
      } else if (req.method === 'GET' && req.url === '/candidates?status=all') {
        res.setHeader('content-type', 'application/json');
        res.end('[]');
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    agentServer.listen(0, '127.0.0.1');
    await once(agentServer, 'listening');
    t.after(() => agentServer.close());
    agents[domain] = {
      received,
      stopAcceptingSamples() { acceptingSamples = false; },
      node,
    };

    const agent = new AgentBridge(`http://127.0.0.1:${agentServer.address().port}`, node);
    const service = createDistributedService({
      domain,
      node,
      pod: `${domain}-pod`,
      agent,
      clock: dashboard.clock,
      scenarioURL: `${dashboard.base}/api/domain-scenario`,
    });
    service.server.listen(0, '127.0.0.1');
    await once(service.server, 'listening');
    t.after(() => service.server.close());
    services[domain] = service;
    distributedURLs[domain] = `http://127.0.0.1:${service.server.address().port}`;
  }

  const collectAll = async () => {
    for (const domain of domains) await services[domain].collect();
  };
  const getObservations = async () => {
    const response = await fetch(`${dashboard.base}/api/distributed-domains`);
    assert.equal(response.status, 200);
    return response.json();
  };
  const scrape = async (domain) => {
    const response = await fetch(`${distributedURLs[domain]}/metrics`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/plain/);
    return response.text();
  };
  const metricValue = (text, name, labels) => {
    const line = text.split('\n').find((candidate) =>
      candidate.startsWith(`${name}{`) && labels.every((label) => candidate.includes(label)));
    assert.ok(line, `missing ${name} with labels ${labels.join(', ')}`);
    return Number(line.slice(line.lastIndexOf('}') + 1).trim());
  };

  await collectAll();
  let state = await dashboard.getState();
  let observations = await getObservations();
  for (const domain of domains) {
    assert.equal(observations[domain].ok, true);
    assert.equal(observations[domain].data.status.state, 'connected');
    assert.equal(observations[domain].data.current.node, agents[domain].node);
    assert.equal(observations[domain].data.current.pod, `${domain}-pod`);
    assert.equal(observations[domain].data.current.provenance, 'synthetic');
    assert.equal(observations[domain].data.current.scenario.revision, state.revision);
    assert.ok(agents[domain].received.length > 0);

    const text = await scrape(domain);
    const [metricName, metricKey] = primaryMetric[domain];
    const labels = [
      `domain="${domain}"`,
      `node="${agents[domain].node}"`,
      `pod="${domain}-pod"`,
      'provenance="synthetic"',
    ];
    assert.equal(metricValue(text, metricName, labels), observations[domain].data.current.metrics[metricKey]);
    assert.equal(metricValue(text, 'transport_observation_fresh', labels), 1);
    assert.equal(metricValue(text, 'transport_agent_publish_success', labels), 1);

    for (const linkId of domainLinks[domain]) {
      const sample = agents[domain].received.find((item) =>
        item.subject === `link:${linkId}` && item.metric_type === 'link_available');
      assert.ok(sample, `${domain} agent did not receive ${linkId} availability`);
      assert.equal(sample.node_id, agents[domain].node);
      assert.equal(sample.unit, 'boolean');
      assert.ok(sample.event_id);

      const site = linkId.startsWith('site-2-') ? 'site-2' : 'site-1';
      assert.equal(metricValue(text, 'transport_link_available', [
        ...labels,
        `site="${site}"`,
        `link="${linkId}"`,
      ]), observations[domain].data.current.links[linkId].available);
    }
  }

  const insightsResponse = await fetch(`${dashboard.base}/api/distributed-insights`);
  assert.equal(insightsResponse.status, 200);
  const insights = await insightsResponse.json();
  for (const domain of domains) {
    assert.equal(insights[domain].ok, true);
    assert.equal(insights[domain].data.node, agents[domain].node);
  }

  await dashboard.post('/api/link-condition', { id: 'optical-fronthaul', condition: 'degraded' });
  dashboard.nextSample();
  state = await dashboard.getState();
  await collectAll();
  observations = await getObservations();
  const opticalText = await scrape('optical');
  assert.equal(observations.optical.data.current.scenario.revision, state.revision);
  assert.ok(observations.optical.data.current.metrics.received_power_dbm < -22);
  assert.equal(metricValue(opticalText, 'transport_link_received_power_dbm', [
    'domain="optical"',
    `node="${agents.optical.node}"`,
    'link="optical-fronthaul"',
  ]), state.domainSample.links['optical-fronthaul'].received_power_dbm);
  assert.ok(agents.optical.received.some((sample) =>
    sample.subject === 'link:optical-fronthaul' &&
    sample.metric_type === 'link_received_power_dbm' &&
    sample.value === state.domainSample.links['optical-fronthaul'].received_power_dbm));

  agents.ip.stopAcceptingSamples();
  dashboard.nextSample();
  await collectAll();
  observations = await getObservations();
  assert.equal(observations.optical.data.status.state, 'connected');
  assert.equal(observations.microwave.data.status.state, 'connected');
  assert.equal(observations.ip.data.status.state, 'error');
  const failedIpText = await scrape('ip');
  const ipLabels = [
    'domain="ip"',
    `node="${agents.ip.node}"`,
    'pod="ip-pod"',
    'provenance="synthetic"',
  ];
  assert.equal(metricValue(failedIpText, 'transport_observation_fresh', ipLabels), 1);
  assert.equal(metricValue(failedIpText, 'transport_agent_publish_success', ipLabels), 0);
});
