export const DOMAIN_NAMES = ['optical', 'microwave', 'ip'];
export const SCENARIOS = ['normal', 'optical-fault', 'microwave-only-fault', 'ip-fault', 'microwave-fault', 'shared-fault'];

export const topology = {
  provenance: 'synthetic',
  nodes: ['radio-unit', 'distributed-unit', 'site-gateway', 'core-gateway'],
  links: [
    { id: 'optical-fronthaul', from: 'radio-unit', to: 'distributed-unit', domain: 'optical', role: 'fronthaul' },
    { id: 'site-interconnect', from: 'distributed-unit', to: 'site-gateway', role: 'logical interconnect' },
    { id: 'fiber-backhaul', from: 'site-gateway', to: 'core-gateway', domain: 'ip', medium: 'fiber' },
    { id: 'microwave-backhaul', from: 'site-gateway', to: 'core-gateway', domain: 'microwave', medium: 'microwave', carries: 'ip' },
  ],
};

export function createScenarioStore(clock = Date.now) {
  let state = { name: 'normal', revision: 0, changedAt: clock() };
  return {
    get: () => ({ ...state }),
    set(name) {
      if (!SCENARIOS.includes(name)) throw new Error('Invalid domain scenario');
      state = { name, revision: state.revision + 1, changedAt: clock() };
      return { ...state };
    },
  };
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
