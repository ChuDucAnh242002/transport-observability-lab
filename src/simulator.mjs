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
    this.route = 'A';
    this.tickNumber = 0;
    this.measurements = null;
    this.paused = false;
    this.trial = null;
    this.events = [];
    this.tick();
  }

  record(message, extra = {}) {
    this.events.unshift({ at: this.clock(), message, ...extra });
    this.events.length = Math.min(this.events.length, 50);
  }

  setScenario(name) {
    if (!['normal', 'degraded', 'backup-unavailable', 'rollback'].includes(name)) {
      throw new Error('Unknown scenario');
    }
    if (this.trial) throw new Error('Finish the active trial before changing scenario');
    this.scenario = name;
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
    this.paused = false;
    this.tickNumber = 0;
    this.events = [];
    this.tick();
    this.record('Simulation reset');
  }

  tick() {
    const now = this.clock();
    if (!this.paused) {
      this.tickNumber++;
      const load = (Math.sin(this.tickNumber * 1.7) + 1) / 2;
      const fault = this.scenario !== 'normal';
      const afterSwitchFault = this.scenario === 'rollback' && this.route === 'B';
      this.measurements = {
        A: {
          at: now, available: true,
          utilization: rounded(0.35 + load * 0.35),
          loss: rounded(fault ? 0.025 + load * 0.025 : 0.001 + load * 0.002),
          delayMs: rounded(fault ? 65 + load * 25 : 16 + load * 4),
        },
        B: {
          at: now, available: this.scenario !== 'backup-unavailable',
          utilization: rounded(0.2 + load * 0.15),
          loss: rounded(afterSwitchFault ? 0.12 + load * 0.02 : 0.002 + load * 0.001),
          delayMs: rounded(afterSwitchFault ? 110 + load * 10 : 20 + load * 3),
        },
      };
    }
    this.verify(now);
    return this.snapshot(now);
  }

  recommendation(now = this.clock()) {
    if (this.trial) return { eligible: false, reason: 'A route trial is being verified.' };
    if (this.route !== 'A') return { eligible: false, reason: 'Traffic is already on path B.' };
    if (this.paused) return { eligible: false, reason: 'Telemetry is paused.' };
    const a = this.measurements?.A;
    const b = this.measurements?.B;
    if (!fresh(a, now) || !fresh(b, now)) return { eligible: false, reason: 'Telemetry is stale or missing.' };
    if (!degraded(a)) return { eligible: false, reason: 'Path A is not degraded.' };
    if (degraded(b)) return { eligible: false, reason: 'Path B is unavailable or degraded.' };
    if (b.loss >= a.loss || b.delayMs >= a.delayMs) {
      return { eligible: false, reason: 'Path B does not improve both loss and delay.' };
    }
    return { eligible: true, reason: 'Path A is degraded; path B has lower simulated loss and delay.', from: 'A', to: 'B' };
  }

  apply() {
    const now = this.clock();
    const recommendation = this.recommendation(now);
    if (!recommendation.eligible) throw new Error(recommendation.reason);
    const baseline = { ...this.measurements.A };
    this.route = 'B';
    this.trial = { from: 'A', to: 'B', startedAt: now, baseline, samples: [] };
    this.record('Applied simulated route A → B; verifying', { baseline });
  }

  verify(now) {
    if (!this.trial) return;
    const trial = this.trial;
    const current = this.measurements?.B;
    if (now - trial.startedAt >= VERIFY_TIMEOUT_MS || !fresh(current, now) || !current.available) {
      this.route = trial.from;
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
    if (!kept) this.route = trial.from;
    this.trial = null;
    this.record(kept ? 'Kept simulated route B: loss and delay improved' : 'Rolled back: loss or delay did not improve', {
      baseline: trial.baseline, observed, samples: trial.samples.length,
    });
  }

  snapshot(now = this.clock()) {
    return {
      scenario: this.scenario, route: this.route, paused: this.paused,
      measurements: this.measurements, fresh: !!(fresh(this.measurements?.A, now) && fresh(this.measurements?.B, now)),
      recommendation: this.recommendation(now), trial: this.trial, events: this.events,
    };
  }
}
