import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const root = fileURLToPath(new URL('../', import.meta.url));
const namespace = 'transport-cloud-state';
const agentImage = 'ghcr.io/chuducanh242002/di-agent:service-sla-visibility-20261218';
const nodeImage = 'kindest/node:v1.36.1';
const goodURL = 'http://127.0.0.1:8080';
const badURL = 'http://127.0.0.1:18080';

export function cloudStateResources(image) {
  const securityContext = {
    allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] },
    seccompProfile: { type: 'RuntimeDefault' },
  };
  const deployment = (name, containers, volumes = []) => ({
    apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name, namespace },
    spec: {
      replicas: 1, strategy: { type: 'Recreate' },
      selector: { matchLabels: { app: name } },
      template: {
        metadata: { labels: { app: name }, annotations: { 'transport-lab/config-revision': 'healthy' } },
        spec: { automountServiceAccountToken: false, containers, volumes },
      },
    },
  });
  const container = (name, containerImage, command, port, path) => ({
    name, image: containerImage, imagePullPolicy: 'Never', ...(command ? { command } : {}),
    securityContext,
    resources: { requests: { cpu: '20m', memory: '48Mi' }, limits: { cpu: '250m', memory: '256Mi' } },
    readinessProbe: { httpGet: { path, port }, periodSeconds: 2 },
  });
  const agent = container('di-agent', agentImage, null, 8080, '/healthz');
  agent.readinessProbe = {
    exec: { command: ['wget', '-q', '-O', '/dev/null', 'http://127.0.0.1:8080/healthz'] },
    periodSeconds: 2,
  };
  agent.args = ['-config', '/etc/di-agent/agent.yaml'];
  agent.volumeMounts = [{ name: 'agent-config', mountPath: '/etc/di-agent', readOnly: true }];
  const telemetry = container('telemetry', image, ['node', 'src/distributed-service.mjs'], 9091, '/healthz');
  telemetry.env = [
    { name: 'DOMAIN', value: 'ip' },
    { name: 'NODE_NAME', value: 'cloud-state-node' },
    { name: 'POD_UID', valueFrom: { fieldRef: { fieldPath: 'metadata.uid' } } },
    { name: 'DI_AGENT_URL', valueFrom: { configMapKeyRef: { name: 'collector-config', key: 'DI_AGENT_URL' } } },
  ];
  const dashboard = container('dashboard', image, ['node', 'src/server.mjs'], 8787, '/api/state');
  dashboard.env = [{ name: 'LAB_BIND', value: 'cluster' }, { name: 'DISTRIBUTED_DOMAINS', value: '1' }];
  return {
    apiVersion: 'v1', kind: 'List', items: [
      { apiVersion: 'v1', kind: 'Namespace', metadata: { name: namespace } },
      {
        apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'collector-config', namespace },
        data: { DI_AGENT_URL: goodURL },
      },
      {
        apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'agent-config', namespace },
        data: { 'agent.yaml': [
          'node:', '  addr: "127.0.0.1:8080"', '  id: cloud-state-node', '  ui: false',
          'sources:', '  interval: 2s', '  collectors: []', 'facts: []',
          'persist:', '  file: ""', 'loops:', '  relief:', '    enabled: false',
          '  review:', '    level: rules', '',
        ].join('\n') },
      },
      deployment('dashboard', [dashboard]),
      {
        apiVersion: 'v1', kind: 'Service', metadata: { name: 'dashboard', namespace },
        spec: { selector: { app: 'dashboard' }, ports: [{ port: 8787, targetPort: 8787 }] },
      },
      deployment('domain-ip', [telemetry, agent], [{ name: 'agent-config', configMap: { name: 'agent-config' } }]),
    ],
  };
}

export function verifyCloudState(phase, evidence) {
  const { observation, metrics, agentState, configuredURL, actualURL } = evidence;
  assert.ok(['healthy', 'fault', 'recovered'].includes(phase), 'unknown cloud-state phase');
  const expectedURL = phase === 'fault' ? badURL : goodURL;
  assert.equal(configuredURL, expectedURL);
  assert.equal(actualURL, expectedURL, 'the running collector must load the selected configuration');
  assert.ok(observation.current, 'collector must have real observations from the synthetic producer');
  assert.match(metrics, /^transport_observation_fresh\{[^\n]+\} 1$/m);
  const published = agentState.properties.filter((property) => property.subject === 'link:fiber-backhaul').length;
  if (phase === 'fault') {
    assert.equal(observation.status.state, 'error');
    assert.ok(observation.status.error, 'publication failure must have an explicit error');
    assert.match(metrics, /^transport_agent_publish_success\{[^\n]+\} 0$/m);
    assert.equal(published, 0, 'faulted collector must not fall back to the healthy agent endpoint');
  } else {
    assert.equal(observation.status.state, 'connected');
    assert.equal(observation.status.error, null);
    assert.ok(Number.isFinite(observation.status.lastSuccess));
    assert.match(metrics, /^transport_agent_publish_success\{[^\n]+\} 1$/m);
    assert.ok(published > 0, 'the real agent must contain published link properties');
  }
}

function run(command, args, input) {
  return execFileSync(command, args, {
    cwd: root, encoding: 'utf8', input, timeout: 240000, maxBuffer: 4 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

async function main() {
  assert.ok(process.argv.length <= 3, 'Usage: node scripts/cloud-state.mjs [report.json]');
  const output = process.argv[2] ? resolve(process.argv[2]) : null;
  const id = randomUUID().slice(0, 8);
  const cluster = `transport-cloud-${id}`;
  const image = `transport-cloud-state:${id}`;
  const directory = await mkdtemp(join(tmpdir(), 'transport-cloud-state-'));
  const kubeconfig = join(directory, 'kubeconfig');
  const kubectl = (...args) => run('kubectl', ['--kubeconfig', kubeconfig, '--context', `kind-${cluster}`, ...args]);
  const scoped = (...args) => kubectl('-n', namespace, ...args);
  const report = { scenario: 'collector-configuration-failure-recovery', cluster, namespace, phases: [] };
  const errors = [];
  const cleanupErrors = [];
  let clusterStarted = false;
  let imageBuilt = false;
  try {
    run('docker', ['image', 'inspect', agentImage]);
    console.log('Building a test-only backend image; existing cluster contexts will not be used.');
    run('docker', ['build', '-f', 'deploy/cloud-state.Dockerfile', '-t', image, '.']);
    imageBuilt = true;
    report.images = {
      application: JSON.parse(run('docker', ['image', 'inspect', image]))[0].Id,
      agent: JSON.parse(run('docker', ['image', 'inspect', agentImage]))[0].Id,
      kubernetes: nodeImage,
    };
    clusterStarted = true;
    run('kind', ['create', 'cluster', '--name', cluster, '--image', nodeImage, '--kubeconfig', kubeconfig, '--wait', '120s']);
    run('kind', ['load', 'docker-image', image, agentImage, '--name', cluster]);
    run('kubectl', ['--kubeconfig', kubeconfig, '--context', `kind-${cluster}`, 'apply', '-f', '-'],
      JSON.stringify(cloudStateResources(image)));
    scoped('rollout', 'status', 'deployment/dashboard', '--timeout=120s');

    for (const phase of ['healthy', 'fault', 'recovered']) {
      console.log(`Checking cloud configuration state: ${phase}`);
      if (phase !== 'healthy') {
        scoped('patch', 'configmap', 'collector-config', '--type=merge', '-p',
          JSON.stringify({ data: { DI_AGENT_URL: phase === 'fault' ? badURL : goodURL } }));
        scoped('patch', 'deployment', 'domain-ip', '--type=merge', '-p', JSON.stringify({
          spec: { template: { metadata: { annotations: { 'transport-lab/config-revision': phase } } } },
        }));
      }
      scoped('rollout', 'status', 'deployment/domain-ip', '--timeout=120s');
      const config = JSON.parse(scoped('get', 'configmap', 'collector-config', '-o', 'json'));
      const deadline = Date.now() + 45000;
      let evidence;
      do {
        const snapshot = JSON.parse(scoped('exec', 'deployment/domain-ip', '-c', 'telemetry', '--',
          'node', '--input-type=module', '-e', [
            'const read = async (url, json) => {',
            '  const r = await fetch(url, { signal: AbortSignal.timeout(3000) });',
            '  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);',
            '  return json ? r.json() : r.text();',
            '};',
            'const [observation, metrics, agentState] = await Promise.all([',
            '  read("http://127.0.0.1:9091/observation", true),',
            '  read("http://127.0.0.1:9091/metrics", false),',
            '  read("http://127.0.0.1:8080/state", true),',
            ']);',
            'console.log(JSON.stringify({ observation, metrics, agentState, actualURL: process.env.DI_AGENT_URL }));',
          ].join('\n')));
        evidence = { ...snapshot, configuredURL: config.data.DI_AGENT_URL };
        if (snapshot.observation.status.state === (phase === 'fault' ? 'error' : 'connected')) break;
        await sleep(1000);
      } while (Date.now() < deadline);
      const previous = report.phases.at(-1);
      const deployment = JSON.parse(scoped('get', 'deployment', 'domain-ip', '-o', 'json'));
      const phaseReport = {
        phase, verdict: 'failed', checkedAt: new Date().toISOString(),
        configuration: { resourceVersion: config.metadata.resourceVersion, ...config.data },
        deploymentRevision: deployment.metadata.annotations['deployment.kubernetes.io/revision'],
        ...evidence,
      };
      report.phases.push(phaseReport);
      verifyCloudState(phase, evidence);
      if (previous) {
        assert.notEqual(evidence.observation.current.pod, previous.observation.current.pod,
          'configuration changes must produce a new collector pod');
        assert.ok(evidence.observation.current.at > previous.observation.current.at);
      }
      phaseReport.verdict = 'passed';
    }
  } catch (error) {
    errors.push(error);
  } finally {
    try {
      if (clusterStarted) {
        console.log('Removing the disposable test cluster.');
        run('kind', ['delete', 'cluster', '--name', cluster, '--kubeconfig', kubeconfig]);
      }
    } catch (error) {
      cleanupErrors.push(new Error('Failed to remove disposable kind cluster', { cause: error }));
    }
    try {
      if (imageBuilt) run('docker', ['image', 'rm', image]);
    } catch (error) {
      cleanupErrors.push(new Error('Failed to remove temporary application image', { cause: error }));
    }
    try {
      await rm(directory, { recursive: true, force: true });
    } catch (error) {
      cleanupErrors.push(new Error('Failed to remove temporary kubeconfig directory', { cause: error }));
    }
  }
  errors.push(...cleanupErrors);
  report.verdict = errors.length ? 'failed' : 'passed';
  report.cleanedUp = cleanupErrors.length === 0;
  if (errors.length) report.errors = errors.map((error) => error.message);
  if (output) await writeFile(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  if (errors.length) throw new AggregateError(errors, 'Cloud-state scenario failed; review phase evidence and cleanup errors');
  console.log('Cloud-state scenario: 3/3 phases passed; disposable cluster removed.');
  if (output) console.log(`Evidence report: ${output}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => { console.error(error); process.exitCode = 1; });
}
