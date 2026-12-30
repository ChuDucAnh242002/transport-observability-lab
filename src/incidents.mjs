import { degradedPath, linkMetricSpecs, topology } from './distributed.mjs';

const PERSISTENCE_MS = 30000;
const MAX_GAP_MS = 6000;
const RECOVERY_SAMPLES = 3;
const MAX_INCIDENTS = 50;
const MAX_TIMELINE = 20;

const measuredLinks = topology.links.filter((link) => link.domain);
const withinRange = (key, value) => Number.isFinite(value) &&
  value >= linkMetricSpecs[key][1][0] && value <= linkMetricSpecs[key][1][1];
const sampleFresh = (sample, now) => Number.isFinite(sample?.at) && now >= sample.at && now - sample.at <= MAX_GAP_MS;

function assess(link, values) {
  if (!values || ![0, 1].includes(values.available)) return null;
  const evidence = { available: values.available };
  if (values.available === 0) {
    return { degraded: true, evidence, explanation: 'The simulated link is unavailable; the cause is unknown.' };
  }
  const required = link.domain === 'optical' ? ['received_power_dbm']
    : ['utilization', 'loss_ratio', 'delay_ms', ...(link.domain === 'microwave' ? ['capacity_mbps', 'signal_dbm'] : [])];
  if (!required.every((key) => withinRange(key, values[key]))) return null;
  for (const key of required) evidence[key] = values[key];
  if (link.domain === 'microwave') {
    for (const key of ['rx_power_dbm', 'tx_power_dbm', 'attenuation_db', 'mse_db', 'modulation_bits_per_symbol']) {
      if (withinRange(key, values[key])) evidence[key] = values[key];
    }
  }
  if (link.domain === 'optical') {
    return {
      degraded: values.received_power_dbm < -22, evidence,
      explanation: 'Simulated optical power is below the lab threshold; the cause is unknown.',
    };
  }
  const degraded = degradedPath({
    available: true, loss: values.loss_ratio, delayMs: values.delay_ms, utilization: values.utilization,
  }) || (link.domain === 'microwave' && values.capacity_mbps < 100);
  const explanation = link.domain === 'microwave' && values.capacity_mbps < 100
    ? values.signal_dbm < -70
      ? 'Low simulated RX power and reduced capacity are consistent with microwave degradation; the cause is unknown.'
      : 'Reduced simulated microwave capacity is consistent with link degradation; the cause is unknown.'
    : 'Simulated link loss, delay or utilization exceeds a lab threshold; the cause is unknown.';
  return { degraded, evidence, explanation };
}

function record(incident, at, status, message) {
  incident.timeline.unshift({ at, status, message });
  incident.timeline.length = Math.min(incident.timeline.length, MAX_TIMELINE);
}

export class IncidentMonitor {
  constructor() {
    this.reset();
  }

  reset() {
    this.nextId = 0;
    this.incidents = [];
    this.trackers = Object.fromEntries(measuredLinks.map((link) => [link.id, {
      state: 'monitoring', lastAt: null, lastDegraded: null, degradedSince: null,
      recoverySamples: 0, lastRecoveryAt: null, incident: null,
    }]));
  }

  markUnknown(tracker, now) {
    tracker.degradedSince = null;
    tracker.recoverySamples = 0;
    tracker.lastDegraded = null;
    tracker.state = 'unknown';
    const incident = tracker.incident;
    if (incident && incident.status !== 'unknown') {
      incident.status = 'unknown';
      incident.recoverySamples = 0;
      record(incident, now, 'unknown', 'Telemetry is paused, stale, missing or invalid; recovery is not established.');
    }
  }

  observe(sample, paused, now) {
    for (const link of measuredLinks) {
      const tracker = this.trackers[link.id];
      const result = !paused && sampleFresh(sample, now) ? assess(link, sample.links?.[link.id]) : null;
      if (!result) {
        this.markUnknown(tracker, now);
        continue;
      }
      const at = sample.at;
      if (tracker.lastAt !== null && at < tracker.lastAt) {
        this.markUnknown(tracker, now);
        continue;
      }
      if (tracker.lastAt !== null && at - tracker.lastAt > MAX_GAP_MS) {
        this.markUnknown(tracker, now);
      }
      const distinct = tracker.lastAt === null || at > tracker.lastAt || result.degraded !== tracker.lastDegraded;
      tracker.lastAt = at;
      tracker.lastDegraded = result.degraded;
      const incident = tracker.incident;
      if (incident) {
        if (result.degraded) {
          incident.evidence = { at, values: result.evidence };
          incident.explanation = result.explanation;
          tracker.recoverySamples = 0;
          incident.recoverySamples = 0;
          tracker.state = 'active';
          if (incident.status !== 'active') {
            incident.status = 'active';
            record(incident, at, 'active', 'Fresh telemetry shows the link is degraded.');
          }
        } else {
          if (distinct && at !== tracker.lastRecoveryAt) {
            tracker.recoverySamples++;
            tracker.lastRecoveryAt = at;
          }
          incident.recoverySamples = tracker.recoverySamples;
          if (tracker.recoverySamples >= RECOVERY_SAMPLES) {
            incident.status = 'resolved';
            incident.resolvedAt = at;
            record(incident, at, 'resolved', 'Three consecutive fresh healthy samples established simulated recovery.');
            tracker.incident = null;
            tracker.state = 'monitoring';
            tracker.degradedSince = null;
            tracker.recoverySamples = 0;
          } else {
            tracker.state = 'recovering';
            if (incident.status !== 'recovering') {
              incident.status = 'recovering';
              record(incident, at, 'recovering', 'Fresh healthy telemetry received; recovery checks are in progress.');
            }
          }
        }
        continue;
      }
      tracker.recoverySamples = 0;
      if (!result.degraded) {
        tracker.state = 'monitoring';
        tracker.degradedSince = null;
        continue;
      }
      if (tracker.degradedSince === null) tracker.degradedSince = at;
      tracker.state = 'collecting';
      if (at - tracker.degradedSince < PERSISTENCE_MS) continue;
      const created = {
        id: ++this.nextId, linkId: link.id, site: link.site, domain: link.domain,
        status: 'active', startedAt: tracker.degradedSince, detectedAt: at, resolvedAt: null,
        recoverySamples: 0, evidence: { at, values: result.evidence },
        explanation: result.explanation, timeline: [],
      };
      record(created, at, 'active', 'Degradation persisted for at least 30 seconds of continuously observed samples.');
      tracker.incident = created;
      tracker.state = 'active';
      this.incidents.unshift(created);
      while (this.incidents.length > MAX_INCIDENTS) {
        const index = this.incidents.findLastIndex((item) => item.status === 'resolved');
        if (index < 0) break;
        this.incidents.splice(index, 1);
      }
    }
  }

  snapshot(sample, paused, now) {
    const links = measuredLinks.map((link) => {
      const tracker = this.trackers[link.id];
      const available = !paused && sampleFresh(sample, now) &&
        (tracker.lastAt === null || sample.at >= tracker.lastAt) && !!assess(link, sample.links?.[link.id]);
      return {
        linkId: link.id, site: link.site, domain: link.domain,
        state: available ? tracker.state : 'unknown',
        degradedSince: tracker.degradedSince,
        observedMs: tracker.state === 'collecting' && available && tracker.lastAt !== null
          ? tracker.lastAt - tracker.degradedSince : 0,
      };
    });
    const states = Object.fromEntries(links.map((link) => [link.linkId, link.state]));
    const incidents = this.incidents.map((incident) => ({
      ...incident,
      status: incident.status !== 'resolved' && states[incident.linkId] === 'unknown' ? 'unknown' : incident.status,
      evidence: { ...incident.evidence, values: { ...incident.evidence.values } },
      timeline: incident.timeline.map((event) => ({ ...event })),
    }));
    return { persistenceMs: PERSISTENCE_MS, recoverySamples: RECOVERY_SAMPLES, maxGapMs: MAX_GAP_MS, links, incidents };
  }
}
