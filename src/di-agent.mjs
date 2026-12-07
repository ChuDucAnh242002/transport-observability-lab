import { createHash } from 'node:crypto';

export function validateAgentURL(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('DI_AGENT_URL must be an HTTP loopback origin, such as http://127.0.0.1:8080');
  }
  return url.origin;
}

export class AgentBridge {
  constructor(url, nodeId, fetcher = fetch) {
    this.url = validateAgentURL(url);
    if (!nodeId) throw new Error('DI_AGENT_NODE_ID is required when the bridge is enabled');
    this.nodeId = nodeId;
    this.fetcher = fetcher;
    this.busy = false;
    this.status = { enabled: true, state: 'waiting', lastSuccess: null, error: null };
  }

  async request(path, options = {}) {
    const response = await this.fetcher(`${this.url}${path}`, {
      ...options, redirect: 'error', signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
    return response;
  }

  async publish(snapshot) {
    if (this.busy || !snapshot.fresh) return;
    this.busy = true;
    try {
      for (const [path, m] of Object.entries(snapshot.measurements)) {
        const timestamp = Math.floor(m.at / 1000);
        const samples = [
          ['link_available', m.available ? 1 : 0, 'boolean', [0, 1]],
        ];
        if (m.available) samples.push(
          ['link_utilization', m.utilization, 'share', [0, 1]],
          ['packet_loss_ratio', m.loss, 'share', [0, 1]],
          ['round_trip_delay_ms', m.delayMs, 'ms', [0, 200]],
        );
        for (const [metric, value, unit, range] of samples) {
          const subject = `link:${path.toLowerCase()}`;
          const event = createHash('sha256').update(`transport-lab|${this.nodeId}|${subject}|${metric}|${timestamp}`).digest('hex').slice(0, 16);
          await this.request('/ingest-sample', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ node_id: this.nodeId, subject, metric_type: metric, value,
              timestamp_unix: timestamp, event_id: event, unit, range }),
          });
        }
      }
      this.status = { enabled: true, state: 'connected', lastSuccess: Date.now(), error: null };
    } catch (error) {
      this.status = { ...this.status, state: 'error', error: error.message };
      console.error(`di-agent bridge: ${error.message}`);
    } finally {
      this.busy = false;
    }
  }

  async insights() {
    const [state, candidates] = await Promise.all([
      this.request('/state').then((r) => r.json()),
      this.request('/candidates?status=all').then((r) => r.json()),
    ]);
    return {
      properties: state.properties.filter((p) => p.subject === 'link:a' || p.subject === 'link:b'),
      relationships: state.relationships.filter((r) => JSON.stringify(r).includes('link:')),
      candidates: candidates.filter((c) => c.FromID?.includes('link:') || c.ToID?.includes('link:')),
      discovery: state.discovery,
    };
  }
}
