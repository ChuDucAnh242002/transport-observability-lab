import { TIMING_ERROR_BUDGET_NS } from './synchronization.mjs';

const SERVICES = [
  {
    id: 'interactive', name: 'Interactive service', site: 'site-1',
    from: 'radio-unit', to: 'core-gateway', fronthaul: 'optical-fronthaul', interconnect: 'site-interconnect',
    demandMbps: 15, minThroughputMbps: 10, maxRttMs: 30, maxJitterMs: 3, maxLoss: 0.01,
    timingSensitive: true, maxTimeErrorNs: TIMING_ERROR_BUDGET_NS,
  },
  {
    id: 'uplink-heavy', name: 'Uplink-heavy service', site: 'site-2',
    from: 'site-2-radio-unit', to: 'core-gateway', fronthaul: 'site-2-optical-fronthaul', interconnect: 'site-2-interconnect',
    demandMbps: 60, minThroughputMbps: 50, maxLoss: 0.01,
  },
];

const round = (value) => Math.round(value * 100) / 100;
const backhaulId = (site, route) => `${site === 'site-2' ? 'site-2-' : ''}${route === 'A' ? 'fiber' : 'microwave'}-backhaul`;

function assessPath(service, lab, route, now, fresh) {
  const measurement = lab.site(service.site).measurements?.[route];
  const linkId = backhaulId(service.site, route);
  const link = lab.domainSample?.links[linkId];
  if (lab.paused || !fresh(measurement, now) || !link) {
    return { status: 'unknown', reasons: ['Backhaul telemetry is paused, stale or missing.'], throughputMbps: null, rttMs: null, jitterMs: null, loss: null };
  }
  if (!measurement.available) {
    return { status: 'violation', reasons: [`${linkId} is unavailable.`], throughputMbps: 0, rttMs: null, jitterMs: null, loss: null };
  }
  const capacity = route === 'A' ? 500 : link.capacity_mbps;
  if (![capacity, measurement.utilization, measurement.loss, measurement.delayMs].every(Number.isFinite) ||
      capacity < 0 || measurement.utilization < 0 || measurement.utilization > 1 || measurement.loss < 0 || measurement.loss > 1 || measurement.delayMs < 0) {
    return { status: 'unknown', reasons: ['Backhaul measurements are incomplete or invalid.'], throughputMbps: null, rttMs: null, jitterMs: null, loss: null };
  }
  const throughput = Math.min(service.demandMbps, capacity * (1 - measurement.utilization)) * (1 - measurement.loss);
  const jitter = measurement.delayMs * 0.1;
  const reasons = [];
  if (throughput < service.minThroughputMbps) reasons.push(`Estimated throughput is below ${service.minThroughputMbps} Mbit/s.`);
  if (measurement.loss > service.maxLoss) reasons.push(`Loss exceeds ${service.maxLoss * 100}%.`);
  if (service.maxRttMs !== undefined && measurement.delayMs > service.maxRttMs) reasons.push(`RTT exceeds ${service.maxRttMs} ms.`);
  if (service.maxJitterMs !== undefined && jitter > service.maxJitterMs) reasons.push(`Estimated jitter exceeds ${service.maxJitterMs} ms.`);
  return {
    status: reasons.length ? 'violation' : 'meets-checks', reasons,
    throughputMbps: round(throughput), rttMs: round(measurement.delayMs), jitterMs: round(jitter), loss: measurement.loss,
  };
}

export function serviceAssessments(lab, now, fresh, siteId = null, routeOverride = null, synchronization = null) {
  const timing = synchronization ?? lab.synchronization.snapshot(lab, now);
  return SERVICES.filter((service) => !siteId || service.site === siteId).map((service) => {
    const route = routeOverride ?? lab.site(service.site).route;
    const path = assessPath(service, lab, route, now, fresh);
    const front = lab.domainSample?.links[service.fronthaul];
    let dependency = 'healthy';
    if (lab.paused || !fresh(lab.domainSample, now) || !front || !Number.isFinite(front.received_power_dbm) || ![0, 1].includes(front.available)) dependency = 'unknown';
    else if (front.available === 0) dependency = 'unavailable';
    else if (front.received_power_dbm < -22) dependency = 'degraded';
    const reasons = [...path.reasons];
    const clock = service.timingSensitive ? timing[service.site] : null;
    let timingUnknown = false;
    let timingAtRisk = false;
    if (clock && (!clock.fresh || lab.paused)) {
      timingUnknown = true;
      reasons.push('Timing telemetry is paused, stale or missing.');
    } else if (clock) {
      if (clock.anomaly) {
        timingAtRisk = true;
        reasons.push(`Timing references disagree by ${Math.round(clock.disagreementNs)} ns; the cause is uncertain.`);
      }
      if (clock.clockState !== 'locked') {
        timingAtRisk = true;
        reasons.push(`Clock is ${clock.clockState}; timing-source verification or holdover is in progress.`);
      }
      if (clock.estimatedErrorNs + clock.uncertaintyNs > service.maxTimeErrorNs) {
        timingAtRisk = true;
        reasons.push(`Estimated timing error plus uncertainty exceeds ${service.maxTimeErrorNs} ns.`);
      }
    }
    if (dependency === 'unknown') reasons.push('Fronthaul telemetry is paused, stale or missing.');
    if (dependency === 'unavailable') reasons.push(`${service.fronthaul} is unavailable.`);
    if (dependency === 'degraded') reasons.push(`${service.fronthaul} optical power is degraded; service impact is uncertain.`);
    const status = path.status === 'violation' || dependency === 'unavailable' ? 'violation'
      : path.status === 'unknown' || dependency === 'unknown' || timingUnknown ? 'unknown'
        : dependency === 'degraded' || timingAtRisk ? 'at-risk' : 'meets-checks';
    const alternative = assessPath(service, lab, route === 'A' ? 'B' : 'A', now, fresh);
    let remediation = 'No service remediation indicated by the modeled checks.';
    if (clock && (!clock.fresh || lab.paused)) remediation = 'Resume or refresh timing telemetry before assessing the service.';
    else if (clock?.anomaly) remediation = 'Investigate both timing references; disagreement does not establish which source is faulty.';
    else if (clock?.clockState === 'holdover') remediation = 'Restore a usable timing reference; holdover error and uncertainty grow over time.';
    else if (clock?.clockState === 'switching') remediation = 'Wait for timing-source verification; failed checks leave the clock on its previous reference or holdover.';
    else if (clock && (clock.estimatedErrorNs + clock.uncertaintyNs > service.maxTimeErrorNs ||
      ['collecting', 'blocked'].includes(clock.workflow.status))) {
      remediation = 'Restore or select a timing reference whose estimated error and uncertainty fit the service budget.';
    } else if (dependency === 'unavailable' || dependency === 'degraded') {
      remediation = 'Inspect or restore fronthaul; a backhaul switch cannot repair it.';
    } else if (dependency === 'unknown' || path.status === 'unknown') {
      remediation = 'Resume or refresh telemetry before assessing remediation.';
    } else if (path.status === 'violation' && alternative.status === 'meets-checks') {
      remediation = 'The standby backhaul meets the modeled checks; the controller also requires its existing route and verification rules.';
    } else if (path.status === 'violation' && alternative.status === 'unknown') {
      remediation = 'Standby backhaul telemetry is unknown; refresh it before assessing a switch.';
    } else if (path.status === 'violation') {
      remediation = 'No standby backhaul currently meets the modeled checks; inspect link conditions.';
    }
    return {
      ...service, route, links: [service.fronthaul, service.interconnect, backhaulId(service.site, route)],
      status, reasons, remediation, path, dependency,
      ...(clock ? { timing: {
        activeSource: clock.activeSource, clockState: clock.clockState,
        estimatedErrorNs: clock.estimatedErrorNs, uncertaintyNs: clock.uncertaintyNs,
        disagreementNs: clock.disagreementNs, anomaly: clock.anomaly,
      } } : {}),
    };
  });
}
