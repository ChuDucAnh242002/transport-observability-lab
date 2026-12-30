export const DOMAIN_NAMES = ['optical', 'microwave', 'ip'];
export const SCENARIOS = ['normal', 'degraded', 'backup-unavailable', 'rollback', 'optical-fault', 'microwave-only-fault', 'ip-fault', 'microwave-fault', 'shared-fault'];

export const topology = {
  provenance: 'synthetic',
  nodes: ['radio-unit', 'radio-unit-2', 'distributed-unit', 'site-gateway',
    'site-2-radio-unit', 'site-2-distributed-unit', 'site-2-gateway', 'core-gateway'],
  locations: {
    'radio-unit': [60.22, 24.52],
    'radio-unit-2': [60.26, 24.54],
    'distributed-unit': [60.20, 24.58],
    'site-gateway': [60.18, 24.68],
    'site-2-radio-unit': [60.10, 24.53],
    'site-2-distributed-unit': [60.11, 24.60],
    'site-2-gateway': [60.12, 24.69],
    'core-gateway': [60.17, 24.92],
  },
  links: [
    { id: 'optical-fronthaul', site: 'site-1', from: 'radio-unit', to: 'distributed-unit', domain: 'optical', role: 'fronthaul' },
    { id: 'optical-fronthaul-2', site: 'site-1', from: 'radio-unit-2', to: 'distributed-unit', domain: 'optical', role: 'fronthaul' },
    { id: 'site-interconnect', site: 'site-1', from: 'distributed-unit', to: 'site-gateway', role: 'logical interconnect' },
    { id: 'fiber-backhaul', site: 'site-1', from: 'site-gateway', to: 'core-gateway', domain: 'ip', medium: 'fiber' },
    { id: 'microwave-backhaul', site: 'site-1', from: 'site-gateway', to: 'core-gateway', domain: 'microwave', medium: 'microwave', carries: 'ip' },
    { id: 'site-2-optical-fronthaul', site: 'site-2', from: 'site-2-radio-unit', to: 'site-2-distributed-unit', domain: 'optical', role: 'fronthaul' },
    { id: 'site-2-interconnect', site: 'site-2', from: 'site-2-distributed-unit', to: 'site-2-gateway', role: 'logical interconnect' },
    { id: 'site-2-fiber-backhaul', site: 'site-2', from: 'site-2-gateway', to: 'core-gateway', domain: 'ip', medium: 'fiber' },
    { id: 'site-2-microwave-backhaul', site: 'site-2', from: 'site-2-gateway', to: 'core-gateway', domain: 'microwave', medium: 'microwave', carries: 'ip' },
  ],
};

export const linkMetricSpecs = {
  received_power_dbm: ['dBm', [-40, 0]],
  signal_dbm: ['dBm', [-100, -30]],
  rx_power_dbm: ['dBm', [-100, -30]],
  tx_power_dbm: ['dBm', [0, 30]],
  attenuation_db: ['dB', [0, 150]],
  mse_db: ['dB', [-40, 0]],
  modulation_bits_per_symbol: ['bits/symbol', [2, 8]],
  capacity_mbps: ['Mbit/s', [0, 200]],
  available: ['boolean', [0, 1]],
  utilization: ['share', [0, 1]],
  loss_ratio: ['share', [0, 1]],
  delay_ms: ['ms', [0, 200]],
};

export const degradedPath = (m) => !m.available || m.loss >= 0.02 || m.delayMs >= 50 || m.utilization >= 0.85;

export function linkObservations(at, optical, microwave, measurements, faults = {}) {
  const phase = Math.floor(at / 2000);
  const wave = (rate, offset) => (Math.sin(phase * rate + offset) + 1) / 2;
  const path = (m) => ({
    available: m.available ? 1 : 0,
    ...(m.available ? { utilization: m.utilization, loss_ratio: m.loss, delay_ms: m.delayMs } : {}),
  });
  const site2Fiber = wave(0.19, 1), site2Microwave = wave(0.27, 2);
  const links = {
    'optical-fronthaul': { available: faults['optical-fronthaul'] === 'unavailable' ? 0 : 1, received_power_dbm: optical.received_power_dbm },
    'optical-fronthaul-2': { available: 1, received_power_dbm: -16.5 + wave(0.29, 1) },
    'site-2-optical-fronthaul': { available: 1, received_power_dbm: -18 + wave(0.17, 2) },
    'fiber-backhaul': path(measurements.A),
    'microwave-backhaul': { signal_dbm: microwave.signal_dbm, capacity_mbps: microwave.capacity_mbps, ...path(measurements.B) },
    'site-2-fiber-backhaul': { available: 1, utilization: 0.3 + site2Fiber * 0.2, loss_ratio: 0.001 + site2Fiber * 0.001, delay_ms: 17 + site2Fiber * 3 },
    'site-2-microwave-backhaul': { available: 1, signal_dbm: -63 + site2Microwave * 3, capacity_mbps: 110 + site2Microwave * 12,
      utilization: 0.2 + site2Microwave * 0.15, loss_ratio: 0.002 + site2Microwave * 0.001, delay_ms: 21 + site2Microwave * 3 },
  };
  for (const id of ['optical-fronthaul-2', 'site-2-optical-fronthaul']) {
    if (faults[id] === 'degraded') links[id].received_power_dbm -= 8;
    if (faults[id] === 'unavailable') Object.assign(links[id], { available: 0, received_power_dbm: -40 });
  }
  for (const id of ['site-2-fiber-backhaul', 'site-2-microwave-backhaul']) {
    if (faults[id] === 'degraded') {
      Object.assign(links[id], { loss_ratio: 0.04, delay_ms: 75 });
      if (id.includes('microwave')) Object.assign(links[id], { signal_dbm: -80, capacity_mbps: 55 });
    } else if (faults[id] === 'unavailable') {
      links[id] = id.includes('microwave') ? { available: 0, signal_dbm: -100, capacity_mbps: 0 } : { available: 0 };
    }
  }
  for (const [id, txPower] of [['microwave-backhaul', 18], ['site-2-microwave-backhaul', 17]]) {
    const link = links[id];
    if (link.available !== 1) continue;
    const rxPower = link.signal_dbm;
    Object.assign(link, {
      rx_power_dbm: rxPower,
      tx_power_dbm: txPower,
      attenuation_db: txPower - rxPower,
      mse_db: -28 + Math.max(0, -60 - rxPower) * 0.4,
      modulation_bits_per_symbol: link.capacity_mbps >= 100 ? 8 : link.capacity_mbps >= 70 ? 6 : 4,
    });
  }
  return links;
}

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
