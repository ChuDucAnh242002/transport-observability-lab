import { simulatedDiscoverySource } from './discovery-fixture.mjs';

const requiredFields = {
  nodes: ['id', 'name', 'site', 'vendor', 'productFamily', 'model', 'status'],
  links: ['id', 'name', 'sourceNodeId', 'targetNodeId', 'type', 'status'],
  services: ['id', 'name', 'sourceNodeId', 'targetNodeId', 'linkIds', 'status'],
  inventory: ['id', 'nodeId', 'category', 'manufacturer', 'model', 'serialNumber', 'softwareVersion', 'status'],
};

function validateRecords(snapshot, category) {
  const records = snapshot[category];
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`${category} must be a non-empty array`);
  }
  const ids = new Set();
  for (const [index, record] of records.entries()) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new Error(`${category}[${index}] must be an object`);
    }
    for (const field of requiredFields[category]) {
      if (field === 'linkIds') {
        if (!Array.isArray(record.linkIds) || record.linkIds.length === 0 ||
            record.linkIds.some((id) => typeof id !== 'string' || !id.trim())) {
          throw new Error(`${category}[${index}].linkIds must contain link IDs`);
        }
      } else if (typeof record[field] !== 'string' || !record[field].trim()) {
        throw new Error(`${category}[${index}].${field} must be a non-empty string`);
      }
    }
    if (ids.has(record.id)) throw new Error(`${category} contains duplicate ID "${record.id}"`);
    ids.add(record.id);
  }
  return ids;
}

export function validateDiscoverySnapshot(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      input.schemaVersion !== 1 || input.provenance !== 'simulated') {
    throw new Error('Expected a version 1 simulated discovery snapshot');
  }
  const snapshot = structuredClone(input);
  const nodeIds = validateRecords(snapshot, 'nodes');
  const linkIds = validateRecords(snapshot, 'links');
  validateRecords(snapshot, 'services');
  validateRecords(snapshot, 'inventory');

  for (const link of snapshot.links) {
    if (!nodeIds.has(link.sourceNodeId) || !nodeIds.has(link.targetNodeId) ||
        link.sourceNodeId === link.targetNodeId) {
      throw new Error(`Link "${link.id}" must connect two discovered nodes`);
    }
  }
  for (const service of snapshot.services) {
    if (!nodeIds.has(service.sourceNodeId) || !nodeIds.has(service.targetNodeId) ||
        service.linkIds.some((id) => !linkIds.has(id))) {
      throw new Error(`Service "${service.id}" references an undiscovered node or link`);
    }
  }
  for (const item of snapshot.inventory) {
    if (!nodeIds.has(item.nodeId)) throw new Error(`Inventory item "${item.id}" references an undiscovered node`);
  }
  return snapshot;
}

export class DiscoveryInventory {
  constructor({ provider = simulatedDiscoverySource, clock = Date.now } = {}) {
    this.provider = provider;
    this.clock = clock;
    this.runId = 0;
    this.inFlight = null;
    this.state = {
      status: 'not-run',
      source: 'simulated',
      latestRun: null,
      snapshot: null,
      error: null,
    };
  }

  read() {
    return structuredClone(this.state);
  }

  async refresh() {
    if (this.inFlight) return this.inFlight;
    const run = this.performRefresh();
    this.inFlight = run;
    try {
      return await run;
    } finally {
      this.inFlight = null;
    }
  }

  async performRefresh() {
    const startedAt = this.clock();
    const run = { id: ++this.runId, status: 'running', startedAt, completedAt: null };
    this.state = { ...this.state, status: 'running', latestRun: run, error: null };
    try {
      const snapshot = validateDiscoverySnapshot(await this.provider());
      const completedAt = this.clock();
      this.state = {
        status: 'completed',
        source: 'simulated',
        latestRun: { ...run, status: 'completed', completedAt },
        snapshot: { ...snapshot, discoveredAt: completedAt },
        error: null,
      };
    } catch (error) {
      const completedAt = this.clock();
      const message = error instanceof Error ? error.message : String(error);
      this.state = {
        ...this.state,
        status: 'unavailable',
        latestRun: { ...run, status: 'failed', completedAt },
        error: `Simulated discovery failed: ${message}`,
      };
    }
    return this.read();
  }
}
