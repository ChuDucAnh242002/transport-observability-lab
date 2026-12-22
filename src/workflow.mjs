const REQUIRED_SAMPLES = 3;
const MAX_GAP_MS = 6000;

export class RouteWorkflow {
  constructor(clock, isFresh, isDegraded, siteId = 'site-1') {
    this.clock = clock;
    this.isFresh = isFresh;
    this.isDegraded = isDegraded;
    this.siteId = siteId;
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
    const site = lab.site(this.siteId);
    if (this.status === 'verifying') {
      if (!site.trial) {
        this.status = site.route === this.proposal.to ? 'completed' : 'rolled-back';
        this.revision = site.siteRevision;
        this.reason = site.lastOutcome ?? 'Trial finished.';
        this.record(this.reason);
      }
      return;
    }

    if (this.revision !== site.siteRevision) {
      this.reset();
      this.revision = site.siteRevision;
    }
    if (this.status === 'completed') {
      if (!newSample || !this.isFresh(site.measurements?.[site.route], now) || !this.isDegraded(site.measurements[site.route])) return;
      this.reset();
      this.revision = site.siteRevision;
    } else if (this.status === 'rolled-back') {
      if (!newSample || !this.isFresh(site.measurements?.[site.route], now) || this.isDegraded(site.measurements[site.route])) return;
      this.reset();
      this.revision = site.siteRevision;
    }
    if (site.trial) {
      this.status = 'monitoring';
      this.count = 0;
      this.proposal = null;
      return;
    }
    if (lab.paused || !this.isFresh(site.measurements?.A, now) || !this.isFresh(site.measurements?.B, now)) {
      if (this.count) { this.reset(); this.revision = site.siteRevision; }
      this.status = 'blocked';
      this.reason = lab.paused ? 'Telemetry is paused.' : 'Telemetry is stale or missing.';
      return;
    }
    if (!this.isDegraded(site.measurements[site.route])) {
      if (this.count) { this.reset(); this.revision = site.siteRevision; }
      this.status = 'monitoring';
      this.reason = `Path ${site.route} is healthy; monitoring.`;
      return;
    }
    const at = site.measurements[site.route].at;
    if (newSample && this.lastSample !== null && at < this.lastSample) {
      this.reset();
      this.revision = site.siteRevision;
    }
    if (newSample && (this.lastSample === null || at > this.lastSample)) {
      if (this.lastSample !== null && at - this.lastSample > MAX_GAP_MS) {
        this.reset();
        this.revision = site.siteRevision;
      }
      this.count = Math.min(this.count + 1, REQUIRED_SAMPLES);
      this.lastSample = at;
      if (this.count === 1) this.record(`Detected degraded active path ${site.route}; collecting fresh samples.`);
    }
    if (this.count < REQUIRED_SAMPLES) {
      this.status = 'collecting';
      this.reason = 'Waiting for consecutive fresh degraded active-path samples.';
      return;
    }
    const recommendation = lab.recommendation(now, this.siteId);
    const oldStatus = this.status;
    this.status = recommendation.eligible ? 'ready' : 'blocked';
    this.reason = recommendation.reason;
    this.proposal = recommendation.eligible ? { from: recommendation.from, to: recommendation.to, revision: site.siteRevision } : null;
    if (!this.evidence || oldStatus !== this.status) {
      const links = lab.domainSample.links;
      const opticalId = this.siteId === 'site-1' ? 'optical-fronthaul' : 'site-2-optical-fronthaul';
      const microwaveId = this.siteId === 'site-1' ? 'microwave-backhaul' : 'site-2-microwave-backhaul';
      this.evidence = {
        at: lab.domainSample.at, pathA: { ...site.measurements.A }, pathB: { ...site.measurements.B },
        opticalPowerDbm: links[opticalId].received_power_dbm,
        microwaveCapacityMbps: links[microwaveId].capacity_mbps,
        ipLoss: site.measurements[site.route].loss,
      };
    }
    if (oldStatus !== this.status) {
      this.record(`Inspected simulated backhauls: ${this.reason}`);
    }
    if (newSample && recommendation.eligible) {
      lab.apply(this.siteId);
      this.status = 'verifying';
      this.record(`Automatically applied simulated path ${this.proposal.from} → ${this.proposal.to}; verifying.`);
    }
  }

  snapshot(lab, now) {
    this.observe(lab, now);
    return {
      id: this.id, site: this.siteId, status: this.status, reason: this.reason, samples: Math.min(this.count, REQUIRED_SAMPLES),
      requiredSamples: REQUIRED_SAMPLES, proposal: this.proposal, discovery: this.discovery,
      evidence: this.evidence,
      timeline: this.timeline,
    };
  }
}
