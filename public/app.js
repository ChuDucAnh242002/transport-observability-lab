const $ = (id) => document.getElementById(id);
let latest;

async function request(path, options) {
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

async function post(path, value = {}) {
  try {
    await request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) });
    $('error').hidden = true;
    await refresh();
  } catch (error) {
    $('error').textContent = error.message;
    $('error').hidden = false;
  }
}

function render(state) {
  latest = state;
  $('scenario').value = state.scenario;
  $('scenario').disabled = !!state.trial;
  $('reset').disabled = !!state.trial;
  $('pause').textContent = state.paused ? 'Resume telemetry' : 'Pause telemetry';
  $('freshness').textContent = state.fresh ? 'Telemetry fresh' : 'Telemetry stale — actions blocked';
  $('active').textContent = `Path ${state.route}`;
  for (const id of ['A', 'B']) {
    const m = state.measurements[id];
    $(`path${id}`).classList.toggle('active', state.route === id);
    $(`status${id}`).textContent = m.available ? (state.route === id ? 'ACTIVE' : 'STANDBY') : 'UNAVAILABLE';
    $(`stats${id}`).textContent = `Utilization ${(m.utilization * 100).toFixed(1)}%   ·   Loss ${(m.loss * 100).toFixed(2)}%   ·   RTT ${m.delayMs.toFixed(1)} ms`;
  }
  $('recommendation').textContent = state.recommendation.reason;
  $('apply').disabled = !state.recommendation.eligible;
  $('trial').textContent = state.trial ? `Verifying: ${state.trial.samples.length}/3 samples` : '';
  $('bridge').textContent = state.bridge.enabled
    ? `Bridge: ${state.bridge.state}${state.bridge.error ? ` — ${state.bridge.error}` : ''}`
    : 'Disabled. Start the lab with DI_AGENT_URL and DI_AGENT_NODE_ID to connect.';
  $('insights').disabled = !state.bridge.enabled;
  $('events').replaceChildren(...state.events.map((event) => {
    const li = document.createElement('li');
    const detail = event.observed
      ? ` (before: ${(event.baseline.loss * 100).toFixed(2)}%, ${event.baseline.delayMs.toFixed(1)} ms; after: ${(event.observed.loss * 100).toFixed(2)}%, ${event.observed.delayMs.toFixed(1)} ms)`
      : '';
    li.textContent = `${new Date(event.at).toLocaleTimeString()} — ${event.message}${detail}`;
    return li;
  }));
}

async function refresh() {
  try {
    render(await request('/api/state'));
  } catch (error) {
    $('error').textContent = `Cannot refresh state: ${error.message}`;
    $('error').hidden = false;
  }
}

async function refreshDomains() {
  try {
    const data = await request('/api/domains');
    $('domains').textContent = JSON.stringify(data, null, 2);
  } catch (error) {
    $('domains').textContent = error.message;
  }
}

$('domain-insights').addEventListener('click', async () => {
  try {
    $('domain-data').textContent = JSON.stringify(await request('/api/domain-insights'), null, 2);
  } catch (error) {
    $('domain-data').textContent = error.message;
  }
});
async function refreshDistributed() {
  try {
    const [topology, scenario, observations] = await Promise.all([
      request('/api/domain-topology'), request('/api/domain-scenario'), request('/api/distributed-domains'),
    ]);
    $('domain-topology').textContent = JSON.stringify({ topology, scenario }, null, 2);
    $('domain-scenario').value = scenario.name;
    $('domain-scenario').disabled = false;
    $('distributed-insights').disabled = false;
    $('distributed-domains').textContent = JSON.stringify(observations, null, 2);
  } catch (error) {
    $('domain-topology').textContent = error.message;
    $('domain-scenario').disabled = true;
    $('distributed-insights').disabled = true;
  }
}
$('domain-scenario').addEventListener('change', async (event) => {
  try {
    await request('/api/domain-scenario', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scenario: event.target.value }) });
    await refreshDistributed();
  } catch (error) {
    $('domain-topology').textContent = error.message;
  }
});
$('distributed-insights').addEventListener('click', async () => {
  try {
    $('distributed-data').textContent = JSON.stringify(await request('/api/distributed-insights'), null, 2);
  } catch (error) {
    $('distributed-data').textContent = error.message;
  }
});
$('scenario').addEventListener('change', (event) => post('/api/scenario', { scenario: event.target.value }));
$('pause').addEventListener('click', () => post('/api/pause', { paused: !latest.paused }));
$('apply').addEventListener('click', () => post('/api/apply'));
$('reset').addEventListener('click', () => post('/api/reset'));
$('insights').addEventListener('click', async () => {
  try {
    const result = await request('/api/insights');
    $('agent-data').textContent = JSON.stringify(result, null, 2);
  } catch (error) {
    $('agent-data').textContent = error.message;
  }
});
await refresh();
await refreshDomains();
await refreshDistributed();
setInterval(refresh, 2000);
setInterval(refreshDomains, 5000);
setInterval(refreshDistributed, 5000);
