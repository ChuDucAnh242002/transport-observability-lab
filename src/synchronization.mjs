const SITE_IDS = ['site-1', 'site-2'];
const SOURCE_IDS = ['gnss', 'ptp'];
const SOURCE_CONDITIONS = ['healthy', 'degraded', 'unavailable'];
const COMPARISON_CONDITIONS = ['normal', 'disagreement'];
const FRESH_MS = 6000;
const MAX_GAP_MS = 6000;
const MAX_SWITCH_MS = 10000;
const REQUIRED_SAMPLES = 3;
export const TIMING_ERROR_BUDGET_NS = 1000;
const MAX_TIME_ERROR_NS = TIMING_ERROR_BUDGET_NS;
const MAX_DISAGREEMENT_NS = 1000;

const sourceState = (condition, dependency, offsetNs, uncertaintyNs, dependencyState) => {
  const available = condition !== 'unavailable';
  const error = available ? Math.abs(offsetNs) : null;
  const quality = !available ? 'unavailable'
    : dependencyState === 'degraded' || error + uncertaintyNs > MAX_TIME_ERROR_NS ? 'degraded' : 'healthy';
  return {
    available, quality, offsetNs: available ? offsetNs : null,
    uncertaintyNs: available ? uncertaintyNs : null, dependency, dependencyState,
  };
};

function createSiteState() {
  return {
    selectedSource: 'gnss',
    badSamples: 0,
    lastSampleAt: null,
    at: null,
    sources: null,
    disagreementNs: null,
    anomaly: null,
    switching: null,
    clockState: 'locked',
    estimatedErrorNs: 80,
    uncertaintyNs: 120,
    holdoverSince: null,
    holdoverBaseErrorNs: 80,
    holdoverBaseUncertaintyNs: 120,
    lastOutcome: null,
    timeline: [],
  };
}

export class SynchronizationAssurance {
  constructor() {
    this.reset();
  }

  reset() {
    this.conditions = Object.fromEntries(SITE_IDS.map((site) => [site, {
      gnss: 'healthy', ptp: 'healthy', comparison: 'normal',
    }]));
    this.sites = Object.fromEntries(SITE_IDS.map((site) => [site, createSiteState()]));
  }

  isSwitching(siteId) {
    return !!this.sites[siteId]?.switching;
  }

  setCondition(siteId, source, condition) {
    if (!SITE_IDS.includes(siteId)) throw new Error('Unknown site');
    if (this.isSwitching(siteId)) throw new Error('Finish timing-source verification before changing a timing condition');
    if (source === 'comparison') {
      if (!COMPARISON_CONDITIONS.includes(condition)) throw new Error('Invalid comparison condition');
    } else {
      if (!SOURCE_IDS.includes(source)) throw new Error('Unknown timing source');
      if (!SOURCE_CONDITIONS.includes(condition)) throw new Error('Invalid timing source condition');
    }
    this.conditions[siteId][source] = condition;
    this.sites[siteId].badSamples = 0;
  }

  observe(lab, now, newSample = true) {
    if (!newSample) return;
    for (const siteId of SITE_IDS) this.observeSite(lab, siteId, now);
  }

  observeSite(lab, siteId, now) {
    const state = this.sites[siteId];
    if (state.lastSampleAt !== null && now <= state.lastSampleAt) return;
    const sources = this.readSources(lab, siteId, now);
    const gnss = sources.gnss, ptp = sources.ptp;
    const disagreementNs = gnss.available && ptp.available
      ? Math.abs(gnss.offsetNs - ptp.offsetNs) : null;
    const anomaly = disagreementNs !== null && disagreementNs > MAX_DISAGREEMENT_NS
      ? {
        type: 'source-disagreement',
        status: 'uncertain',
        reason: `GNSS and PTP differ by ${Math.round(disagreementNs)} ns; the cause is undetermined.`,
      }
      : null;

    if (state.lastSampleAt !== null && now - state.lastSampleAt > MAX_GAP_MS) {
      state.badSamples = 0;
      if (state.switching) this.finishSwitch(state, now, false, 'Timing telemetry gap interrupted source verification.');
    }
    state.sources = sources;
    state.at = now;
    state.disagreementNs = disagreementNs;
    state.anomaly = anomaly;
    state.lastSampleAt = now;

    if (state.switching) {
      this.verifySwitch(state, sources, anomaly, now);
      return;
    }

    const active = sources[state.selectedSource];
    if (anomaly) {
      state.badSamples = 0;
      this.updateClock(state, active, now, disagreementNs);
      return;
    }

    if (active.quality === 'healthy') {
      state.badSamples = 0;
      if (state.holdoverSince !== null) this.record(state, now, `Clock recovered and locked to ${state.selectedSource.toUpperCase()}.`);
      this.updateClock(state, active, now);
      return;
    }

    state.badSamples = Math.min(state.badSamples + 1, REQUIRED_SAMPLES);
    this.updateClock(state, active, now);
    const alternativeId = state.selectedSource === 'gnss' ? 'ptp' : 'gnss';
    if (state.badSamples >= REQUIRED_SAMPLES && sources[alternativeId].quality === 'healthy') {
      state.switching = { from: state.selectedSource, to: alternativeId, startedAt: now, lastSampleAt: now, samples: 0 };
      this.record(state, now, `GNSS/PTP quality checks failed; switching to ${alternativeId.toUpperCase()} and verifying.`);
      this.updateClock(state, sources[alternativeId], now);
    }
  }

  readSources(lab, siteId, now) {
    const conditions = this.conditions[siteId];
    const gnssCondition = conditions.gnss;
    const disagreementOffset = conditions.comparison === 'disagreement' ? 5000 : 0;
    const gnss = sourceState(
      gnssCondition,
      'Local GNSS receiver',
      (gnssCondition === 'degraded' ? 650 : 80) + disagreementOffset,
      gnssCondition === 'degraded' ? 800 : 120,
      gnssCondition === 'degraded' ? 'degraded' : gnssCondition === 'unavailable' ? 'unavailable' : 'healthy',
    );

    const site = lab.site(siteId);
    const path = site.measurements?.[site.route];
    const pathFresh = path && now >= path.at && now - path.at <= FRESH_MS;
    const pathUnavailable = !pathFresh || !path.available;
    const pathDegraded = !pathUnavailable && (path.loss >= 0.02 || path.delayMs >= 50);
    const dependencyState = pathUnavailable ? 'unavailable'
      : conditions.ptp === 'unavailable' ? 'unavailable'
        : conditions.ptp === 'degraded' || pathDegraded ? 'degraded' : 'healthy';
    const ptpCondition = pathUnavailable || conditions.ptp === 'unavailable' ? 'unavailable'
      : conditions.ptp === 'degraded' || pathDegraded ? 'degraded' : 'healthy';
    const pathId = `${siteId === 'site-2' ? 'site-2-' : ''}${site.route === 'A' ? 'fiber' : 'microwave'}-backhaul`;
    const ptp = sourceState(
      ptpCondition,
      `Network PTP via active backhaul ${pathId}`,
      ptpCondition === 'degraded' ? 600 : 140,
      ptpCondition === 'degraded' ? 800 : 180,
      dependencyState,
    );
    return { gnss, ptp };
  }

  verifySwitch(state, sources, anomaly, now) {
    const trial = state.switching;
    const candidate = sources[trial.to];
    if (now - trial.startedAt >= MAX_SWITCH_MS) {
      this.finishSwitch(state, now, false, 'Timing-source verification timed out; reverted to the previous selection.');
      this.updateClock(state, sources[state.selectedSource], now);
      return;
    }
    if (anomaly || candidate.quality !== 'healthy') {
      this.finishSwitch(state, now, false, anomaly
        ? 'Timing-source verification failed because references disagree; source cause remains uncertain.'
        : `Timing-source verification failed; ${trial.to.toUpperCase()} did not meet quality checks.`);
      this.updateClock(state, sources[state.selectedSource], now, anomaly?.type === 'source-disagreement' ? state.disagreementNs : null);
      return;
    }
    if (now <= trial.lastSampleAt) return;
    trial.samples++;
    trial.lastSampleAt = now;
    if (trial.samples < REQUIRED_SAMPLES) return;
    state.selectedSource = trial.to;
    this.finishSwitch(state, now, true, `Verified and locked to ${trial.to.toUpperCase()} after ${trial.samples} fresh samples.`);
    this.updateClock(state, candidate, now);
  }

  finishSwitch(state, now, kept, message) {
    state.switching = null;
    state.badSamples = kept ? 0 : REQUIRED_SAMPLES;
    state.lastOutcome = message;
    this.record(state, now, message);
  }

  updateClock(state, source, now, disagreementNs = null) {
    if (state.switching) {
      state.clockState = 'switching';
      state.estimatedErrorNs = Math.abs(source.offsetNs);
      state.uncertaintyNs = source.uncertaintyNs;
      state.holdoverSince = null;
      return;
    }
    if (source.available) {
      state.clockState = 'locked';
      state.estimatedErrorNs = Math.abs(source.offsetNs);
      state.uncertaintyNs = Math.max(source.uncertaintyNs, disagreementNs === null ? 0 : disagreementNs / 2);
      state.holdoverSince = null;
      return;
    }
    if (state.holdoverSince === null) {
      state.holdoverSince = now;
      state.holdoverBaseErrorNs = state.estimatedErrorNs;
      state.holdoverBaseUncertaintyNs = state.uncertaintyNs;
    }
    const seconds = Math.max(0, now - state.holdoverSince) / 1000;
    state.clockState = 'holdover';
    state.estimatedErrorNs = state.holdoverBaseErrorNs + seconds * 50;
    state.uncertaintyNs = state.holdoverBaseUncertaintyNs + seconds * 25;
  }

  record(state, at, message) {
    state.timeline.unshift({ at, message });
    state.timeline.length = Math.min(state.timeline.length, 20);
  }

  snapshot(lab, now) {
    return Object.fromEntries(SITE_IDS.map((siteId) => {
      const state = this.sites[siteId];
      const fresh = !lab.paused && state.at !== null && now >= state.at && now - state.at <= FRESH_MS;
      const activeSource = state.switching?.to ?? state.selectedSource;
      const workflow = state.switching
        ? { status: 'verifying', reason: `Verifying ${state.switching.to.toUpperCase()} across fresh samples (${state.switching.samples}/${REQUIRED_SAMPLES}).`, samples: state.switching.samples, requiredSamples: REQUIRED_SAMPLES }
        : state.anomaly
          ? { status: 'uncertain', reason: state.anomaly.reason, samples: 0, requiredSamples: REQUIRED_SAMPLES }
          : state.badSamples
            ? {
              status: state.badSamples >= REQUIRED_SAMPLES ? state.clockState === 'holdover' ? 'holdover' : 'blocked' : 'collecting',
              reason: state.badSamples >= REQUIRED_SAMPLES
                ? state.clockState === 'holdover'
                  ? 'No selected reference is available and no healthy alternate passed quality checks; clock remains in holdover.'
                  : `${state.selectedSource.toUpperCase()} is degraded and no alternate reference meets quality checks.`
                : `${state.selectedSource.toUpperCase()} quality is outside budget; checking the alternate reference.`,
              samples: state.badSamples, requiredSamples: REQUIRED_SAMPLES,
            }
            : { status: state.clockState === 'holdover' ? 'holdover' : 'monitoring', reason: state.clockState === 'holdover' ? 'No selected reference is available; clock is in holdover.' : `Clock is locked to ${state.selectedSource.toUpperCase()}.`, samples: 0, requiredSamples: REQUIRED_SAMPLES };
      return [siteId, {
        site: siteId, at: state.at, fresh, conditions: { ...this.conditions[siteId] }, sources: state.sources, selectedSource: state.selectedSource,
        activeSource, clockState: state.clockState, estimatedErrorNs: state.estimatedErrorNs,
        uncertaintyNs: state.uncertaintyNs, timingBudgetNs: TIMING_ERROR_BUDGET_NS,
        holdoverSeconds: state.holdoverSince === null ? 0 : Math.max(0, now - state.holdoverSince) / 1000,
        disagreementNs: state.disagreementNs, anomaly: state.anomaly, workflow, lastOutcome: state.lastOutcome,
        timeline: state.timeline,
      }];
    }));
  }
}
