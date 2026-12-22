export type Domain = 'optical' | 'microwave' | 'ip';
export type Link = { id: string; site: string; from: string; to: string; domain?: Domain; role?: string; medium?: string; carries?: string };
export type Topology = { provenance: string; nodes: string[]; locations: Record<string, [number, number]>; links: Link[] };
export type Scenario = { name: string; revision: number };
export type Observation = {
  current: null | { domain: Domain; node: string; pod: string; at: number; scenario: Scenario; metrics: Record<string, number>; links: Record<string, Record<string, number>> };
  status: { state: string; error: string | null };
};
export type Result<T> = { ok: true; data: T } | { ok: false; error: string };
export type Observations = Record<Domain, Result<Observation>>;
export type LinkStatus = 'healthy' | 'degraded' | 'unknown';
export type Measurement = { at: number; available: boolean; utilization: number; loss: number; delayMs: number };
export type SiteId = 'site-1' | 'site-2';
export type SiteSimulation = { route: 'A' | 'B'; fresh: boolean; measurements: Record<'A' | 'B', Measurement>; trial: null | { samples: unknown[] } };
export type Simulation = { route: 'A' | 'B'; revision: number; paused: boolean; fresh: boolean; measurements: Record<'A' | 'B', Measurement>; sites: Record<SiteId, SiteSimulation> };

export function activeLink(link: Link, simulation: Simulation | null): boolean {
  if (!simulation || !link.medium) return false;
  const site = link.site === 'site-2' ? simulation.sites?.['site-2'] : simulation.sites?.['site-1'];
  const route = site?.route ?? (link.site === 'site-1' ? simulation.route : null);
  return link.medium === 'fiber' && route === 'A' || link.medium === 'microwave' && route === 'B';
}

export function linkStatus(link: Link, scenario: Scenario, observations: Observations, simulation: Simulation | null, now = Date.now()): LinkStatus {
  const fresh = link.site === 'site-2' ? simulation?.sites?.['site-2']?.fresh : simulation?.fresh;
  if (!simulation || simulation.paused || !fresh || simulation.revision !== scenario.revision) return 'unknown';
  if (link.id === 'fiber-backhaul') {
    const m = simulation.measurements.A;
    return !m.available || m.loss >= 0.02 || m.delayMs >= 50 || m.utilization >= 0.85 ? 'degraded' : 'healthy';
  }
  const domain = link.domain;
  if (!domain) return 'unknown';
  const result = observations[domain];
  if (!result?.ok || result.data.status.state !== 'connected') return 'unknown';
  const current = result.data.current;
  if (!current || current.scenario.revision !== scenario.revision || now < current.at || now - current.at > 10000) return 'unknown';
  const values = current.links?.[link.id];
  if (domain === 'optical' && values?.available === 0) return 'degraded';
  if (link.id !== 'optical-fronthaul' && link.id !== 'microwave-backhaul') {
    if (!values) return 'unknown';
    if (domain === 'optical') {
      return Number.isFinite(values.received_power_dbm) ? values.received_power_dbm < -22 ? 'degraded' : 'healthy' : 'unknown';
    }
    if (values.available === 0) return 'degraded';
    if (values.available !== 1 || !['loss_ratio', 'delay_ms', 'utilization'].every((key) => Number.isFinite(values[key])) ||
        (domain === 'microwave' && !Number.isFinite(values.capacity_mbps))) return 'unknown';
    return values.loss_ratio >= 0.02 || values.delay_ms >= 50 || values.utilization >= 0.85 ||
      (domain === 'microwave' && values.capacity_mbps < 100) ? 'degraded' : 'healthy';
  }
  const metric = domain === 'optical' ? current.metrics.received_power_dbm : current.metrics.capacity_mbps;
  if (typeof metric !== 'number' || !Number.isFinite(metric)) return 'unknown';
  if (domain === 'microwave') {
    const m = simulation.measurements.B;
    return metric < 100 || !m.available || m.loss >= 0.02 || m.delayMs >= 50 || m.utilization >= 0.85 ? 'degraded' : 'healthy';
  }
  return metric < -22 ? 'degraded' : 'healthy';
}
