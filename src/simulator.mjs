import { degradedPath as degraded, linkObservations, observation, SCENARIOS, topology } from './distributed.mjs';
import { RouteWorkflow } from './workflow.mjs';
import { serviceAssessments } from './services.mjs';
import { SynchronizationAssurance } from './synchronization.mjs';
import { IncidentMonitor } from './incidents.mjs';

const FRESH_MS = 6000;
const VERIFY_SAMPLES = 3;
const VERIFY_TIMEOUT_MS = 10000;

const rounded = (n) => Math.round(n * 10000) / 10000;
const fresh = (measurement, now) => measurement && now >= measurement.at && now - measurement.at <= FRESH_MS;
export class TransportLab {
  constructor(clock = Date.now) {
    this.clock = clock;
    this.scenario = 'normal';
    this.faults = {};
    this.revision = 0;
    this.route = 'A';
    this.tickNumber = 0;
    this.measurements = null;
    this.domainSample = null;
    this.paused = false;
    this.trial = null;
    this.events = [];
    this.workflow = new RouteWorkflow(clock, fresh, degraded);
    this.synchronization = new SynchronizationAssurance();
    this.incidentMonitor = new IncidentMonitor();
    this.siteRevision = 0;
    this.lastOutcome = null;
    this.site2 = { route: 'A', measurements: null, trial: null, siteRevision: 0, lastOutcome: null,
      workflow: new RouteWorkflow(clock, fresh, degraded, 'site-2') };
    this.tick();
  }

  site(id) {
    if (id === 'site-1') return this;
    if (id === 'site-2') return this.site2;
    throw new Error('Unknown site');
  }

  hasTrial() {
    return !!(this.trial || this.site2.trial);
  }

  record(message, extra = {}) {
    this.events.unshift({ at: this.clock(), message, ...extra });
    this.events.length = Math.min(this.events.length, 50);
  }

  setScenario(name) {
    if (!SCENARIOS.includes(name)) {
      throw new Error('Unknown scenario');
    }
    if (this.hasTrial()) throw new Error('Finish the active trial before changing scenario');
    if (this.paused) throw new Error('Resume telemetry before changing scenario');
    this.scenario = name;
    this.faults = {};
    this.revision++;
    this.siteRevision++;
    this.site2.siteRevision++;
    this.record(`Scenario changed to ${name}`);
    this.tick();
  }

  setLinkCondition(id, condition) {
    if (!topology.links.some((link) => link.id === id && link.domain)) throw new Error('Unknown or unmeasured link');
    if (!['healthy', 'degraded', 'unavailable'].includes(condition)) throw new Error('Invalid link condition');
    if (this.hasTrial()) throw new Error('Finish the active trial before changing a link');
    if (this.paused) throw new Error('Resume telemetry before changing a link');
    if (this.scenario !== 'normal') throw new Error('Reset the advanced scenario before changing links');
    if (condition === 'healthy') delete this.faults[id];
    else this.faults[id] = condition;
    this.revision++;
    const link = topology.links.find((item) => item.id === id);
    if (link.medium) this.site(link.site).siteRevision++;
    this.record(`Simulated ${id} set to ${condition}`);
    this.tick();
  }

  setTimingCondition(siteId, source, condition) {
    const site = this.site(siteId);
    if (site.trial) throw new Error('Finish the active route trial before changing a timing condition');
    if (this.paused) throw new Error('Resume telemetry before changing a timing condition');
    this.synchronization.setCondition(siteId, source, condition);
    this.revision++;
    this.record(`Simulated ${source} timing condition at ${siteId} set to ${condition}`, { site: siteId });
    this.tick();
  }

  setPaused(paused) {
    if (typeof paused !== 'boolean') throw new Error('paused must be a boolean');
    this.paused = paused;
    this.record(paused ? 'Telemetry paused' : 'Telemetry resumed');
    if (paused) this.incidentMonitor.observe(this.domainSample, true, this.clock());
    else this.tick();
  }

  reset() {
    if (this.hasTrial()) throw new Error('Finish the active trial before resetting');
    this.route = 'A';
    this.site2.route = 'A';
    this.scenario = 'normal';
    this.faults = {};
    this.revision++;
    this.paused = false;
    this.tickNumber = 0;
    this.events = [];
    this.workflow.reset();
    this.site2.workflow.reset();
    this.synchronization.reset();
    this.incidentMonitor.reset();
    this.siteRevision++;
    this.site2.siteRevision++;
    this.tick();
    this.record('Simulation reset');
  }

  tick() {
    const now = this.clock();
    if (!this.paused) {
      this.tickNumber++;
      this.sample(now);
    }
    const previousRoutes = [this.route, this.site2.route];
    this.verify(now, 'site-1');
    this.verify(now, 'site-2');
    if (!this.paused && (this.route !== previousRoutes[0] || this.site2.route !== previousRoutes[1])) this.sample(now);
    this.synchronization.observe(this, now, !this.paused);
    this.workflow.observe(this, now, !this.paused);
    this.site2.workflow.observe(this, now, !this.paused);
    this.incidentMonitor.observe(this.domainSample, this.paused, now);
    return this.snapshot(now);
  }

  sample(now) {
    const load = (Math.sin(this.tickNumber * 1.7) + 1) / 2;
    const fiberCondition = this.faults['fiber-backhaul'];
    const microwaveCondition = this.faults['microwave-backhaul'];
    const aFault = !!fiberCondition || ['degraded', 'backup-unavailable', 'rollback'].includes(this.scenario) ||
      (this.scenario === 'ip-fault' && this.route === 'A');
    const microwave = observation('microwave', microwaveCondition === 'unavailable' ? 'backup-unavailable'
      : microwaveCondition === 'degraded' ? 'microwave-fault' : this.scenario, now, this.route);
    const microwaveFault = microwave.capacity_mbps < 100;
    const ipFaultOnB = this.scenario === 'ip-fault' && this.route === 'B';
    this.measurements = {
      A: {
        at: now, available: fiberCondition !== 'unavailable', utilization: rounded(0.35 + load * 0.35),
        loss: fiberCondition === 'unavailable' ? 1 : rounded(aFault ? 0.025 + load * 0.025 : 0.001 + load * 0.002),
        delayMs: fiberCondition === 'unavailable' ? 200 : rounded(aFault ? 65 + load * 25 : 16 + load * 4),
      },
      B: {
        at: now, available: this.scenario !== 'backup-unavailable' && microwaveCondition !== 'unavailable', utilization: rounded(0.2 + load * 0.15),
        loss: microwaveCondition === 'unavailable' ? 1 : rounded(ipFaultOnB ? 0.12 + load * 0.02 : microwaveFault ? 0.02 + (130 - microwave.capacity_mbps) * 0.001 + load * 0.01 : 0.002 + load * 0.001),
        delayMs: microwaveCondition === 'unavailable' ? 200 : rounded(ipFaultOnB ? 110 + load * 10 : microwaveFault ? 55 + (130 - microwave.capacity_mbps) * 0.8 + load * 10 : 20 + load * 3),
      },
    };
    const ip = observation('ip', this.scenario, now, this.route, this.measurements);
    const optical = observation('optical', this.faults['optical-fronthaul'] === 'degraded' ? 'optical-fault' : this.scenario, now, this.route);
    if (this.faults['optical-fronthaul'] === 'unavailable') optical.received_power_dbm = -40;
    const links = linkObservations(now, optical, microwave, this.measurements, this.faults);
    const measurement = (values) => ({
      at: now, available: values.available === 1,
      utilization: values.utilization ?? 0, loss: values.loss_ratio ?? 1, delayMs: values.delay_ms ?? 200,
    });
    this.site2.measurements = { A: measurement(links['site-2-fiber-backhaul']), B: measurement(links['site-2-microwave-backhaul']) };
    this.domainSample = {
      at: now, scenario: { name: this.scenario, revision: this.revision }, route: this.route,
      metrics: {
        optical,
        microwave: {
          ...microwave,
          ...(this.measurements.B.available ? {
            ip_loss_ratio: this.measurements.B.loss,
            control_wave: ip.control_wave,
          } : {}),
        },
        ip,
      },
      links,
    };
  }

  recommendation(now = this.clock(), siteId = 'site-1') {
    const site = this.site(siteId);
    if (site.trial) return { eligible: false, reason: 'A route trial is being verified.' };
    if (this.paused) return { eligible: false, reason: 'Telemetry is paused.' };
    const from = site.route;
    const to = from === 'A' ? 'B' : 'A';
    const active = site.measurements?.[from];
    const alternative = site.measurements?.[to];
    if (!fresh(active, now) || !fresh(alternative, now)) return { eligible: false, reason: 'Telemetry is stale or missing.' };
    if (!degraded(active)) return { eligible: false, reason: `Path ${from} is not degraded.` };
    if (degraded(alternative)) return { eligible: false, reason: `Path ${to} is unavailable or degraded.` };
    if (alternative.loss >= active.loss || alternative.delayMs >= active.delayMs) {
      return { eligible: false, reason: `Path ${to} does not improve both loss and delay.` };
    }
    const unsuitable = serviceAssessments(this, now, fresh, siteId, to).find((service) => service.status !== 'meets-checks');
    if (unsuitable) return { eligible: false, reason: `Path ${to} does not meet modeled checks for ${unsuitable.name}: ${unsuitable.reasons.join(' ')}` };
    return { eligible: true, reason: `Path ${from} is degraded; path ${to} has lower simulated loss and delay.`, from, to };
  }

  apply(siteId = 'site-1') {
    const now = this.clock();
    const site = this.site(siteId);
    const recommendation = this.recommendation(now, siteId);
    if (!recommendation.eligible) throw new Error(recommendation.reason);
    const { from, to } = recommendation;
    const baseline = { ...site.measurements[from] };
    site.route = to;
    this.revision++;
    site.trial = { from, to, startedAt: now, baseline, samples: [] };
    this.sample(now);
    this.record(`Applied simulated route ${from} → ${to}; verifying`, { site: siteId, baseline });
  }

  verify(now, siteId = 'site-1') {
    const site = this.site(siteId);
    if (!site.trial) return;
    const trial = site.trial;
    const current = site.measurements?.[trial.to];
    if (now - trial.startedAt >= VERIFY_TIMEOUT_MS || !fresh(current, now) || !current.available) {
      site.route = trial.from;
      this.revision++;
      site.trial = null;
      site.lastOutcome = 'Rolled back: verification timed out or telemetry became stale or unavailable';
      this.record(site.lastOutcome, { site: siteId });
      return;
    }
    if (current.at <= trial.startedAt || trial.samples.some((s) => s.at === current.at)) return;
    const serviceChecks = serviceAssessments(this, now, fresh, siteId, trial.to);
    trial.samples.push({ at: current.at, loss: current.loss, delayMs: current.delayMs, degraded: degraded(current),
      servicesMeetChecks: serviceChecks.every((service) => service.status === 'meets-checks') });
    if (trial.samples.length < VERIFY_SAMPLES) return;
    const mean = (key) => trial.samples.reduce((sum, s) => sum + s[key], 0) / trial.samples.length;
    const observed = { loss: rounded(mean('loss')), delayMs: rounded(mean('delayMs')) };
    const kept = trial.samples.every((sample) => !sample.degraded && sample.servicesMeetChecks) &&
      observed.loss < trial.baseline.loss && observed.delayMs < trial.baseline.delayMs;
    if (!kept) {
      site.route = trial.from;
      this.revision++;
    }
    site.trial = null;
    site.lastOutcome = kept ? `Kept simulated route ${trial.to}: loss and delay improved and modeled service checks passed` : 'Rolled back: path or modeled service checks failed, or loss or delay did not improve';
    this.record(site.lastOutcome, {
      site: siteId, baseline: trial.baseline, observed, samples: trial.samples.length,
    });
  }

  snapshot(now = this.clock()) {
    const synchronization = this.synchronization.snapshot(this, now);
    const siteSnapshot = (id) => {
      const site = this.site(id);
      return { route: site.route, measurements: site.measurements, trial: site.trial,
        fresh: !!(fresh(site.measurements?.A, now) && fresh(site.measurements?.B, now)),
        recommendation: this.recommendation(now, id), workflow: site.workflow.snapshot(this, now) };
    };
    const sites = { 'site-1': siteSnapshot('site-1'), 'site-2': siteSnapshot('site-2') };
    return {
      scenario: this.scenario, faults: { ...this.faults }, revision: this.revision, route: this.route, paused: this.paused,
      measurements: this.measurements, fresh: !!(fresh(this.measurements?.A, now) && fresh(this.measurements?.B, now)),
      recommendation: this.recommendation(now), trial: this.trial, events: this.events, domainSample: this.domainSample,
      workflow: sites['site-1'].workflow, sites, synchronization,
      degradation: this.incidentMonitor.snapshot(this.domainSample, this.paused, now),
      services: serviceAssessments(this, now, fresh, null, null, synchronization),
    };
  }
}
