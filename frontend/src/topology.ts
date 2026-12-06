export type Domain = 'optical' | 'microwave' | 'ip';
export type Link = { id: string; from: string; to: string; domain?: Domain; role?: string; medium?: string; carries?: string };
export type Topology = { provenance: string; nodes: string[]; locations: Record<string, [number, number]>; links: Link[] };
export type Scenario = { name: string; revision: number };
export type Observation = {
  current: null | { domain: Domain; node: string; pod: string; at: number; scenario: Scenario; metrics: Record<string, number> };
  status: { state: string; error: string | null };
};
export type Result<T> = { ok: true; data: T } | { ok: false; error: string };
export type Observations = Record<Domain, Result<Observation>>;
export type LinkStatus = 'healthy' | 'degraded' | 'unknown';
export type Measurement = { at: number; available: boolean; utilization: number; loss: number; delayMs: number };
export type Simulation = { route: 'A' | 'B'; revision: number; paused: boolean; fresh: boolean; measurements: Record<'A' | 'B', Measurement> };

export function activeLink(link: Link, simulation: Simulation | null): boolean {
  return !!simulation && (link.id === 'fiber-backhaul' && simulation.route === 'A' ||
    link.id === 'microwave-backhaul' && simulation.route === 'B');
}

export function linkStatus(link: Link, scenario: Scenario, observations: Observations, simulation: Simulation | null, now = Date.now()): LinkStatus {
  if (!simulation || simulation.paused || !simulation.fresh || simulation.revision !== scenario.revision) return 'unknown';
  if (link.id === 'fiber-backhaul') {
    const m = simulation.measurements.A;
    return !m.available || m.loss >= 0.02 || m.delayMs >= 50 || m.utilization >= 0.85 ? 'degraded' : 'healthy';
  }
  const domain = link.id === 'optical-fronthaul' ? 'optical' : link.id === 'microwave-backhaul' ? 'microwave' : null;
  if (!domain) return 'unknown';
  const result = observations[domain];
  if (!result?.ok || result.data.status.state !== 'connected') return 'unknown';
  const current = result.data.current;
  if (!current || current.scenario.revision !== scenario.revision || now < current.at || now - current.at > 10000) return 'unknown';
  const metric = domain === 'optical' ? current.metrics.received_power_dbm : current.metrics.capacity_mbps;
  if (typeof metric !== 'number' || !Number.isFinite(metric)) return 'unknown';
  if (domain === 'microwave') {
    const m = simulation.measurements.B;
    return metric < 100 || !m.available || m.loss >= 0.02 || m.delayMs >= 50 || m.utilization >= 0.85 ? 'degraded' : 'healthy';
  }
  return metric < -22 ? 'degraded' : 'healthy';
}
