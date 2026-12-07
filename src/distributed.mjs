export const DOMAIN_NAMES = ['optical', 'microwave', 'ip'];
export const SCENARIOS = ['normal', 'degraded', 'backup-unavailable', 'rollback', 'optical-fault', 'microwave-only-fault', 'ip-fault', 'microwave-fault', 'shared-fault'];

export const topology = {
  provenance: 'synthetic',
  nodes: ['radio-unit', 'distributed-unit', 'site-gateway', 'core-gateway'],
  locations: {
    'radio-unit': [60.22, 24.52],
    'distributed-unit': [60.20, 24.58],
    'site-gateway': [60.18, 24.68],
    'core-gateway': [60.17, 24.92],
  },
  links: [
    { id: 'optical-fronthaul', from: 'radio-unit', to: 'distributed-unit', domain: 'optical', role: 'fronthaul' },
    { id: 'site-interconnect', from: 'distributed-unit', to: 'site-gateway', role: 'logical interconnect' },
    { id: 'fiber-backhaul', from: 'site-gateway', to: 'core-gateway', domain: 'ip', medium: 'fiber' },
    { id: 'microwave-backhaul', from: 'site-gateway', to: 'core-gateway', domain: 'microwave', medium: 'microwave', carries: 'ip' },
  ],
};

export function observation(domain, scenario, at, route = 'A', measurements = null) {
  if (!DOMAIN_NAMES.includes(domain) || !SCENARIOS.includes(scenario) || !['A', 'B'].includes(route)) throw new Error('Invalid domain, scenario or route');
  const phase = Math.floor(at / 2000);
  const shared = (Math.sin(phase * 0.41) + 1) / 2;
  const optical = (Math.sin(phase * 0.23) + 1) / 2;
  const microwave = (Math.sin(phase * 0.31) + 1) / 2;
  const control = (Math.sin(phase * 0.071) + 1) / 2;
  if (domain === 'optical') return {
    received_power_dbm: -17 + optical - (scenario === 'optical-fault' ? 8 : 0),
  };
  if (domain === 'microwave') {
    const degradation = scenario === 'shared-fault' ? 0.5 + 0.5 * shared
      : ['microwave-only-fault', 'microwave-fault'].includes(scenario) || (scenario === 'rollback' && route === 'B') ? 1 : 0;
    if (scenario === 'backup-unavailable') return { signal_dbm: -100, capacity_mbps: 0 };
    return { signal_dbm: -60 + 3 * microwave - 20 * degradation, capacity_mbps: 120 + 10 * microwave - 70 * degradation };
  }
  if (!measurements) throw new Error('IP observation requires path measurements');
  return { utilization: measurements[route].utilization, loss_ratio: measurements[route].loss, control_wave: control };
}

export async function collectDomains(urls, path, fetcher = fetch) {
  return Object.fromEntries(await Promise.all(DOMAIN_NAMES.map(async (name) => {
    try {
      const response = await fetcher(`${urls[name]}${path}`, {
        redirect: 'error', signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return [name, { ok: true, data: await response.json() }];
    } catch (error) {
      return [name, { ok: false, error: error.message }];
    }
  })));
}
