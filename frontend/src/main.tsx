import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { CircleMarker, MapContainer, Polyline, Popup, TileLayer, Tooltip } from 'react-leaflet';
import type { LatLngExpression } from 'leaflet';
import 'leaflet/dist/leaflet.css';
import './style.css';
import { activeLink, linkStatus } from './topology';
import type { Link, Measurement, Observations, Result, Scenario, Simulation, Topology } from './topology';

type LabState = Simulation & {
  grafanaURL: string;
  scenario: string;
  recommendation: { eligible: boolean; reason: string; to?: 'A' | 'B' };
  trial: null | { samples: unknown[] };
  bridge: { enabled: boolean; state: string; error?: string | null };
  ai: { enabled: boolean; busy: boolean };
  events: { at: number; message: string; baseline?: Measurement; observed?: Measurement }[];
  workflow: {
    id: number; status: string; reason: string; samples: number; requiredSamples: number;
    proposal: null | { from: 'A' | 'B'; to: 'A' | 'B' };
    evidence: null | { at: number; pathA: Measurement; pathB: Measurement; opticalPowerDbm: number; microwaveCapacityMbps: number; ipLoss: number };
    discovery: { state: string; reason?: string; domains?: Record<string, { error?: string; total?: number; candidates?: { from: string; to: string; status: string }[] }> };
    timeline: { at: number; message: string }[];
  };
};
type Distributed = { topology: Topology; scenario: Scenario; observations: Observations };
type Candidate = { CandidateID: string; FromID: string; ToID: string; Status: string; NObservations: number; MIScore: number; PValue: number; Reason?: string };
type AgentInsight = { node: string; candidates: Candidate[] };
type Insights = Record<string, Result<AgentInsight>>;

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

function MapView({ data, lab, selected, select }: { data: Distributed; lab: LabState | null; selected: string | null; select: (id: string) => void }) {
  const colors = { healthy: '#087b6a', degraded: '#c34b00', unknown: '#66717d' };
  return <MapContainer center={[60.195, 24.72]} zoom={10} className="geographic-map" scrollWheelZoom aria-label="Fictional transport network map">
    <TileLayer url="https://tile.openstreetmap.org/{z}/{x}/{y}.png" maxZoom={19}
      attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' />
    {data.topology.links.map((link) => {
      const from = data.topology.locations[link.from], to = data.topology.locations[link.to];
      if (!from || !to) return null;
      const bend = link.id === 'fiber-backhaul' ? 0.012 : link.id === 'microwave-backhaul' ? -0.012 : 0;
      const points: LatLngExpression[] = [from, [(from[0] + to[0]) / 2 + bend, (from[1] + to[1]) / 2], to];
      const status = linkStatus(link, data.scenario, data.observations, lab);
      const active = activeLink(link, lab);
      return <Polyline key={link.id} positions={points} pathOptions={{ color: colors[status], weight: active ? 9 : selected === link.id ? 7 : 4, dashArray: status === 'unknown' ? '8 6' : undefined }}
        eventHandlers={{ click: () => select(link.id) }}>
        <Tooltip sticky>{link.id}: {status}{active ? ' · ACTIVE PATH' : ''}</Tooltip>
      </Polyline>;
    })}
    {data.topology.nodes.map((node) => {
      const position = data.topology.locations[node];
      return position && <CircleMarker key={node} center={position} radius={8} pathOptions={{ color: '#12314d', fillColor: '#fff', fillOpacity: 1 }}>
        <Tooltip>{node}</Tooltip><Popup><strong>{node}</strong><br />Fictional location</Popup>
      </CircleMarker>;
    })}
  </MapContainer>;
}

function CandidateList({ candidates }: { candidates: Candidate[] }) {
  if (!candidates.length) return <p className="muted">No candidates reported yet.</p>;
  return <ul className="candidates">{candidates.map((candidate) => <li key={candidate.CandidateID}>
    <strong>{candidate.FromID}</strong> ↔ <strong>{candidate.ToID}</strong><br />
    Status: {candidate.Status} · Paired observations: {candidate.NObservations} · Association score: {candidate.MIScore.toFixed(2)} · p-value: {candidate.PValue.toPrecision(2)}
    {candidate.Reason && <> · {candidate.Reason}</>}
  </li>)}</ul>;
}

function WorkflowPanel({ lab, action }: { lab: LabState | null; action: (path: string, value: object) => void }) {
  const [aiResult, setAiResult] = useState<{ explanation: string; tools: string[]; workflowId: number; evidenceAt: number; status: string } | null>(null);
  const [aiError, setAiError] = useState('');
  const [aiBusy, setAiBusy] = useState(false);
  const workflow = lab?.workflow;
  const evidence = workflow?.evidence;
  const path = (m: Measurement) => `${m.available ? 'available' : 'unavailable'} · loss ${(m.loss * 100).toFixed(2)}% · RTT ${m.delayMs.toFixed(1)} ms · utilization ${(m.utilization * 100).toFixed(1)}%`;
  async function investigateWithAI() {
    if (!workflow) return;
    setAiBusy(true); setAiError(''); setAiResult(null);
    try {
      const result = await request<{ explanation: string; tools: string[]; workflowId: number; evidenceAt: number }>('/api/workflow/ai-investigate', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: workflow.id }),
      });
      setAiResult({ ...result, status: workflow.status });
    } catch (e) { setAiError(message(e)); }
    finally { setAiBusy(false); }
  }
  const aiCurrent = aiResult && aiResult.workflowId === workflow?.id && aiResult.evidenceAt === evidence?.at && aiResult.status === workflow?.status;
  return <section className="panel" aria-live="polite">
    <p className="eyebrow">DETERMINISTIC WORKFLOW</p><h2>Path A investigation</h2>
    {!workflow ? <p>Waiting for simulation state.</p> : <>
      <p><strong>{workflow.status.replaceAll('-', ' ')}</strong> · {workflow.samples}/{workflow.requiredSamples} fresh degraded samples</p>
      <p>{workflow.reason}</p>
      {evidence && <div className="workflow-evidence">
        <h3>Investigation snapshot</h3>
        <p>Simulated measurements at {new Date(evidence.at).toLocaleTimeString()}:</p>
        <ul><li>Fiber backhaul, path A: {path(evidence.pathA)}</li>
          <li>Microwave backhaul, path B: {path(evidence.pathB)}</li>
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
        <p className="muted">Candidate history may be old; correlation is not causation. It does not determine the route proposal.</p>
      </div>}
      <div className="experiment-evidence">
        <h3>Optional Azure Foundry investigation</h3>
        <p className="muted">On request, synthetic measurements and filtered candidate summaries are sent to your configured Azure deployment. Model calls may incur cost. The model cannot change routes; its explanation may be wrong.</p>
        <button className="secondary" disabled={!lab?.ai.enabled || aiBusy || lab.ai.busy || !evidence || !['blocked', 'awaiting-approval'].includes(workflow.status)}
          onClick={() => void investigateWithAI()}>{aiBusy ? 'Investigating…' : 'Investigate with Azure Foundry'}</button>
        {!lab?.ai.enabled && <p className="muted">Azure Foundry is not configured.</p>}
        {aiError && <p className="error" role="alert">{aiError}</p>}
        {aiCurrent && <><p className="ai-explanation">{aiResult.explanation}</p>
          <p className="muted">Read-only tools: {aiResult.tools.join(', ')}. Evidence captured {new Date(aiResult.evidenceAt).toLocaleTimeString()}.</p></>}
        {aiResult && !aiCurrent && <p className="muted">The previous AI explanation is hidden because the workflow changed.</p>}
      </div>
      {workflow.status === 'awaiting-approval' && workflow.proposal && <div className="workflow-actions">
        <button onClick={() => action('/api/workflow/approve', { id: workflow.id })}>Approve simulated {workflow.proposal.from} → {workflow.proposal.to} trial</button>
        <button className="secondary" onClick={() => action('/api/workflow/dismiss', { id: workflow.id })}>Dismiss proposal</button>
      </div>}
      {workflow.status === 'verifying' && <p>Verifying: {lab?.trial?.samples.length ?? 0}/3 samples</p>}
      {workflow.timeline.length > 0 && <><h3>Workflow timeline</h3><ol>{workflow.timeline.map((event, index) =>
        <li key={`${event.at}-${index}`}>{new Date(event.at).toLocaleTimeString()} — {event.message}</li>)}</ol></>}
      <p className="muted">Only active path A is automated in this first workflow. Approval rechecks current safety rules; no real network is changed.</p>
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
    <p className="muted">The microwave agent receives synthetic signal, capacity, path B IP loss and an independent control signal for the same modeled link. Path B values are simulated probes even when it is on standby.</p>
    <button className="secondary" disabled={!available} onClick={inspect}>Refresh discovery evidence</button>
    {error && <p className="error" role="alert">{error}</p>}
    {checkedAt && <p className="muted">Evidence snapshot: {new Date(checkedAt).toLocaleTimeString()}. Refresh to inspect the latest results.</p>}
    {result && !result.ok && <p className="error">Microwave agent unavailable: {result.error}</p>}
    {result?.ok && <>
      <p>Signal or capacity ↔ path B IP loss</p><CandidateList candidates={related} />
      <p>Independent control ↔ transport metrics</p><CandidateList candidates={control} />
      <p className="muted">No candidate means no tested pair met the agent’s criteria, not proof of independence. The signals are synthetic and related by construction; candidates may change or be deferred.</p>
    </>}
    {!result && !error && <p className="muted">Refresh after allowing time for observations to accumulate.</p>}
  </div>;
}

function LinkDetail({ link, data, lab }: { link: Link; data: Distributed; lab: LabState | null }) {
  const status = linkStatus(link, data.scenario, data.observations, lab);
  const domain = link.id === 'optical-fronthaul' ? 'optical' : link.id === 'microwave-backhaul' ? 'microwave' : null;
  const source = domain ? data.observations[domain] : null;
  const current = source?.ok ? source.data.current : null;
  const path = link.id === 'fiber-backhaul' ? 'A' : link.id === 'microwave-backhaul' ? 'B' : null;
  const measurement = path && lab ? lab.measurements[path] : null;
  const showPath = measurement && lab && !lab.paused && lab.fresh && lab.revision === data.scenario.revision;
  return <div className="link-detail" aria-live="polite">
    <strong>{link.id}</strong> · {status}{activeLink(link, lab) ? ' · active path' : path ? ' · standby path' : ''}
    <p className="muted">{link.from} → {link.to}{link.role ? ` · ${link.role}` : ''}{link.medium ? ` · ${link.medium}` : ''}</p>
    {link.id === 'site-interconnect' && <p>No link-specific measurement is modeled.</p>}
    {showPath && <p>Path {path}: {measurement.available ? 'available' : 'unavailable'} · Loss {(measurement.loss * 100).toFixed(2)}% · RTT {measurement.delayMs.toFixed(1)} ms · Utilization {(measurement.utilization * 100).toFixed(1)}%</p>}
    {domain && status !== 'unknown' && current && <p>{domain === 'optical'
      ? `Received power: ${current.metrics.received_power_dbm.toFixed(1)} dBm`
      : `Signal: ${current.metrics.signal_dbm.toFixed(1)} dBm · Capacity: ${current.metrics.capacity_mbps.toFixed(1)} Mbit/s`}
      {' · '}Updated {new Date(current.at).toLocaleTimeString()}</p>}
    {domain && status === 'unknown' && <p>Domain telemetry is unavailable, stale, paused or waiting for the current scenario.
      {source && !source.ok && <> {source.error}</>}{source?.ok && source.data.status.error && <> {source.data.status.error}</>}</p>}
    {path && !showPath && <p>Path telemetry is unavailable or stale.</p>}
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
    try { await post(path, value); setError(''); await Promise.all([refresh(), refreshDistributed()]); }
    catch (e) { setError(message(e)); }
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
  if (link?.domain) grafana.searchParams.set('var-domain', link.domain);

  return <>
    <header><div><p className="eyebrow">SIMULATED NETWORK · LOCAL LAB</p><h1>Transport observability</h1>
      <p>Inspect a link, try a route, and verify the outcome.</p></div><span className="badge">No real network changes</span></header>
    <main>
      {error && <p className="error" role="alert">{error}</p>}
      <section className="panel controls">
        <div><label htmlFor="scenario">Network scenario</label><select id="scenario" value={lab?.scenario ?? 'normal'} disabled={!lab || !!lab.trial || lab.paused} onChange={(e) => void action('/api/scenario', { scenario: e.target.value })}>
          <option value="normal">Normal</option><option value="degraded">Fiber path A degraded</option>
          <option value="backup-unavailable">Fiber degraded · microwave unavailable</option><option value="rollback">Fiber degraded · microwave fails after switch</option>
          <option value="optical-fault">Optical fronthaul fault</option><option value="microwave-only-fault">Microwave fault</option>
          <option value="ip-fault">IP fault on active path</option><option value="shared-fault">Varying microwave fault</option>
        </select></div>
        <button className="secondary" disabled={!lab} onClick={() => void action('/api/pause', { paused: !lab?.paused })}>{lab?.paused ? 'Resume telemetry' : 'Pause telemetry'}</button>
        <button className="secondary" disabled={!lab || !!lab.trial} onClick={() => void action('/api/reset')}>Reset simulation</button>
        <span className="muted" aria-live="polite">{lab ? lab.paused ? 'Telemetry paused' : lab.fresh ? 'Telemetry fresh' : 'Telemetry stale — actions blocked' : 'Waiting for telemetry'}</span>
      </section>
      <section className="panel"><div className="section-head"><div><p className="eyebrow">TOPOLOGY</p><h2>Two simulated paths</h2></div><div>Active route: <strong>Path {lab?.route ?? '—'}</strong></div></div>
        <div className="network"><div className="endpoint">Cell-site<br />gateway</div><div className="paths">
          {(['A', 'B'] as const).map((id) => {
            const m = lab?.measurements[id];
            return <article key={id} className={`path${lab?.route === id ? ' active' : ''}`}><div className="path-head"><strong>PATH {id} · IP OVER {id === 'A' ? 'FIBER' : 'MICROWAVE'}</strong>
              <span>{m ? m.available ? lab?.route === id ? 'ACTIVE' : 'STANDBY' : 'UNAVAILABLE' : 'WAITING'}</span></div>
              {m && <div className="stats">Utilization {(m.utilization * 100).toFixed(1)}% · Loss {(m.loss * 100).toFixed(2)}% · RTT {m.delayMs.toFixed(1)} ms</div>}</article>;
          })}
        </div><div className="endpoint">Core<br />gateway</div></div>
        <p className="muted">Switching backhaul does not replace optical fronthaul. An IP fault follows the active path and can cause a trial to roll back.</p>
      </section>
      <section className="panel"><p className="eyebrow">SHARED SIMULATION</p><h2>Geographic transport topology</h2>
        <p className="muted">Fictional locations near Helsinki, not actual sites. Lines are schematic, not real routes or distance models.</p>
        <p className="muted map-note">The thick line is the active backhaul path. Green = healthy, orange = degraded (demo thresholds); dashed gray = unknown or unmeasured. Select a line or button for details.</p>
        {distributed && <MapView data={distributed} lab={lab} selected={selected} select={setSelected} />}
        <p className="muted" role="status">{distributedError || (distributed && `Scenario: ${distributed.scenario.name} (revision ${distributed.scenario.revision})`)}</p>
        {distributed && <div className="link-buttons" aria-label="Select a topology link">{distributed.topology.links.map((item) =>
          <button key={item.id} className="secondary" aria-pressed={selected === item.id} onClick={() => setSelected(item.id)}>
            {item.id} · {linkStatus(item, distributed.scenario, distributed.observations, lab)}{activeLink(item, lab) ? ' · ACTIVE' : ''}
          </button>)}</div>}
        {link && distributed ? <LinkDetail link={link} data={distributed} lab={lab} /> : <div className="link-detail">Select a link for details.</div>}
        <p className="muted">Open Grafana at the configured address below. Local deployments need a Grafana port-forward.</p>
        <a href={grafana.toString()} target="_blank" rel="noopener noreferrer">Open telemetry graphs in Grafana</a>
      </section>
      <WorkflowPanel lab={lab} action={(path, value) => void action(path, value)} />
      <div className="grid"><section className="panel"><p className="eyebrow">DECISION SUPPORT</p><h2>Route recommendation</h2>
        <p>{lab?.recommendation.reason}</p><button disabled={!lab?.recommendation.eligible} onClick={() => void action('/api/apply')}>Manual trial: try path {lab?.recommendation.to ?? (lab?.route === 'B' ? 'A' : 'B')}</button>
        <p className="muted">This existing manual control does not wait for the workflow’s three detection samples. Rules—not discovery candidates—produce the recommendation. You approve the trial. Three samples are compared with the previous path; failure or timeout rolls back.</p>
        <div aria-live="polite">{lab?.trial ? `Verifying: ${lab.trial.samples.length}/3 samples` : ''}</div>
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
      <section className="panel"><p className="eyebrow">AUDIT TRAIL</p><h2>Recent events</h2><ol>{lab?.events.map((event, index) =>
        <li key={`${event.at}-${index}`}>{new Date(event.at).toLocaleTimeString()} — {event.message}{event.observed && event.baseline
          ? ` (before: ${(event.baseline.loss * 100).toFixed(2)}%, ${event.baseline.delayMs.toFixed(1)} ms; after: ${(event.observed.loss * 100).toFixed(2)}%, ${event.observed.delayMs.toFixed(1)} ms)` : ''}</li>)}</ol></section>
    </main><footer>Independent educational simulation. Not Ericsson software, a 5G RAN, or a production controller.</footer>
  </>;
}

createRoot(document.getElementById('root')!).render(<App />);
