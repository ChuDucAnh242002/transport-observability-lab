import { topology } from './distributed.mjs';

const REQUIRED_SAMPLES = 3;
const MAX_GAP_MS = 6000;

export class RouteWorkflow {
  constructor(clock, isFresh, isDegraded) {
    this.clock = clock;
    this.isFresh = isFresh;
    this.isDegraded = isDegraded;
    this.nextId = 0;
    this.reset();
  }

  reset() {
    this.id = ++this.nextId;
    this.revision = null;
    this.status = 'monitoring';
    this.count = 0;
    this.lastSample = null;
    this.proposal = null;
    this.evidence = null;
    this.reason = 'Waiting for telemetry.';
    this.discovery = { state: 'not-requested' };
    this.timeline = [];
  }

  record(message) {
    this.timeline.unshift({ at: this.clock(), message });
    this.timeline.length = Math.min(this.timeline.length, 20);
  }

  observe(lab, now, newSample = false) {
    if (this.status === 'verifying') {
      if (!lab.trial) {
        this.status = lab.route === this.proposal.to ? 'completed' : 'rolled-back';
        this.revision = lab.revision;
        this.reason = lab.events[0]?.message ?? 'Trial finished.';
        this.record(this.reason);
      }
      return;
    }

    if (this.revision !== lab.revision) {
      this.reset();
      this.revision = lab.revision;
    }
    if (['completed', 'rolled-back', 'dismissed'].includes(this.status)) return;
    if (lab.trial) {
      this.status = 'monitoring';
      this.count = 0;
      this.proposal = null;
      return;
    }
    if (lab.paused || !this.isFresh(lab.measurements?.A, now) || !this.isFresh(lab.measurements?.B, now)) {
      if (this.count) { this.reset(); this.revision = lab.revision; }
      this.status = 'blocked';
      this.reason = lab.paused ? 'Telemetry is paused.' : 'Telemetry is stale or missing.';
      return;
    }
    if (lab.route !== 'A' || !this.isDegraded(lab.measurements.A)) {
      if (this.count) { this.reset(); this.revision = lab.revision; }
      this.status = 'monitoring';
      this.reason = lab.route !== 'A' ? 'This workflow monitors active path A only.' : 'Path A is healthy; monitoring.';
      return;
    }
    const at = lab.measurements.A.at;
    if (newSample && this.lastSample !== null && at < this.lastSample) {
      this.reset();
      this.revision = lab.revision;
    }
    if (newSample && (this.lastSample === null || at > this.lastSample)) {
      if (this.lastSample !== null && at - this.lastSample > MAX_GAP_MS) {
        this.reset();
        this.revision = lab.revision;
      }
      this.count = Math.min(this.count + 1, REQUIRED_SAMPLES);
      this.lastSample = at;
      if (this.count === 1) this.record('Detected degraded active path A; collecting fresh samples.');
    }
    if (this.count < REQUIRED_SAMPLES) {
      this.status = 'collecting';
      this.reason = 'Waiting for consecutive fresh degraded path A samples.';
      return;
    }
    const recommendation = lab.recommendation(now);
    if (!recommendation.eligible && this.status === 'awaiting-approval') {
      this.reset();
      this.revision = lab.revision;
      this.status = 'blocked';
      this.reason = recommendation.reason;
      this.record(`Proposal withdrawn: ${this.reason}`);
      return;
    }
    const oldStatus = this.status;
    this.status = recommendation.eligible ? 'awaiting-approval' : 'blocked';
    this.reason = recommendation.reason;
    this.proposal = recommendation.eligible ? { from: recommendation.from, to: recommendation.to, revision: lab.revision } : null;
    if (!this.evidence || oldStatus !== this.status) {
      this.evidence = {
        at: lab.domainSample.at, pathA: { ...lab.measurements.A }, pathB: { ...lab.measurements.B },
        opticalPowerDbm: lab.domainSample.metrics.optical.received_power_dbm,
        microwaveCapacityMbps: lab.domainSample.metrics.microwave.capacity_mbps,
        ipLoss: lab.domainSample.metrics.ip.loss_ratio,
      };
    }
    if (oldStatus !== this.status) {
      const fiber = topology.links.find((link) => link.id === 'fiber-backhaul');
      const microwave = topology.links.find((link) => link.id === 'microwave-backhaul');
      this.record(`Inspected simulated ${fiber.id} and ${microwave.id}: ${this.reason}`);
    }
  }

  approve(lab, id) {
    const now = this.clock();
    this.observe(lab, now);
    if (id !== this.id || this.status !== 'awaiting-approval' || !this.proposal) {
      throw new Error('Workflow proposal is no longer available; refresh and review it again.');
    }
    const recommendation = lab.recommendation(now);
    if (!recommendation.eligible || recommendation.from !== this.proposal.from || recommendation.to !== this.proposal.to || lab.revision !== this.proposal.revision) {
      throw new Error('Workflow proposal changed; refresh and review it again.');
    }
    lab.apply();
    this.status = 'verifying';
    this.record(`Operator approved simulated path ${this.proposal.from} → ${this.proposal.to}; verifying.`);
  }

  dismiss(lab, id) {
    this.observe(lab, this.clock());
    if (id !== this.id || this.status !== 'awaiting-approval') throw new Error('Workflow proposal is no longer available.');
    this.status = 'dismissed';
    this.proposal = null;
    this.record('Operator dismissed the proposal; no route change was made.');
  }

  snapshot(lab, now) {
    this.observe(lab, now);
    return {
      id: this.id, status: this.status, reason: this.reason, samples: Math.min(this.count, REQUIRED_SAMPLES),
      requiredSamples: REQUIRED_SAMPLES, proposal: this.proposal, discovery: this.discovery,
      evidence: this.evidence,
      timeline: this.timeline,
    };
  }
}
