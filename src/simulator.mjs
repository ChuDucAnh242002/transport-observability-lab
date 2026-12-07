import { observation, SCENARIOS } from './distributed.mjs';
import { RouteWorkflow } from './workflow.mjs';

const FRESH_MS = 6000;
const VERIFY_SAMPLES = 3;
const VERIFY_TIMEOUT_MS = 10000;

const rounded = (n) => Math.round(n * 10000) / 10000;
const fresh = (measurement, now) => measurement && now >= measurement.at && now - measurement.at <= FRESH_MS;
const degraded = (m) => !m.available || m.loss >= 0.02 || m.delayMs >= 50 || m.utilization >= 0.85;

export class TransportLab {
  constructor(clock = Date.now) {
    this.clock = clock;
    this.scenario = 'normal';
    this.revision = 0;
    this.route = 'A';
    this.tickNumber = 0;
    this.measurements = null;
    this.domainSample = null;
    this.paused = false;
    this.trial = null;
    this.events = [];
    this.workflow = new RouteWorkflow(clock, fresh, degraded);
    this.tick();
  }

  record(message, extra = {}) {
    this.events.unshift({ at: this.clock(), message, ...extra });
    this.events.length = Math.min(this.events.length, 50);
  }

  setScenario(name) {
    if (!SCENARIOS.includes(name)) {
      throw new Error('Unknown scenario');
    }
    if (this.trial) throw new Error('Finish the active trial before changing scenario');
    if (this.paused) throw new Error('Resume telemetry before changing scenario');
    this.scenario = name;
    this.revision++;
    this.record(`Scenario changed to ${name}`);
    this.tick();
  }

  setPaused(paused) {
    if (typeof paused !== 'boolean') throw new Error('paused must be a boolean');
    this.paused = paused;
    this.record(paused ? 'Telemetry paused' : 'Telemetry resumed');
    if (!paused) this.tick();
  }

  reset() {
    if (this.trial) throw new Error('Finish the active trial before resetting');
    this.route = 'A';
    this.scenario = 'normal';
    this.revision++;
    this.paused = false;
    this.tickNumber = 0;
    this.events = [];
    this.workflow.reset();
    this.tick();
    this.record('Simulation reset');
  }

  tick() {
    const now = this.clock();
    if (!this.paused) {
      this.tickNumber++;
      this.sample(now);
    }
    const previousRoute = this.route;
    this.verify(now);
    if (!this.paused && this.route !== previousRoute) this.sample(now);
    this.workflow.observe(this, now, !this.paused);
    return this.snapshot(now);
  }

  sample(now) {
    const load = (Math.sin(this.tickNumber * 1.7) + 1) / 2;
    const aFault = ['degraded', 'backup-unavailable', 'rollback'].includes(this.scenario) ||
      (this.scenario === 'ip-fault' && this.route === 'A');
    const microwave = observation('microwave', this.scenario, now, this.route);
    const microwaveFault = microwave.capacity_mbps < 100;
    const ipFaultOnB = this.scenario === 'ip-fault' && this.route === 'B';
    this.measurements = {
      A: {
        at: now, available: true, utilization: rounded(0.35 + load * 0.35),
        loss: rounded(aFault ? 0.025 + load * 0.025 : 0.001 + load * 0.002),
        delayMs: rounded(aFault ? 65 + load * 25 : 16 + load * 4),
      },
      B: {
        at: now, available: this.scenario !== 'backup-unavailable', utilization: rounded(0.2 + load * 0.15),
        loss: rounded(ipFaultOnB ? 0.12 + load * 0.02 : microwaveFault ? 0.02 + (130 - microwave.capacity_mbps) * 0.001 + load * 0.01 : 0.002 + load * 0.001),
        delayMs: rounded(ipFaultOnB ? 110 + load * 10 : microwaveFault ? 55 + (130 - microwave.capacity_mbps) * 0.8 + load * 10 : 20 + load * 3),
      },
    };
    const ip = observation('ip', this.scenario, now, this.route, this.measurements);
    this.domainSample = {
      at: now, scenario: { name: this.scenario, revision: this.revision }, route: this.route,
      metrics: {
        optical: observation('optical', this.scenario, now, this.route),
        microwave: {
          ...microwave,
          ...(this.measurements.B.available ? {
            ip_loss_ratio: this.measurements.B.loss,
            control_wave: ip.control_wave,
          } : {}),
        },
        ip,
      },
    };
  }

  recommendation(now = this.clock()) {
    if (this.trial) return { eligible: false, reason: 'A route trial is being verified.' };
    if (this.paused) return { eligible: false, reason: 'Telemetry is paused.' };
    const from = this.route;
    const to = from === 'A' ? 'B' : 'A';
    const active = this.measurements?.[from];
    const alternative = this.measurements?.[to];
    if (!fresh(active, now) || !fresh(alternative, now)) return { eligible: false, reason: 'Telemetry is stale or missing.' };
    if (!degraded(active)) return { eligible: false, reason: `Path ${from} is not degraded.` };
    if (degraded(alternative)) return { eligible: false, reason: `Path ${to} is unavailable or degraded.` };
    if (alternative.loss >= active.loss || alternative.delayMs >= active.delayMs) {
      return { eligible: false, reason: `Path ${to} does not improve both loss and delay.` };
    }
    return { eligible: true, reason: `Path ${from} is degraded; path ${to} has lower simulated loss and delay.`, from, to };
  }

  apply() {
    const now = this.clock();
    const recommendation = this.recommendation(now);
    if (!recommendation.eligible) throw new Error(recommendation.reason);
    const { from, to } = recommendation;
    const baseline = { ...this.measurements[from] };
    this.route = to;
    this.revision++;
    this.trial = { from, to, startedAt: now, baseline, samples: [] };
    this.sample(now);
    this.record(`Applied simulated route ${from} → ${to}; verifying`, { baseline });
  }

  verify(now) {
    if (!this.trial) return;
    const trial = this.trial;
    const current = this.measurements?.[trial.to];
    if (now - trial.startedAt >= VERIFY_TIMEOUT_MS || !fresh(current, now) || !current.available) {
      this.route = trial.from;
      this.revision++;
      this.trial = null;
      this.record('Rolled back: verification timed out or telemetry became stale or unavailable');
      return;
    }
    if (current.at <= trial.startedAt || trial.samples.some((s) => s.at === current.at)) return;
    trial.samples.push({ at: current.at, loss: current.loss, delayMs: current.delayMs });
    if (trial.samples.length < VERIFY_SAMPLES) return;
    const mean = (key) => trial.samples.reduce((sum, s) => sum + s[key], 0) / trial.samples.length;
    const observed = { loss: rounded(mean('loss')), delayMs: rounded(mean('delayMs')) };
    const kept = observed.loss < trial.baseline.loss && observed.delayMs < trial.baseline.delayMs;
    if (!kept) {
      this.route = trial.from;
      this.revision++;
    }
    this.trial = null;
    this.record(kept ? `Kept simulated route ${trial.to}: loss and delay improved` : 'Rolled back: loss or delay did not improve', {
      baseline: trial.baseline, observed, samples: trial.samples.length,
    });
  }

  snapshot(now = this.clock()) {
    return {
      scenario: this.scenario, revision: this.revision, route: this.route, paused: this.paused,
      measurements: this.measurements, fresh: !!(fresh(this.measurements?.A, now) && fresh(this.measurements?.B, now)),
      recommendation: this.recommendation(now), trial: this.trial, events: this.events, domainSample: this.domainSample,
      workflow: this.workflow.snapshot(this, now),
    };
  }
}
