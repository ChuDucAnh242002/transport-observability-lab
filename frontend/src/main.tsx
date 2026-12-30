import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { CircleMarker, MapContainer, Polyline, Popup, TileLayer, Tooltip } from 'react-leaflet';
import type { LatLngExpression } from 'leaflet';
import 'leaflet/dist/leaflet.css';
import './style.css';
import { activeLink, linkStatus } from './topology';
import type { Link, Measurement, Observations, Result, Scenario, Simulation, SiteId, SiteSimulation, Topology } from './topology';

type Workflow = {
    id: number; status: string; reason: string; samples: number; requiredSamples: number;
    proposal: null | { from: 'A' | 'B'; to: 'A' | 'B' };
    evidence: null | { at: number; pathA: Measurement; pathB: Measurement; opticalPowerDbm: number; microwaveCapacityMbps: number; ipLoss: number };
    discovery: { state: string; reason?: string; domains?: Record<string, { error?: string; total?: number; candidates?: { from: string; to: string; status: string }[] }> };
    timeline: { at: number; message: string }[];
};
type Service = {
  id: string; name: string; site: SiteId; from: string; to: string; links: string[];
  demandMbps: number; minThroughputMbps: number; maxRttMs?: number; maxJitterMs?: number; maxLoss: number;
  timingSensitive?: boolean; maxTimeErrorNs?: number;
  status: 'meets-checks' | 'violation' | 'unknown' | 'at-risk'; reasons: string[]; remediation: string;
  path: { throughputMbps: number | null; rttMs: number | null; jitterMs: number | null; loss: number | null };
  timing?: { activeSource: 'gnss' | 'ptp'; clockState: string; estimatedErrorNs: number; uncertaintyNs: number; disagreementNs: number | null; anomaly: { reason: string } | null };
};
type TimingCondition = 'healthy' | 'degraded' | 'unavailable';
type TimingSource = { available: boolean; quality: string; offsetNs: number | null; uncertaintyNs: number | null; dependency: string; dependencyState: string };
type SynchronizationSite = {
  fresh: boolean; conditions: { gnss: TimingCondition; ptp: TimingCondition; comparison: 'normal' | 'disagreement' };
  sources: { gnss: TimingSource; ptp: TimingSource } | null; selectedSource: 'gnss' | 'ptp'; activeSource: 'gnss' | 'ptp';
  clockState: string; estimatedErrorNs: number; uncertaintyNs: number; holdoverSeconds: number;
  timingBudgetNs: number;
  disagreementNs: number | null; anomaly: { reason: string } | null;
  workflow: { status: string; reason: string; samples: number; requiredSamples: number };
  lastOutcome: string | null; timeline: { at: number; message: string }[];
};
type DegradationIncident = {
  id: number; linkId: string; site: string; domain: string;
  status: 'active' | 'recovering' | 'unknown' | 'resolved';
  startedAt: number; detectedAt: number; resolvedAt: number | null; recoverySamples: number;
  evidence: { at: number; values: Record<string, number> };
  explanation: string; timeline: { at: number; status: string; message: string }[];
};
type DegradationState = {
  persistenceMs: number; recoverySamples: number; maxGapMs: number;
  links: { linkId: string; site: string; domain: string; state: string; degradedSince: number | null; observedMs: number }[];
  incidents: DegradationIncident[];
};
type LabState = Simulation & {
  grafanaURL: string;
  scenario: string;
  faults: Record<string, 'degraded' | 'unavailable'>;
  bridge: { enabled: boolean; state: string; error?: string | null };
  ai: { enabled: boolean; busy: boolean; privateOrigin: string | null };
  events: { at: number; message: string; site?: SiteId; baseline?: Measurement; observed?: Measurement }[];
  services: Service[];
  degradation: DegradationState;
  synchronization: Record<SiteId, SynchronizationSite>;
  sites: Record<SiteId, SiteSimulation & { workflow: Workflow; recommendation: { eligible: boolean; reason: string; to?: 'A' | 'B' } }>;
};
type Distributed = { topology: Topology; scenario: Scenario; observations: Observations };
type Candidate = { CandidateID: string; FromID: string; ToID: string; Status: string; NObservations: number; MIScore: number; PValue: number; Reason?: string };
type AgentInsight = { node: string; candidates: Candidate[] };
type Insights = Record<string, Result<AgentInsight>>;
type DiscoveryNode = { id: string; name: string; site: string; vendor: string; productFamily: string; model: string; status: string };
type DiscoveryLink = { id: string; name: string; sourceNodeId: string; targetNodeId: string; type: string; status: string };
type DiscoveryService = { id: string; name: string; sourceNodeId: string; targetNodeId: string; linkIds: string[]; status: string };
type InventoryItem = { id: string; nodeId: string; category: string; manufacturer: string; model: string; serialNumber: string; softwareVersion: string; status: string };
type DiscoveryState = {
  status: 'not-run' | 'running' | 'completed' | 'unavailable';
  source: 'simulated';
  latestRun: { id: number; status: 'running' | 'completed' | 'failed'; startedAt: number; completedAt: number | null } | null;
  snapshot: null | {
    schemaVersion: number; provenance: 'simulated'; discoveredAt: number;
    nodes: DiscoveryNode[]; links: DiscoveryLink[]; services: DiscoveryService[]; inventory: InventoryItem[];
  };
  error: string | null;
};

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(path, options);
  const data: unknown = await response.json();
  if (!response.ok) {
    const message = typeof data === 'object' && data !== null && 'error' in data ? String(data.error) : `HTTP ${response.status}`;
    throw new Error(message);
  }
  return data as T;
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const post = (path: string, value: object = {}) => request(path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value),
});
const routeName = (route: 'A' | 'B') => route === 'A' ? 'fiber backhaul' : 'microwave backhaul';
const readable = (text: string) => text.replace(/Path A/g, 'Fiber backhaul').replace(/Path B/g, 'Microwave backhaul')
  .replace(/path A/g, 'fiber backhaul').replace(/path B/g, 'microwave backhaul')
  .replace(/route A/g, 'fiber backhaul').replace(/route B/g, 'microwave backhaul')
  .replace(/→ A\b/g, '→ fiber backhaul').replace(/→ B\b/g, '→ microwave backhaul');
const linkName = (link: Link) => `${link.site === 'site-1' ? 'Site 1' : 'Site 2'} · ${
  link.id === 'optical-fronthaul-2' ? 'Fronthaul 2' : link.role === 'fronthaul' ? 'Fronthaul 1'
    : link.role === 'logical interconnect' ? 'Site interconnect' : link.medium === 'fiber' ? 'Fiber backhaul' : 'Microwave backhaul'}`;

function MapView({ data, lab, selected, select }: { data: Distributed; lab: LabState | null; selected: string | null; select: (id: string) => void }) {
  const [tileSource, setTileSource] = useState<'osm' | 'opentopomap'>('osm');
  const colors = { healthy: '#087b6a', degraded: '#c34b00', unknown: '#66717d' };
  const tileUrl = tileSource === 'osm'
    ? 'https://tile.openstreetmap.org/{z}/{x}/{y}.png'
    : 'https://a.tile.opentopomap.org/{z}/{x}/{y}.png';
  const attribution = tileSource === 'osm'
    ? '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
    : '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, SRTM | &copy; <a href="https://opentopomap.org/about">OpenTopoMap</a> (CC-BY-SA)';
  return <>
    <MapContainer center={[60.195, 24.72]} zoom={10} className="geographic-map" scrollWheelZoom aria-label="Fictional transport network map">
      <TileLayer key={tileSource} url={tileUrl} maxZoom={19} maxNativeZoom={tileSource === 'osm' ? 19 : 17}
        attribution={attribution}
        eventHandlers={tileSource === 'osm' ? { tileerror: () => setTileSource('opentopomap') } : undefined} />
      {data.topology.links.map((link) => {
        const from = data.topology.locations[link.from], to = data.topology.locations[link.to];
        if (!from || !to) return null;
        const bend = link.medium === 'fiber' ? 0.012 : link.medium === 'microwave' ? -0.012 : 0;
        const points: LatLngExpression[] = [from, [(from[0] + to[0]) / 2 + bend, (from[1] + to[1]) / 2], to];
        const status = linkStatus(link, data.scenario, data.observations, lab);
        const active = activeLink(link, lab);
        return <Polyline key={link.id} positions={points} pathOptions={{ color: colors[status], weight: active ? 9 : selected === link.id ? 7 : 4, dashArray: status === 'unknown' ? '8 6' : undefined }}
          eventHandlers={{ click: () => select(link.id) }}>
          <Tooltip sticky>{linkName(link)}: {status}{active ? ' · ACTIVE' : ''}</Tooltip>
        </Polyline>;
      })}
      {data.topology.nodes.map((node) => {
        const position = data.topology.locations[node];
        return position && <CircleMarker key={node} center={position} radius={8} pathOptions={{ color: '#12314d', fillColor: '#fff', fillOpacity: 1 }}>
          <Tooltip>{node}</Tooltip><Popup><strong>{node}</strong><br />Fictional location</Popup>
        </CircleMarker>;
      })}
    </MapContainer>
    {tileSource === 'opentopomap' && <p className="muted" role="status">OpenStreetMap tiles could not be loaded; showing OpenTopoMap instead.</p>}
  </>;
}

function CandidateList({ candidates }: { candidates: Candidate[] }) {
  if (!candidates.length) return <p className="muted">No candidates reported yet.</p>;
  return <ul className="candidates">{candidates.map((candidate) => <li key={candidate.CandidateID}>
    <strong>{candidate.FromID}</strong> ↔ <strong>{candidate.ToID}</strong><br />
    Status: {candidate.Status} · Paired observations: {candidate.NObservations} · Association score: {candidate.MIScore.toFixed(2)} · p-value: {candidate.PValue.toPrecision(2)}
    {candidate.Reason && <> · {candidate.Reason}</>}
  </li>)}</ul>;
}

function DegradationPanel({ lab }: { lab: LabState | null }) {
  const state = lab?.degradation;
  const collecting = state?.links.filter((link) => link.state === 'collecting') ?? [];
  const unknown = state?.links.filter((link) => link.state === 'unknown') ?? [];
  const units: Record<string, string> = {
    received_power_dbm: 'dBm', signal_dbm: 'dBm', rx_power_dbm: 'dBm', tx_power_dbm: 'dBm',
    attenuation_db: 'dB', mse_db: 'dB', modulation_bits_per_symbol: 'bits/symbol',
    capacity_mbps: 'Mbit/s', utilization: 'fraction', loss_ratio: 'fraction', delay_ms: 'ms',
  };
  return <section className="panel">
    <p className="eyebrow">SIMULATED PERSISTENT DEGRADATION</p><h2>Link incidents and advisory investigation</h2>
    <p className="muted">An incident opens after 30 seconds of continuously observed degradation and resolves after three fresh healthy samples. These synthetic observations are not proof of a physical root cause and do not control routes.</p>
    {!state ? <p>Waiting for simulation state.</p> : <>
      {unknown.length > 0 && <p className="muted">Telemetry unknown for {unknown.map((link) => link.linkId).join(', ')}; missing data is not recovery.</p>}
      {collecting.length > 0 && <ul className="candidates">{collecting.map((link) =>
        <li key={link.linkId}>{link.linkId}: collecting degraded observations ({(link.observedMs / 1000).toFixed(0)} / {state.persistenceMs / 1000} seconds)</li>)}</ul>}
      {state.incidents.length === 0 ? <p>No persistent incidents recorded.</p> : <div className="service-grid">{state.incidents.map((incident) =>
        <article className="service" key={incident.id}>
          <div className="section-head"><h3>{incident.linkId}</h3><strong className={`service-status ${incident.status === 'unknown' ? 'unknown' : incident.status === 'resolved' ? 'meets-checks' : 'at-risk'}`}>{incident.status}</strong></div>
          <p>Detected {new Date(incident.detectedAt).toLocaleString()} after at least {(incident.detectedAt - incident.startedAt) / 1000} seconds of observed degradation.</p>
          {incident.status === 'recovering' && <p>Fresh healthy samples: {incident.recoverySamples} / {state.recoverySamples}.</p>}
          {incident.status === 'unknown' && <p>Telemetry is unavailable or stale; recovery is not established.</p>}
          <p>{incident.explanation}</p>
          <p className="muted">Last degraded evidence at {new Date(incident.evidence.at).toLocaleTimeString()}: {Object.entries(incident.evidence.values).map(([key, value]) =>
            `${key.replaceAll('_', ' ')}: ${Number.isInteger(value) ? value : value.toFixed(3)}${units[key] ? ` ${units[key]}` : ''}`).join(' · ')}</p>
          <details><summary>Incident timeline</summary><ol>{incident.timeline.map((event, index) =>
            <li key={`${event.at}-${index}`}>{new Date(event.at).toLocaleTimeString()} · {event.message}</li>)}</ol></details>
        </article>)}</div>}
      <p className="muted">Incident history is held in memory and resets when the simulator resets or restarts.</p>
    </>}
  </section>;
}

function ServicePanel({ lab }: { lab: LabState | null }) {
  return <section className="panel" aria-live="polite">
    <p className="eyebrow">FICTIONAL SERVICE POLICIES</p><h2>Service and SLA visibility</h2>
    <p className="muted">Checks cover modeled backhaul, fronthaul availability/power, and the interactive service's estimated timing budget—not an end-to-end SLA guarantee. The interconnect and fronthaul packet performance are unmeasured. This is not network slicing.</p>
    {!lab ? <p>Waiting for simulation state.</p> : <div className="service-grid">{lab.services.map((service) =>
      <article className="service" key={service.id}>
        <div className="section-head"><h3>{service.name}</h3><strong className={`service-status ${service.status}`}>
          {service.status === 'meets-checks' ? 'Modeled checks pass' : service.status.replace('-', ' ')}
        </strong></div>
        <p>{service.from} → {service.to}</p>
        <p className="muted">Traversed links: {service.links.join(' → ')}</p>
        <p>Uplink demand: {service.demandMbps} Mbit/s · estimated backhaul delivered: {service.path.throughputMbps === null ? 'unknown' : `${service.path.throughputMbps.toFixed(2)} Mbit/s`}</p>
        <p>Backhaul: RTT {service.path.rttMs === null ? 'unknown' : `${service.path.rttMs.toFixed(2)} ms`} · estimated jitter {service.path.jitterMs === null ? 'unknown' : `${service.path.jitterMs.toFixed(2)} ms`} · loss {service.path.loss === null ? 'unknown' : `${(service.path.loss * 100).toFixed(2)}%`}</p>
        <p className="muted">Policy: throughput ≥ {service.minThroughputMbps} Mbit/s · loss ≤ {(service.maxLoss * 100).toFixed(1)}%
          {service.maxRttMs !== undefined && <> · RTT ≤ {service.maxRttMs} ms</>}
          {service.maxJitterMs !== undefined && <> · estimated jitter ≤ {service.maxJitterMs} ms</>}</p>
        {service.timing && <p>Timing: {service.timing.clockState} on {service.timing.activeSource.toUpperCase()} · estimated error {Math.round(service.timing.estimatedErrorNs)} ns ± {Math.round(service.timing.uncertaintyNs)} ns · budget (error + uncertainty) ≤ {service.maxTimeErrorNs} ns</p>}
        <p>{service.reasons.length ? service.reasons.join(' ') : 'No modeled check is violated.'}</p>
        <p className="muted">Possible action: {service.remediation}</p>
      </article>)}</div>}
    <p className="muted">Demand is fixed; estimated delivered throughput uses assumed fiber capacity or simulated microwave capacity, background utilization and loss. Jitter is a synthetic RTT-derived proxy, not a measured packet variation. Timing values are synthetic estimates, not measurements from a GNSS receiver or PTP network. No contention between services is modeled. Service-only violations do not trigger automatic switching.</p>
  </section>;
}

function SynchronizationPanel({ lab, busy, anyTrial, action }: {
  lab: LabState | null; busy: boolean; anyTrial: boolean; action: (path: string, value?: object) => Promise<void>;
}) {
  return <section className="panel" aria-live="polite">
    <p className="eyebrow">SYNCHRONIZATION ASSURANCE</p><h2>Timing references and clock state</h2>
    <p className="muted">Synthetic local GNSS and network PTP references. PTP depends on each site's active backhaul; offsets, uncertainty, lock and holdover are simulated, not measurements of hardware or a complete PTP implementation.</p>
    {!lab ? <p>Waiting for simulation state.</p> : <div className="service-grid">{(['site-1', 'site-2'] as const).map((siteId) => {
      const timing = lab.synchronization[siteId];
      const controlsDisabled = busy || lab.paused || anyTrial || timing.workflow.status === 'verifying';
      const clockAtRisk = !!timing.anomaly || timing.clockState !== 'locked' || timing.estimatedErrorNs + timing.uncertaintyNs > timing.timingBudgetNs;
      return <article className="service timing-card" key={siteId}>
        <div className="section-head"><h3>{siteId === 'site-1' ? 'Site 1' : 'Site 2'} clock</h3><strong className={`service-status ${clockAtRisk ? 'at-risk' : 'meets-checks'}`}>
          {timing.fresh ? timing.anomaly ? 'uncertain timing' : clockAtRisk ? `at-risk · ${timing.clockState}` : timing.clockState : 'telemetry stale'}
        </strong></div>
        <p>Active reference: {timing.activeSource.toUpperCase()} · estimated error {Math.round(timing.estimatedErrorNs)} ns ± {Math.round(timing.uncertaintyNs)} ns
          {timing.clockState === 'holdover' && <> · holdover {timing.holdoverSeconds.toFixed(1)} s</>}</p>
        <p className="muted">Switch workflow: {timing.workflow.status} · {timing.workflow.reason}</p>
        {timing.anomaly && <p className="timing-anomaly">Uncertain timing anomaly: {timing.anomaly.reason} This does not identify a faulty source.</p>}
        <div className="timing-sources">{(['gnss', 'ptp'] as const).map((source) => {
          const reading = timing.sources?.[source];
          const condition = timing.conditions[source];
          return <div className="timing-source" key={source}>
            <h4>{source.toUpperCase()} reference</h4>
            <p>{reading ? reading.available ? `${reading.quality} · offset ${Math.round(reading.offsetNs ?? 0)} ns ± ${Math.round(reading.uncertaintyNs ?? 0)} ns` : 'unavailable' : 'waiting for sample'}</p>
            <p className="muted">Dependency: {reading?.dependency ?? 'unknown'} · {reading?.dependencyState ?? 'unknown'}</p>
            <div className="workflow-actions">{([
              ['healthy', 'Restore'], ['degraded', 'Degrade'], ['unavailable', 'Make unavailable'],
            ] as const).map(([nextCondition, label]) => <button key={nextCondition} className="secondary"
              disabled={controlsDisabled || condition === nextCondition}
              onClick={() => void action('/api/timing-condition', { site: siteId, source, condition: nextCondition })}>
              {label}
            </button>)}</div>
          </div>;
        })}</div>
        <div className="timing-comparison">
          <strong>Reference comparison:</strong> {timing.anomaly ? 'uncertain disagreement' : timing.disagreementNs === null ? 'not comparable (a source unavailable)' : `difference ${Math.round(timing.disagreementNs)} ns`}
          <button className="secondary" disabled={controlsDisabled} onClick={() => void action('/api/timing-condition', {
            site: siteId, source: 'comparison', condition: timing.conditions.comparison === 'disagreement' ? 'normal' : 'disagreement',
          })}>{timing.conditions.comparison === 'disagreement' ? 'Restore agreement' : 'Simulate disagreement'}</button>
        </div>
        {timing.lastOutcome && <p className="muted">{timing.lastOutcome}</p>}
        {timing.timeline.length > 0 && <details><summary>Timing workflow events</summary><ol>{timing.timeline.map((event, index) =>
          <li key={`${event.at}-${index}`}>{event.message}</li>)}</ol></details>}
      </article>;
    })}</div>}
    <p className="muted">Automatic switching requires three consecutive fresh quality samples and then three fresh verification samples. Disagreement is labeled uncertain; the simulator does not infer spoofing or which reference is at fault.</p>
  </section>;
}

function DiscoveryPanel() {
  const [discovery, setDiscovery] = useState<DiscoveryState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    setDiscovery(await request<DiscoveryState>('/api/discovery/snapshot'));
    setError('');
  }, []);

  useEffect(() => {
    void refresh().catch((e) => setError(message(e)));
  }, [refresh]);

  async function runDiscovery() {
    setBusy(true);
    setError('');
    try {
      setDiscovery(await request<DiscoveryState>('/api/discovery/refresh', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
      }));
    } catch (e) {
      setError(message(e));
      try { await refresh(); }
      catch (refreshError) { setError(`${message(e)}; could not refresh discovery status: ${message(refreshError)}`); }
    } finally {
      setBusy(false);
    }
  }

  const snapshot = discovery?.snapshot;
  return <section className="panel" aria-live="polite">
    <p className="eyebrow">SIMULATED DEVICE DISCOVERY</p><h2>MINI-LINK nodes, services and inventory</h2>
    <p className="muted">Fixture-backed example data only. This does not connect to Ericsson equipment and does not change the routing simulation.</p>
    <button disabled={busy} onClick={() => void runDiscovery()}>{busy ? 'Discovering…' : 'Run discovery'}</button>
    {error && <p className="error" role="alert">{error}</p>}
    {discovery?.error && <p className="error" role="alert">{discovery.error}</p>}
    {!discovery && !error && <p>Loading discovery status…</p>}
    {discovery && <p className="muted" role="status">
      Status: {discovery.status}
      {discovery.latestRun?.completedAt !== null && discovery.latestRun && ` · Last run ${new Date(discovery.latestRun.completedAt).toLocaleString()}`}
    </p>}
    {snapshot && <div className="discovery-grid">
      <details open><summary>Nodes ({snapshot.nodes.length})</summary><ul className="discovery-list">
        {snapshot.nodes.map((node) => <li key={node.id}><strong>{node.name}</strong> · {node.model} · {node.site} · {node.status}</li>)}
      </ul></details>
      <details open><summary>Links ({snapshot.links.length})</summary><ul className="discovery-list">
        {snapshot.links.map((link) => <li key={link.id}><strong>{link.name}</strong> · {link.sourceNodeId} → {link.targetNodeId} · {link.status}</li>)}
      </ul></details>
      <details open><summary>Services ({snapshot.services.length})</summary><ul className="discovery-list">
        {snapshot.services.map((service) => <li key={service.id}><strong>{service.name}</strong> · {service.sourceNodeId} → {service.targetNodeId} · links: {service.linkIds.join(', ')} · {service.status}</li>)}
      </ul></details>
      <details open><summary>Inventory ({snapshot.inventory.length})</summary><ul className="discovery-list">
        {snapshot.inventory.map((item) => <li key={item.id}><strong>{item.category}</strong> · {item.nodeId} · {item.model} · {item.serialNumber} · {item.softwareVersion}</li>)}
      </ul></details>
    </div>}
  </section>;
}

function WorkflowPanel({ lab, siteId }: { lab: LabState | null; siteId: SiteId }) {
  const [aiResult, setAiResult] = useState<{ explanation: string; tools: string[]; workflowId: number; evidenceAt: number; status: string } | null>(null);
  const [aiError, setAiError] = useState('');
  const [aiBusy, setAiBusy] = useState(false);
  const site = lab?.sites[siteId];
  const workflow = site?.workflow;
  const evidence = workflow?.evidence;
  const privateAi = !!lab?.ai.privateOrigin && window.location.origin !== lab.ai.privateOrigin;
  const path = (m: Measurement) => m.available ? `available · loss ${(m.loss * 100).toFixed(2)}% · RTT ${m.delayMs.toFixed(1)} ms · utilization ${(m.utilization * 100).toFixed(1)}%` : 'unavailable';
  async function investigateWithAI() {
    if (!workflow) return;
    setAiBusy(true); setAiError(''); setAiResult(null);
    try {
      const result = await request<{ explanation: string; tools: string[]; workflowId: number; evidenceAt: number }>('/api/workflow/ai-investigate', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ site: siteId, id: workflow.id }),
      });
      setAiResult({ ...result, status: workflow.status });
    } catch (e) { setAiError(message(e)); }
    finally { setAiBusy(false); }
  }
  const aiCurrent = aiResult && aiResult.workflowId === workflow?.id && aiResult.evidenceAt === evidence?.at && aiResult.status === workflow?.status;
  return <section className="panel" aria-live="polite">
    <p className="eyebrow">AUTOMATIC DETERMINISTIC WORKFLOW</p><h2>{siteId === 'site-1' ? 'Site 1' : 'Site 2'} investigation</h2>
    {!workflow ? <p>Waiting for simulation state.</p> : <>
      <p><strong>{workflow.status.replaceAll('-', ' ')}</strong> · {workflow.samples}/{workflow.requiredSamples} fresh degraded samples</p>
      <p>{readable(workflow.reason)}</p>
      {evidence && <div className="workflow-evidence">
        <h3>Investigation snapshot</h3>
        <p>Simulated measurements at {new Date(evidence.at).toLocaleTimeString()}:</p>
        <ul><li>Fiber backhaul: {path(evidence.pathA)}</li>
          <li>Microwave backhaul: {path(evidence.pathB)}</li>
          <li>Optical fronthaul power: {evidence.opticalPowerDbm.toFixed(1)} dBm · microwave capacity: {evidence.microwaveCapacityMbps.toFixed(1)} Mbit/s · active-path IP loss: {(evidence.ipLoss * 100).toFixed(2)}%</li></ul>
        <p className="muted">Optical fronthaul is separate from backhaul. A path switch does not repair it.</p>
      </div>}
      {workflow.discovery.state === 'checking' && <p>Checking di-agent evidence…</p>}
      {workflow.discovery.state === 'unavailable' && <p>di-agent evidence unavailable: {workflow.discovery.reason}</p>}
      {workflow.discovery.state === 'checked' && <div><h3>di-agent evidence</h3>
        {Object.entries(workflow.discovery.domains ?? {}).map(([domain, result]) => <div key={domain}>
          <p>{domain}: {result.error ? `unavailable — ${result.error}` : `${result.total} relevant candidates`}</p>
          {result.candidates?.length ? <ul className="candidates">{result.candidates.map((candidate) =>
            <li key={`${candidate.from}-${candidate.to}`}>{candidate.from} ↔ {candidate.to} · {candidate.status}</li>)}</ul> : null}
          {(result.total ?? 0) > 10 && <p className="muted">Showing the first 10 candidates.</p>}
        </div>)}
        <p className="muted">Candidates come from shared domain agents and may include either site. History may be old; correlation is not causation and does not determine the route.</p>
      </div>}
      <div className="experiment-evidence">
        <h3>Azure Foundry investigation</h3>
        <p className="muted">On request, synthetic measurements and filtered candidate summaries are sent to your configured Azure deployment. Model calls may incur cost. The model cannot change routes; its explanation may be wrong.</p>
        <button className="secondary" disabled={!lab?.ai.enabled || privateAi || aiBusy || lab.ai.busy || !evidence || !['blocked', 'verifying', 'completed', 'rolled-back'].includes(workflow.status)}
          onClick={() => void investigateWithAI()}>{aiBusy ? 'Investigating…' : 'Investigate with Azure Foundry'}</button>
        {!lab?.ai.enabled && <p className="muted">Azure Foundry is unavailable: configure its credentials as described in the README.</p>}
        {privateAi && <p className="muted">Azure investigations require a private dashboard port-forward to {lab?.ai.privateOrigin}; see the README.</p>}
        {aiError && <p className="error" role="alert">{aiError}</p>}
        {aiCurrent && <><p className="ai-explanation">{aiResult.explanation}</p>
          <p className="muted">Read-only tools: {aiResult.tools.join(', ')}. Evidence captured {new Date(aiResult.evidenceAt).toLocaleTimeString()}.</p></>}
        {aiResult && !aiCurrent && <p className="muted">The previous AI explanation is hidden because the workflow changed.</p>}
      </div>
      {workflow.status === 'verifying' && <p>Automatically switched to {workflow.proposal && routeName(workflow.proposal.to)} · verifying: {site?.trial?.samples.length ?? 0}/3 samples</p>}
      {workflow.timeline.length > 0 && <><h3>Workflow timeline</h3><ol>{workflow.timeline.map((event, index) =>
        <li key={`${event.at}-${index}`}>{new Date(event.at).toLocaleTimeString()} — {readable(event.message)}</li>)}</ol></>}
      <p className="muted">The active backhaul is monitored in either direction. An alternative must also pass modeled service checks; failed verification rolls back. Recovery alone does not switch routes.</p>
    </>}
  </section>;
}

function ExperimentEvidence({ insights, error, checkedAt, inspect, available }: {
  insights: Insights | null; error: string; checkedAt: number | null; inspect: () => void; available: boolean;
}) {
  const result = insights?.microwave;
  const candidates = result?.ok ? result.data.candidates : [];
  const matches = (candidate: Candidate, left: string, right: string) => {
    const metrics = [candidate.FromID.split('@')[0], candidate.ToID.split('@')[0]];
    return metrics.includes(left) && metrics.includes(right);
  };
  const related = candidates.filter((c) => ['microwave_signal_dbm', 'microwave_capacity_mbps'].some((metric) => matches(c, metric, 'microwave_ip_loss_ratio')));
  const control = candidates.filter((c) => ['microwave_signal_dbm', 'microwave_capacity_mbps', 'microwave_ip_loss_ratio'].some((metric) => matches(c, metric, 'microwave_control_wave')));
  return <div className="experiment-evidence">
    <h3>Microwave / IP discovery experiment</h3>
    <p className="muted">The microwave agent receives synthetic signal, capacity, microwave backhaul IP loss and an independent control signal for the same modeled link. These are simulated probes even when it is on standby.</p>
    <button className="secondary" disabled={!available} onClick={inspect}>Refresh discovery evidence</button>
    {error && <p className="error" role="alert">{error}</p>}
    {checkedAt && <p className="muted">Evidence snapshot: {new Date(checkedAt).toLocaleTimeString()}. Refresh to inspect the latest results.</p>}
    {result && !result.ok && <p className="error">Microwave agent unavailable: {result.error}</p>}
    {result?.ok && <>
      <p>Signal or capacity ↔ microwave backhaul IP loss</p><CandidateList candidates={related} />
      <p>Independent control ↔ transport metrics</p><CandidateList candidates={control} />
      <p className="muted">No candidate means no tested pair met the agent’s criteria, not proof of independence. The signals are synthetic and related by construction; candidates may change or be deferred.</p>
    </>}
    {!result && !error && <p className="muted">Refresh after allowing time for observations to accumulate.</p>}
  </div>;
}

function LinkDetail({ link, data, lab, busy, action }: { link: Link; data: Distributed; lab: LabState | null; busy: boolean; action: (path: string, value: object) => void }) {
  const status = linkStatus(link, data.scenario, data.observations, lab);
  const domain = link.domain;
  const source = domain ? data.observations[domain] : null;
  const current = source?.ok ? source.data.current : null;
  const values = current?.links?.[link.id];
  const path = link.medium === 'fiber' ? 'A' : link.medium === 'microwave' ? 'B' : null;
  const site = lab?.sites[link.site === 'site-2' ? 'site-2' : 'site-1'];
  const anyTrial = !!lab && Object.values(lab.sites).some((item) => item.trial);
  const measurement = path && site ? site.measurements[path] : null;
  const showPath = measurement && lab && !lab.paused && site?.fresh && lab.revision === data.scenario.revision;
  return <div className="link-detail" aria-live="polite">
    <strong>{linkName(link)}</strong> · {status}{activeLink(link, lab) ? ' · active' : path ? ' · standby' : ''}
    <p className="muted">{link.site} · {link.from} → {link.to}{link.role ? ` · ${link.role}` : ''}{link.medium ? ` · ${link.medium}` : ''}</p>
    {!domain && <p>No link-specific measurement is modeled.</p>}
    {showPath && <p>{measurement.available ? `Available · Loss ${(measurement.loss * 100).toFixed(2)}% · RTT ${measurement.delayMs.toFixed(1)} ms · Utilization ${(measurement.utilization * 100).toFixed(1)}%` : 'Unavailable'}</p>}
    {domain && status !== 'unknown' && current && values && <p>
      {domain === 'optical' ? values.available === 0 ? 'Unavailable' : `Received power: ${values.received_power_dbm.toFixed(1)} dBm`
        : `${values.available ? 'Available' : 'Unavailable'}${domain === 'microwave' ? ` · Signal: ${values.signal_dbm.toFixed(1)} dBm · Capacity: ${values.capacity_mbps.toFixed(1)} Mbit/s` : ''}${values.available ? ` · Loss ${(values.loss_ratio * 100).toFixed(2)}% · RTT ${values.delay_ms.toFixed(1)} ms · Utilization ${(values.utilization * 100).toFixed(1)}%` : ''}`}
      {' · '}Updated {new Date(current.at).toLocaleTimeString()}</p>}
    {domain === 'microwave' && status !== 'unknown' && values?.available === 1 &&
      ['rx_power_dbm', 'tx_power_dbm', 'attenuation_db', 'mse_db', 'modulation_bits_per_symbol'].every((key) => Number.isFinite(values[key])) &&
      <p>Simulated RX / TX: {values.rx_power_dbm.toFixed(1)} / {values.tx_power_dbm.toFixed(1)} dBm
        {' · '}Power difference: {values.attenuation_db.toFixed(1)} dB
        {' · '}MSE: {values.mse_db.toFixed(1)} dB
        {' · '}Modulation: {values.modulation_bits_per_symbol} bits/symbol</p>}
    {domain && status === 'unknown' && <p>Domain telemetry is unavailable, stale, paused or waiting for the current scenario.
      {source && !source.ok && <> {source.error}</>}{source?.ok && source.data.status.error && <> {source.data.status.error}</>}</p>}
    {path && !showPath && <p>Path telemetry is unavailable or stale.</p>}
    {domain && <div className="link-actions">
      <p>Simulated condition: <strong>{lab?.scenario === 'normal' ? lab.faults[link.id] ?? 'healthy' : 'advanced scenario'}</strong></p>
      <div className="workflow-actions">{(['degraded', 'unavailable', 'healthy'] as const).map((condition) =>
        <button key={condition} className="secondary" disabled={!lab || busy || lab.paused || anyTrial || lab.scenario !== 'normal' ||
          (lab.faults[link.id] ?? 'healthy') === condition} onClick={() => action('/api/link-condition', { id: link.id, condition })}>
          {condition === 'degraded' ? 'Degrade' : condition === 'unavailable' ? 'Make unavailable' : 'Restore'}
        </button>)}</div>
      {lab?.scenario !== 'normal' && <p className="muted">Reset the advanced scenario before changing individual links.</p>}
      {anyTrial && <p className="muted">Link changes are unavailable while a route trial is being verified.</p>}
    </div>}
  </div>;
}

function App() {
  const [lab, setLab] = useState<LabState | null>(null);
  const [error, setError] = useState('');
  const [distributed, setDistributed] = useState<Distributed | null>(null);
  const [distributedError, setDistributedError] = useState('Distributed domains are not configured.');
  const [insights, setInsights] = useState<Insights | null>(null);
  const [insightsError, setInsightsError] = useState('');
  const [insightsAt, setInsightsAt] = useState<number | null>(null);
  const [localCandidates, setLocalCandidates] = useState<Candidate[] | null>(null);
  const [localError, setLocalError] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const distributedRequest = useRef(0);

  const refresh = useCallback(async () => {
    try { setLab(await request<LabState>('/api/state')); }
    catch (e) { setLab(null); setError(`Cannot refresh state: ${message(e)}`); }
  }, []);
  const refreshDistributed = useCallback(async () => {
    const requestId = ++distributedRequest.current;
    try {
      const [topology, scenario, observations] = await Promise.all([
        request<Topology>('/api/domain-topology'), request<Scenario>('/api/domain-scenario'),
        request<Observations>('/api/distributed-domains'),
      ]);
      if (requestId === distributedRequest.current) {
        setDistributed({ topology, scenario, observations });
        setDistributedError('');
      }
    } catch (e) {
      if (requestId === distributedRequest.current) { setDistributed(null); setDistributedError(message(e)); }
    }
  }, []);
  useEffect(() => {
    void refresh(); void refreshDistributed();
    const timers = [setInterval(refresh, 2000), setInterval(refreshDistributed, 5000)];
    return () => timers.forEach(clearInterval);
  }, [refresh, refreshDistributed]);

  async function action(path: string, value?: object) {
    distributedRequest.current++;
    setBusy(true);
    try { await post(path, value); setError(''); await Promise.all([refresh(), refreshDistributed()]); }
    catch (e) { setError(message(e)); }
    finally { setBusy(false); }
  }
  async function inspectDistributed() {
    try { setInsights(await request<Insights>('/api/distributed-insights')); setInsightsAt(Date.now()); setInsightsError(''); }
    catch (e) { setInsights(null); setInsightsAt(null); setInsightsError(message(e)); }
  }
  async function inspectLocal() {
    try { const result = await request<{ candidates: Candidate[] }>('/api/insights'); setLocalCandidates(result.candidates); setLocalError(''); }
    catch (e) { setLocalError(message(e)); }
  }

  const link = distributed?.topology.links.find((item) => item.id === selected);
  const grafana = new URL(lab?.grafanaURL ?? 'http://127.0.0.1:3000/d/transport-lab/transport-telemetry');
  const anyTrial = !!lab && Object.values(lab.sites).some((site) => site.trial);

  return <>
    <header><div><p className="eyebrow">SIMULATED NETWORK · LOCAL LAB</p><h1>Transport observability</h1>
      <p>Inspect a link and watch automatic simulated routing.</p></div><span className="badge">No real network changes</span></header>
    <main>
      {error && <p className="error" role="alert">{error}</p>}
      <section className="panel controls">
        <button className="secondary" disabled={!lab || busy} onClick={() => void action('/api/pause', { paused: !lab?.paused })}>{lab?.paused ? 'Resume telemetry' : 'Pause telemetry'}</button>
        <button className="secondary" disabled={!lab || anyTrial || busy} onClick={() => void action('/api/reset')}>Reset simulation</button>
        <span className="muted" aria-live="polite">{lab ? lab.paused ? 'Telemetry paused' : lab.fresh ? 'Telemetry fresh' : 'Telemetry stale — actions blocked' : 'Waiting for telemetry'}</span>
      </section>
      <ServicePanel lab={lab} />
      <DegradationPanel lab={lab} />
      <SynchronizationPanel lab={lab} busy={busy} anyTrial={anyTrial} action={action} />
      <DiscoveryPanel />
      <section className="panel"><p className="eyebrow">SHARED SIMULATION</p><h2>Geographic transport topology</h2>
        <p className="muted">Fictional locations near Helsinki, not actual sites. Lines are schematic, not real routes or distance models.</p>
        <p className="muted map-note">Select a line or button to inspect it and simulate a fault. Thick lines are the active backhauls at each site. Green = healthy, orange = degraded or unavailable; dashed gray = unknown or unmeasured.</p>
        {distributed && <MapView data={distributed} lab={lab} selected={selected} select={setSelected} />}
        <p className="muted" role="status">{distributedError || (distributed && `Telemetry revision ${distributed.scenario.revision}`)}</p>
        {distributed && <div className="link-buttons" aria-label="Select a topology link">{distributed.topology.links.map((item) =>
          <button key={item.id} className="secondary" aria-pressed={selected === item.id} onClick={() => setSelected(item.id)}>
            {linkName(item)} · {linkStatus(item, distributed.scenario, distributed.observations, lab)}{activeLink(item, lab) ? ' · ACTIVE' : ''}
          </button>)}</div>}
        {link && distributed ? <LinkDetail link={link} data={distributed} lab={lab} busy={busy} action={(path, value) => void action(path, value)} /> : <div className="link-detail">Select a link for details and fault controls.</div>}
        <p className="muted">Open Grafana at the configured address below. Local deployments need a Grafana port-forward.</p>
        <a href={grafana.toString()} target="_blank" rel="noopener noreferrer">Open telemetry graphs in Grafana</a>
      </section>
      {(['site-1', 'site-2'] as const).map((siteId) => {
        const site = lab?.sites[siteId];
        return <section className="panel" key={siteId}><div className="section-head"><div><p className="eyebrow">{siteId === 'site-1' ? 'SITE 1' : 'SITE 2'} ROUTING</p><h2>Backhaul routes</h2></div><div>Active: <strong>{site ? routeName(site.route) : '—'}</strong></div></div>
        <div className="network"><div className="endpoint">Cell-site<br />gateway</div><div className="paths">
          {(['A', 'B'] as const).map((id) => {
            const m = site?.measurements[id];
            return <article key={id} className={`path${site?.route === id ? ' active' : ''}`}><div className="path-head"><strong>{routeName(id).toUpperCase()}</strong>
              <span>{m ? m.available ? site?.route === id ? 'ACTIVE' : 'STANDBY' : 'UNAVAILABLE' : 'WAITING'}</span></div>
              {m?.available && <div className="stats">Utilization {(m.utilization * 100).toFixed(1)}% · Loss {(m.loss * 100).toFixed(2)}% · RTT {m.delayMs.toFixed(1)} ms</div>}</article>;
          })}
        </div><div className="endpoint">Core<br />gateway</div></div>
        <p className="muted">Switching backhaul does not repair optical fronthaul.</p>
      </section>})}
      {(['site-1', 'site-2'] as const).map((siteId) => <WorkflowPanel key={siteId} lab={lab} siteId={siteId} />)}
      <div className="grid"><section className="panel"><p className="eyebrow">DISCOVERY EXPERIMENT</p><h2>Transport relationships</h2>
        <ExperimentEvidence insights={insights} error={insightsError} checkedAt={insightsAt} inspect={() => void inspectDistributed()} available={!!distributed} />
      </section><section className="panel"><p className="eyebrow">DISCOVERY</p><h2>di-agent correlations</h2>
        <p className="muted">Separate node-local maps; candidates are associations, not proof of cause. Discovery may take several minutes.</p>
        <button className="secondary" disabled={!distributed} onClick={() => void inspectDistributed()}>Inspect separate agent maps</button>
        {insightsError && <p className="error" role="alert">{insightsError}</p>}
        {insights && Object.entries(insights).map(([domain, result]) => <details key={domain}>
          <summary>{domain} · {result.ok ? `${result.data.candidates.length} candidates · ${result.data.node}` : 'unavailable'}</summary>
          {result.ok ? <CandidateList candidates={result.data.candidates} /> : <p className="error">{result.error}</p>}
        </details>)}
        {lab?.bridge.enabled && <><p className="muted">Local bridge: {lab.bridge.state}{lab.bridge.error ? ` — ${lab.bridge.error}` : ''}</p>
          <button className="secondary" onClick={() => void inspectLocal()}>Inspect local bridge candidates</button>
          {localError && <p className="error" role="alert">{localError}</p>}{localCandidates && <CandidateList candidates={localCandidates} />}</>}
      </section></div>
      <details className="panel"><summary>Advanced rollback demonstration</summary>
        <p className="muted">This clears individual link faults and simulates a Site 1 fiber fault followed by a microwave failure after the automatic switch. Reset the simulation afterward.</p>
        {lab?.route === 'B' && <p className="muted">Reset the simulation first to return to the fiber route.</p>}
        <button className="secondary" disabled={!lab || busy || lab.paused || anyTrial || lab.route !== 'A'} onClick={() => void action('/api/scenario', { scenario: 'rollback' })}>Start rollback demonstration</button>
      </details>
      <section className="panel"><p className="eyebrow">AUDIT TRAIL</p><h2>Recent events</h2><ol>{lab?.events.map((event, index) =>
        <li key={`${event.at}-${index}`}>{new Date(event.at).toLocaleTimeString()} — {event.site ? `${event.site === 'site-1' ? 'Site 1' : 'Site 2'}: ` : ''}{readable(event.message)}{event.observed && event.baseline
          ? ` (before: ${(event.baseline.loss * 100).toFixed(2)}%, ${event.baseline.delayMs.toFixed(1)} ms; after: ${(event.observed.loss * 100).toFixed(2)}%, ${event.observed.delayMs.toFixed(1)} ms)` : ''}</li>)}</ol></section>
    </main><footer>Independent educational simulation. Not Ericsson software, a 5G RAN, or a production controller.</footer>
  </>;
}

createRoot(document.getElementById('root')!).render(<App />);
