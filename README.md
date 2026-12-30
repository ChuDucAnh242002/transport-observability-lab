# Transport Observability Lab

A synthetic transport-network demo with three domain services (optical,
microwave and IP), di-agent discovery, Prometheus/Grafana telemetry, and
Azure Foundry investigation. A deterministic workflow automatically starts
a simulated route trial after three degraded samples. Verification keeps
the trial or rolls it back.

This is not Ericsson software, a 5G RAN, or a real network controller. All
measurements, routes and locations are fictional. Agent discoveries are
associations, not proof of cause, and do not determine the route.

The map has two fictional sites: Site 1 has two radio units and Site 2 has
one, each connected through a distributed unit and site gateway to fiber
and microwave backhaul. The three fronthaul and four backhaul links have
separate synthetic telemetry in the domain agents and Grafana. The logical
site interconnects are unmeasured. Each site has its own automatic
switch-and-rollback workflow. Backhaul values represent simulated probes,
including links not selected for routing. The browser requests OpenStreetMap
tiles first and falls back to OpenTopoMap if those tiles fail; both providers
need browser network access. Their attribution appears on the map.

## Service-policy simulation

The dashboard lists an interactive service at Site 1 and an uplink-heavy
service at Site 2, from a fictional radio unit to the core gateway. Their
traversed fronthaul, logical interconnect and active backhaul are shown.
Each has fixed uplink demand and a minimum delivered throughput and maximum
loss; the interactive service also has RTT and jitter limits. A route trial
requires the destination to pass all modeled checks for its site's services
as well as the existing link rules. Each verification sample must also pass
those checks or the trial rolls back. This remains a whole-site route change,
not per-service routing or 5G slicing.
The existing link-degradation thresholds still trigger trials; a service-only
violation does not independently trigger an automatic switch.

The delivered throughput is a **backhaul estimate**, not end-to-end measured
traffic: `min(demand, capacity * (1 - utilization)) * (1 - loss)`. Fiber
capacity is assumed to be 500 Mbit/s; microwave uses its simulated capacity.
Utilization is background load, and demand does not change it. Jitter is an
illustrative proxy of 10% of backhaul RTT, not a packet-jitter measurement.
No shared-service contention or dynamic traffic is modeled. Optical power
below -22 dBm is an uncertain fronthaul risk, not proof of an SLA violation;
an unavailable fronthaul is a violation and cannot be fixed by switching
backhaul. Paused, stale or missing inputs produce unknown checks. Because
fronthaul packet performance and the interconnect are unmeasured, a pass
means only that the modeled checks pass, not that an end-to-end SLA is met.

## Simulated device discovery

The dashboard's **Run discovery** control calls `POST /api/discovery/refresh`;
`GET /api/discovery/snapshot` returns the latest run and its nodes, links,
services, and equipment inventory. The source is a fixed, in-repository
simulation fixture with stable IDs and checked relationships. Results are
explicitly marked `simulated`; MINI-LINK labels and inventory values are
examples, not data from Ericsson equipment. Discovery is in-memory, does not
update the routing topology or telemetry, and never changes a route. A failed
or invalid refresh reports an error while retaining the last successful
snapshot.

## Synthetic link telemetry and history

The existing simulator and collectors update every two seconds; the standard
Prometheus deployment scrapes every two seconds and Grafana displays history.
Scrapes and simulation ticks are independent, so scheduling, failures, or
restarts can repeat or miss samples: this is not a guarantee of capturing
every observation. Prometheus stores scrape-time values, while
`transport_observation_timestamp_seconds` identifies the latest source
observation. The standard deployment retains up to seven days or 1 GB,
whichever limit is reached first; standalone mode does not store history.

For each microwave link, RX and TX power are synthetic dBm values. RX equals
the existing simulated microwave signal; the TX-RX difference in dB is an
illustrative attenuation proxy, not a measured propagation loss or a link
budget. MSE is an illustrative normalized mean-squared error in dB
(`10 * log10(normalized MSE)`); values closer to zero represent greater error.
Modulation is encoded as 2, 4, 6, or 8 bits per symbol (QPSK, 16-QAM, 64-QAM,
or 256-QAM respectively), selected using fictional capacity thresholds rather
than an Ericsson adaptive-modulation model. Capacity is Mbit/s, utilization and
packet loss are fractions, and RTT is milliseconds. All values and ranges are
fictional and should not be used to infer hardware performance.

Unavailable microwave links omit the new RF measurements; paused or stale
observations stop exporting link values after the freshness window. Missing data
is not zero. Historical samples remain historical; always check
`transport_observation_fresh` and the observation timestamp when using them.
New metrics are observational only and do not influence route decisions.

Run `npm run test:prometheus` on a trusted Linux host with Docker and the
locally available `prom/prometheus:v2.54.1` image to test actual scrape history,
fault/recovery and stale samples. It starts an isolated temporary Prometheus
container bound to loopback using host networking and an in-process synthetic
collector with a mock agent, and removes the container and temporary files.
It does not deploy Kubernetes or contact network equipment. The test does not
prove that every two-second source sample is stored.

## Persistent degradation incidents

The simulator monitors each measured optical, microwave and IP link
independently. An incident opens after at least 30 seconds of continuously
observed degradation, using the existing lab thresholds: optical power below
-22 dBm; backhaul loss of at least 2%, delay of at least 50 ms, or utilization
of at least 85%; or microwave capacity below 100 Mbit/s. An unavailable link
is also degraded. These are provisional simulation policies, not vendor
standards or production maintenance thresholds.

Samples must be fresh, valid and no more than six seconds apart. Missing,
invalid, paused or stale telemetry resets pending detection and marks an open
incident unknown; it is not evidence of recovery. Three consecutive distinct
fresh healthy observations resolve an open incident. The dashboard shows the
last degraded evidence, a timeline, and a rule-based explanation with an
explicitly unknown cause. Related simulated metrics can share the same source
and are not independent confirmation. Incident detection does not make route
decisions; the existing routing workflow continues independently.

Incident state and up to 50 recent incidents are in memory. A simulator reset
or process restart clears them; Prometheus keeps metric history separately but
does not persist incident records. The incident evidence is from the shared
simulation sample, not proof that distributed agents or Prometheus are
available.

## Synchronization assurance

Each site has a synthetic local GNSS reference and a network PTP reference.
PTP depends on that site's active backhaul, so an unavailable or degraded path
also affects the PTP estimate. The dashboard shows source availability,
dependency, estimated offset and uncertainty, clock lock/holdover state, and
the timing-sensitive interactive service's 1,000 ns budget, checked as
estimated absolute error plus uncertainty. The values
are deterministic simulation inputs, not GNSS receiver or PTP measurements.
Holdover error and uncertainty grow at modeled rates of 50 ns/s and 25 ns/s.

Automatic source switching starts after three consecutive fresh samples show
the selected reference outside its quality budget. The alternate must pass
three additional fresh verification samples before it is selected. If both
references are available but differ by more than 1,000 ns, the simulator
reports an **uncertain source-disagreement anomaly** and raises the service to
at-risk. It does not infer spoofing, decide which source is faulty, or switch
based on that disagreement alone. These controls do not implement a complete
PTP protocol, clock servo, GNSS receiver, or real timing protection workflow.

## Architecture

```mermaid
flowchart LR
    user([User]) <--> ui[React dashboard]
    ui <--> lab[Simulator and API<br/>automatic route trials and rollback]
    lab <-->|synthetic telemetry and discovery| domains[Optical, microwave and IP services<br/>with di-agent sidecars]
    domains -->|metrics| prometheus[(Prometheus)]
    prometheus --> grafana[Grafana]
    grafana --> user
    lab <-->|on-demand, read-only investigation| foundry[Azure Foundry<br/>advisory only]
```

## Standard setup: distributed Kubernetes lab

The standard deployment includes the dashboard, three di-agent sidecars,
Prometheus and Grafana. The dashboard loads Foundry settings from the
`transport-foundry` Secret; an investigation runs only when you click the
button. Missing credentials leave Foundry unavailable without stopping the lab.

Use a **trusted, disposable Linux cluster**. The local manifests mount node
cgroups and pod logs into the sidecars, and dashboard controls and Grafana
are unauthenticated inside the cluster. They require cgroup v2, readable pod
logs, cluster DNS, and a default StorageClass for a 2 GiB Prometheus PVC.
Never use these manifests with sensitive workloads or expose them publicly.
Review cluster context and permissions before deploying.

### 1. Prepare images and credentials

From this repository, build branch-specific dashboard and agent images. The
agent command assumes a sibling `di-agent` checkout and its configured Go
toolchain:

```sh
docker build -t ghcr.io/chuducanh242002/transport-observability-lab:service-sla-visibility-basemap-20261218 .
AGENT_BUILD_DIR=$(mktemp -d)
(cd ../di-agent/semantic-map/go && CGO_ENABLED=0 go build -o "$AGENT_BUILD_DIR/di-agent" ./cmd/agent)
docker build -f deploy/agent.Dockerfile -t ghcr.io/chuducanh242002/di-agent:service-sla-visibility-20261218 "$AGENT_BUILD_DIR"
rm "$AGENT_BUILD_DIR/di-agent"
rmdir "$AGENT_BUILD_DIR"
docker login ghcr.io
docker push ghcr.io/chuducanh242002/transport-observability-lab:service-sla-visibility-basemap-20261218
docker push ghcr.io/chuducanh242002/di-agent:service-sla-visibility-20261218
```

The distributed manifests use these immutable, branch-specific GHCR tags and
`IfNotPresent`, so publish each new tag before deploying it. The private app
package requires a Kubernetes pull Secret. Prefer a separate PAT with only
`read:packages` for this Secret; do not reuse the image-push credential.
Create the namespace and secret before applying the full manifest:

```sh
kubectl create namespace transport-distributed-demo
PULL_CONFIG=$(mktemp -d)
DOCKER_CONFIG="$PULL_CONFIG" docker login ghcr.io --username YOUR_GITHUB_USERNAME
kubectl -n transport-distributed-demo create secret generic ghcr-pull \
  --from-file=.dockerconfigjson="$PULL_CONFIG/config.json" \
  --type=kubernetes.io/dockerconfigjson
rm "$PULL_CONFIG/config.json"
rmdir "$PULL_CONFIG"
unset PULL_CONFIG
```

`docker login` prompts for the PAT; do not put it in shell history or a
command argument. If you use another registry, update the image references in
`deploy/distributed.yaml` and create the matching pull Secret first.

Create a **private file outside the repository** containing these three
environment variables, with your own values:

```text
AZURE_FOUNDRY_ENDPOINT=https://YOUR-RESOURCE.openai.azure.com
AZURE_FOUNDRY_DEPLOYMENT=YOUR-DEPLOYMENT
AZURE_FOUNDRY_API_KEY=YOUR-KEY
```

Use a tool-capable Azure deployment. Restrict access to the file and Kubernetes
Secret; never commit them. API calls may incur cost.

```sh
kubectl config current-context
kubectl get nodes
kubectl get namespaces
# Create the optional Foundry Secret only if you intend to use Foundry:
kubectl -n transport-distributed-demo create secret generic transport-foundry \
  --from-env-file=/secure/path/foundry.env
```

If the namespace or Secret already exists, inspect it and use your approved
secret-management procedure rather than overwriting it. Updating the Secret
requires an approved dashboard rollout to load new environment variables.

### 2. Deploy and open

```sh
kubectl apply -k deploy
kubectl -n transport-distributed-demo wait --for=condition=available deployment --all --timeout=180s
kubectl -n transport-distributed-demo get pods,pvc
kubectl -n transport-distributed-demo port-forward svc/dashboard 8787:8787
```

In another terminal:

```sh
kubectl -n transport-distributed-demo port-forward svc/transport-grafana 3000:3000
```

Open the [dashboard](http://127.0.0.1:8787) and
[Grafana](http://127.0.0.1:3000/d/transport-lab/transport-telemetry).
To inspect an agent console, forward one sidecar at a time:

```sh
kubectl -n transport-distributed-demo port-forward deployment/domain-microwave 8081:8080
```

Open <http://127.0.0.1:8081/ui/>. Replace `domain-microwave` with
`domain-optical` or `domain-ip` for the other agents. Keep port-forwards on
loopback: the agent's direct API can mutate its map.

If the Secret is missing or incomplete, the dashboard reports Foundry as
unavailable; create or fix it and roll out the dashboard with approval.
Malformed endpoints fail startup explicitly. The dashboard and agents hold
state in memory; replacing their pods resets it. Prometheus stores up to seven
days or 1 GB of blocks on its 2 GiB PVC. Deleting the PVC or namespace may
delete stored history.

## Try the workflow

1. Select either site's **Fiber backhaul** on the map or using its button,
   then choose **Degrade**. After three fresh degraded samples, the workflow
   automatically switches if the microwave backhaul is healthy, better on
   both loss and delay, and meets the site's modeled service checks.
2. Three fresh measurements verify the simulated switch. Review the
   measurements and agent evidence, or click **Investigate with Azure Foundry**
   for an advisory explanation.
3. Restoring fiber alone does not switch back. Degrading the active microwave
   can trigger a switch to healthy fiber. To demonstrate rollback at Site 1,
   reset and start the advanced rollback demonstration.

   In **Timing references and clock state**, choose a site's **Degrade** or
   **Make unavailable** control for GNSS. The interactive service becomes at-risk
   while the workflow collects three samples and verifies PTP; the backhaul can
   remain healthy throughout. Restore GNSS to leave PTP selected, or reset the
   simulation. Use **Simulate disagreement** to see an uncertain timing anomaly
   and service risk while transport links remain healthy; **Restore agreement**
   clears the injected anomaly. Making both references unavailable demonstrates
   holdover and its growing estimated error and uncertainty. Timing controls are
   disabled while telemetry is paused, a route trial is active, or source
   verification is in progress.

Select any measured link and choose **Degrade**, **Make unavailable**, or
**Restore**. Multiple link faults can coexist. Logical interconnects have no
modeled telemetry or fault controls. Link conditions cannot be changed during
verification or while telemetry is paused; reset before leaving the advanced
rollback demonstration. For an unavailable backhaul, the simulator uses 100%
loss and a 200 ms timeout for routing comparisons, not measured RTT.

Foundry receives bounded synthetic evidence and filtered candidate summaries,
not raw agent state. Its tools are read-only; it cannot approve or change a
route. Domain-agent candidates can include either site and may be historical;
they are not used to make the switching decision. Foundry may be wrong.
No Azure call occurs until the button is clicked.
The map uses OpenStreetMap tiles, so the browser contacts the tile provider.

## Oracle public demo

The Oracle overlay in `deploy-oke/` uses private GHCR images, no host mounts,
loopback-only agent ingestion, read-only public agent proxies and temporary
Prometheus storage. Agent review runs at `rules` level; relief is disabled.
Prometheus history is lost when its pod is replaced.

The existing public demo requires no login. **Anyone can change the shared
simulator**, including fault controls and scenarios; never use real or sensitive
data. Public agent mutation and public Azure investigation requests are
blocked. The original workshop URLs and LoadBalancer must remain unchanged.

| Interface | URL |
| --- | --- |
| Dashboard | <https://79.76.63.179:9445/> |
| Grafana | <https://79.76.63.179:9446/d/transport-lab/transport-telemetry> |
| Optical agent | <https://79.76.63.179:9447/ui/> |
| Microwave agent | <https://79.76.63.179:9448/ui/> |
| IP agent | <https://79.76.63.179:9449/ui/> |

The Oracle overlay pins the published two-site automatic-routing image.
For future releases, build an AMD64 image and publish it before updating the
app digest in `deploy-oke/kustomization.yaml` to the published digest. Use a
scoped GitHub Packages token for publishing and the existing namespace-scoped
`ghcr-pull` Secret for pulling. The Foundry defaults also require an Oracle
namespace Secret. Neither change is automatically applied to a running cluster.

```sh
docker build --platform linux/amd64 \
  -t ghcr.io/chuducanh242002/transport-observability-lab:auto-routing-20261208 .
docker push ghcr.io/chuducanh242002/transport-observability-lab:auto-routing-20261208
```

For the existing Oracle installation, apply only the transport overlay and its
dashboard route after reviewing the diff:

```sh
kubectl --context=context-di-agent-workshop-cchm77ryxua apply -k deploy-oke
kubectl --context=context-di-agent-workshop-cchm77ryxua apply -f deploy-oke/public-dashboard-route.yaml
```

The route is separate because it belongs to `workshop-gateway`, not the lab
namespace. It permits public link controls but not Azure investigation.
It preserves the existing entry point and TLS Secret; no gateway restart,
LoadBalancer, firewall or URL change is required.

After securely provisioning `transport-foundry` in
`transport-observability-lab` and rolling out the updated image with approval,
use a private port-forward to investigate:

```sh
kubectl --context=context-di-agent-workshop-cchm77ryxua \
  -n transport-observability-lab port-forward svc/dashboard 8787:8787
```

Open <http://127.0.0.1:8787> and use the AI button there. The public dashboard
shows the private-access instruction instead. Do not expose the port-forward.
Changes to secrets, deployments or the shared gateway require approval; a
dashboard rollout resets its in-memory state. Do not apply the workshop
public-demo overlay, which also changes other applications.

## Standalone and packet experiments

For the standalone simulator, run `npm ci`, `npm run build`, then `npm start`,
and open <http://127.0.0.1:8787>. It does not start the distributed agents or
monitoring. Foundry uses the same three environment variables if configured.
This unauthenticated mode binds to loopback by default.

The separate `network-lab/` Containerlab experiment sends real ICMP probes
between isolated containers and changes a route **only inside that lab**. It
does not feed the dashboard automatically. Read `network-lab/experiment.mjs`
and `network-lab/transport.clab.yml` before deploying it; it needs Docker,
Containerlab, Linux netem and permission to create network namespaces.

Run `npm run network-lab:integration` on a trusted Linux host with Docker and
Containerlab installed to execute the real-network integration test. It deploys
the repository's isolated topology, probes the same core destination through
both paths, and checks healthy, failover, and rollback scenarios using
controlled `tc netem` delay and packet loss. It verifies the route and probes
again after every scenario to confirm injected faults are removed and Path A
is restored; Containerlab then destroys the topology. The command refuses to
start if its expected site container already exists. This test is intentionally
separate from `npm test`, creates network namespaces, and requires appropriate
permissions. It uses actual packets and measurements in a synthetic lab, not
production network data or customer equipment.

### Multi-vendor BGP interoperability experiment

The separate `network-lab/multivendor/` scenario is designed to run Nokia SR
Linux 24.10.1 and Arista cEOS 4.32.0F in Containerlab. It checks BGP peer
state on both nodes, reciprocal BGP routes, and loopback ICMP probes before,
during and after a data-link outage. A low-priority cEOS discard route keeps
fault-phase probes from escaping through the management default route. A
successful run prints the image IDs, Containerlab version and phase evidence.

On a trusted, disposable Linux host, install Docker and Containerlab with
network-namespace permissions. Obtain the SR Linux image and the cEOS archive
under their respective vendor terms; cEOS requires an Arista account. Import
the cEOS archive locally as `ceos:4.32.0F` and make
`ghcr.io/nokia/srlinux:24.10.1` available locally. See the Containerlab
[SR Linux](https://containerlab.dev/manual/kinds/srl/) and
[cEOS](https://containerlab.dev/manual/kinds/ceos/) documentation.

```sh
npm run network-lab:multivendor
```

The runner refuses missing images, uses a unique disposable topology and
management network, and attempts to destroy its lab even after a failure.
If cleanup fails it reports the retained topology path for manual recovery.
The images are not distributed by this repository. Vendor management services
may use default credentials; do not expose this lab to untrusted networks.
This is an experimental scenario, not yet validated with the vendor images in
this environment. Passing would establish only the tested virtual-image BGP and
ICMP behavior, not physical-device, production, or Ericsson interoperability.
It is separate from the dashboard, the eight synthetic scenario profiles, and
the default Jenkins pipeline.

### Robot Framework acceptance cases

This case exercises the running dashboard API and its automatic workflow. It
degrades the active fiber path, checks that the route stays on A while three
fresh degraded samples are collected, then verifies that the healthy microwave
backup is selected and retained only after three passing verification samples.
It also checks the interactive service's modeled policy and leaves the server
isolated to the test process.

The second case replays the synthetic interactive-service blocked-backup
fixture in a test-only dashboard server. It checks that a link-healthy backup
with RTT above the service's 30 ms limit is rejected, and that no route trial
starts even after two further fresh samples. This fixture is injected into the
simulator because the normal dashboard controls cannot set that RTT directly.

The third case replays an uplink-service fixture in which backup capacity drops
during verification and then recovers. It checks that the failed sample causes
rollback after three verification samples and that the recovered backup does
not trigger an immediate retry while the original path remains degraded.

The discovery acceptance case runs the simulated refresh against the local
dashboard API, checks object relationships and stable IDs on a repeated run,
and verifies that routing state is unchanged.

The persistent-degradation acceptance case waits for a real 30-second
simulated optical fault, checks the advisory evidence and unchanged route,
then verifies recovery after three healthy samples.

After installing the Node dependencies, run:

```sh
npm run build
python3 -m venv .venv-robot
. .venv-robot/bin/activate
python -m pip install -r robot/requirements.txt
python -m robot --outputdir .robot-results robot
```

The test uses the local simulator and synthetic data; it does not deploy the
distributed Kubernetes lab or contact real network equipment.

### Jenkins pipeline

The repository's `Jenkinsfile` runs `npm ci`, the build and Node.js tests, and
the Robot acceptance cases sequentially. Jenkins archives Robot's `output.xml`,
`log.html`, and `report.html` when available, including after a failing test.
Builds of the same job do not run concurrently, and time out after 30 minutes.

Create a Pipeline job using **Pipeline script from SCM** and select this
repository and the branch containing the `Jenkinsfile`. The Jenkins worker needs
Git, Node.js 22.19 or newer, npm, Python 3 with `venv` and pip, and access to
the configured package registries. The pipeline targets the `cashflow-agent`
node by its Jenkins label; change that label for a different Jenkins setup.
The first run installs the declared Node and
Robot dependencies in its workspace. No Kubernetes cluster or Foundry
credentials are required. Run only trusted changes on this worker; do not make
privileged agents or credentials available to untrusted pull requests.

The Robot cases still use their own local simulator. Kubernetes and packet-lab
tests are separate, resource-intensive workflows and are not run by this
pipeline.

### Jenkins integration pipeline

`Jenkinsfile.integration` is a separate, manually triggered pipeline. It
installs the locked Node dependencies, then runs the 30-run scenario
repeatability baseline, the disposable kind configuration-failure/recovery
scenario, and the existing Containerlab packet experiment. Failures in one
check mark that stage and the build failed without preventing the other checks
from running; an abort or timeout stops the build. If preparation fails, later
stages are skipped. Missing prerequisites fail the affected stage, not a
success-shaped skip.

Create a separate **Pipeline script from SCM** job, select the branch
containing `Jenkinsfile.integration`, and set the script path to that file.
No schedule is configured. The pipeline requires a dedicated trusted Linux
worker labeled `transport-integration` with Git, Bash, Node.js 22.19 or newer,
npm, Docker, kind, kubectl and Containerlab. Docker and Containerlab require
permissions to create containers and network namespaces. Before running,
make these images available on the worker:

- `ghcr.io/chuducanh242002/di-agent:service-sla-visibility-20261218`
- `transport-observability-lab:network` (built from `network-lab/Dockerfile`)
- `kindest/node:v1.36.1` (used by kind)

The worker also needs access to the Node package registry and the base images
required by the cloud-state Docker build. Run only trusted repository changes:
Docker and namespace access are privileged, and this job must not run
untrusted pull requests or use production clusters or credentials. The cloud
test creates its own kind cluster and kubeconfig. The packet lab uses fixed
container and network names and refuses an existing lab directory or management
network; run it only on a dedicated host with no other packet lab using those
names or its configured subnet.

Jenkins archives per-stage logs and the cloud-state JSON report when produced,
including on failure. Each build uses a fresh evidence directory; the last ten
builds are retained by the job. The cloud-state report may be absent if failure
occurs before the runner writes it. An interrupted or forcibly terminated build
can leave test resources behind, so inspect the build log and dedicated worker
before retrying. This job does not run the experimental multi-vendor scenario.

### Shared library example

`vars/transportNodeChecks.groovy` defines a reusable `transportNodeChecks()`
step that installs the Node dependencies and runs `npm test`.
`Jenkinsfile.shared-library` demonstrates it in a separate Pipeline job; it
does not replace the main `Jenkinsfile` or run the Robot acceptance cases.

Create a second Pipeline job using **Pipeline script from SCM**, select this
repository and the `test/robot-healthy-backup-path` branch, and set the script
path to `Jenkinsfile.shared-library`. The pipeline loads `transport-ci` at
runtime directly from the same Git repository and branch using Jenkins'
`library` step and Git SCM plugin, without changing global library settings.
If you use a different repository or branch, update the library identifier and
remote in the example as well as the job's SCM configuration.

This example uses a mutable branch for learning: its library revision can
change independently of the checked-out application revision. For a stable
shared pipeline, review changes and use a controlled library version.
The library is sandboxed but can run shell commands as the Jenkins worker, so
use only trusted repository changes and protect access to that worker.

## Development

Run `npm test` for the TypeScript build and Node.js tests. Main directories:
`src/` (server and simulation), `frontend/` (UI), `deploy/` (standard
Kubernetes stack), `deploy-oke/` (Oracle overlay), and `test/`.

### Concurrency, load and soak

`npm run test:concurrency` runs the focused concurrency tests; `npm test`
includes them. They issue overlapping HTTP requests during simultaneous site
faults and verify that reads cannot advance sample counts, controls are rejected
during trials, and both sites complete independently. Another test delays
agent publication while calling the collector concurrently and checks that the
same sample is not republished.

The following opt-in commands run real-time experiments on loopback only:

```sh
npm run test:load                         # 1, 5, 10, 25 requests/s; 5 minutes per stage
npm run test:soak                         # 5 requests/s for 1 hour
npm run test:soak -- --seconds=28800      # 8 hours
npm run test:load -- --seconds=20 --rates=1  # short smoke test, not a capacity result
```

The load runner tests `/api/state` and `/api/distributed-domains` separately at
each rate; the defaults take about 40 minutes. Soak uses the distributed
endpoint and repeats a simulated failover and reset roughly every five minutes.
`--seconds` is the duration of **each** stage (20–28,800); `--rates` is a
comma-separated list of integer requests/second (1–100), or one rate for soak.
For soak, `--cycle-seconds` changes the interval between fault cycles (20–3,600
seconds; default 300). Run on a trusted host and avoid other load when comparing
results.

The runner starts an isolated dashboard and three collectors in the same Node
process. They use actual loopback HTTP and real elapsed time, but the network
telemetry is synthetic and agent publication goes to an **in-process mock**:
there is no real di-agent, Prometheus, Kubernetes deployment, browser, or
Containerlab network in these tests. The workload generator and collectors share
the measured process, so CPU and RSS include the generator. Results describe
this setup, not production capacity or real network throughput.

Each stage prints a JSON report with scheduled, sent, missed and successful
requests; errors; p95 response latency rounded up to milliseconds; sampled
telemetry freshness; completed fault cycles; mock publication count; CPU; and
RSS samples at approximately one-minute intervals. It fails on missed requests,
errors, stale telemetry, missing publications, incorrect failover/recovery,
or p95 above the **provisional** 1,000 ms threshold. The threshold is a lab
smoke target, not a measured SLO. RSS is reported for trend review, not
automatically judged as a memory leak. A short run validates the harness only;
it is not evidence that the one-hour or eight-hour soak passed.

The versioned scenario catalog in `test/fixtures/scenario-catalog.json` defines
eight required customer-like scenario slots across the interactive and
uplink-heavy services. All eight have executable data packs covering a
capacity-constrained busy-hour backup, baselines for both services, and
successful failovers for both services, plus an interactive backup rejected for
excessive RTT and an uplink trial rolled back after a temporary capacity drop.
The latter checks that recovering capacity does not erase a failed verification
sample or trigger an immediate retry. The interactive busy-hour profile crosses
the service loss and RTT limits before recovering, without crossing link-level
degradation thresholds: service-only violations do not trigger route changes.
The dashboard tests load implemented cases from the catalog, validate
fixture-to-scenario traceability, and report
passing scenario coverage after executing all implemented cases, listing passing,
failed and planned IDs separately. A scenario counts only after all of its
assertions pass; a failed scenario lowers coverage and fails the command.
The catalog records synthetic data lineage and a SHA-256 checksum for each
fixture. Domain-review records require a reviewer, date, evidence reference and
the exact reviewed fixture checksum; changing a reviewed fixture invalidates
that review until it is recorded again. Review procedure and criteria are in
[`test/fixtures/README.md`](test/fixtures/README.md). Run `npm run scenario:coverage` for
the focused report; `npm test` includes the same tests. Each pack supplies
time-varying path samples and expected route, workflow and per-sample service
outcomes. Passing all eight means 100% of this catalog, not all possible network
conditions or customer realism. Inputs are fictional synthetic fixtures, not
customer data or production imports; all eight are currently marked not reviewed.
A separate scenario tests
an opt-in Foundry investigation returning a mocked HTTP 503; it does not contact
Azure. Estimated throughput is a modeled backhaul value, not a measured
end-to-end SLA.

### Failover and rollback decision correctness

`npm run scenario:coverage` also reports decision correctness independently of
scenario coverage. Each fixture specifies the expected route, workflow state
and verification-sample count at every input sample. The catalog groups cases
as remain (3), block (2), switch-and-retain (2), and switch-and-rollback (1).
Correctness is cases matching the complete decision trace divided by evaluated
cases, both overall and per category. A case with an observed decision mismatch
is incorrect even if it aborts early; incomplete cases without a known mismatch
are listed as not evaluated, never counted as correct. Planned cases remain
outside the correctness denominator but inside the scenario coverage denominator.
Other assertions, such as service outcomes, can fail scenario coverage even when
the decision trace is correct.

The test basis is the lab policy: collect three fresh degraded samples before an
eligible switch, then verify three distinct post-switch samples before keeping
or rolling back the trial. A failed service check in any verification sample
requires rollback even if the backup recovers. Per-sample counts refer to the
active trial, or to the recorded completed trial after keep/rollback. The tests
also check that an active trial uses distinct post-switch timestamps.

The report counts cases affected by premature switches, unnecessary switches,
premature retentions, unsafe retained trials, missed eligible switches and
missed rollbacks. Counts are per case, not per repeated observation; one case
may have multiple error types. The acceptance target is 100% decision correctness,
no unevaluated cases and zero decision errors within this synthetic catalog.
These results do not estimate a production failure probability.

For Ericsson-focused quality engineering planning and requirement-to-test
traceability, see
[`docs/requirements-traceability-matrix.md`](docs/requirements-traceability-matrix.md).

### AI-assisted QA proposal

An assistant-generated stale-telemetry verification case and its controlled
mutation check are documented in [`qa-assistant/README.md`](qa-assistant/README.md).
The proposed test is outside the regular suite and awaits human review; it is
not domain-validated.

### Repeatability and observed flaky-test rate

Run `npm run scenario:repeatability` on Linux/macOS for a sequential baseline:
30 executions per implemented catalog scenario (240 with the current eight).
The command selects only catalog validation, metric checks and scenario
executions; ordinary `npm test` and `npm run scenario:coverage` still run each
scenario once. Every repetition loads the same fixture into a fresh simulator
and HTTP server with a controlled clock, then waits for server cleanup before
the next run. It does not use a shared cluster or call Azure.

The report includes pass counts, the first failure run and the first divergent
trace run per scenario. Node's test output retains each failing run's assertion
details. All 30 runs are scheduled regardless of previous outcomes; failures
are not retried until successful or removed from the results.

- Observed flaky-scenario rate: scenarios with both passing and failing runs
  divided by scenarios repeated. Consistently failing cases are not flaky.
- Execution failure rate: failed executions divided by total executions.
- Behavioral repeatability: scenarios with identical complete decision traces
  in every run divided by scenarios repeated. Traces contain route, workflow,
  active-trial state, verification count and service status, excluding ports and
  wall-clock durations. Incomplete traces never qualify as repeatable.

Pass/fail stability and trace stability are independent: a consistently failing
case can still have identical complete traces, and passing runs can diverge.
The command fails on any failed execution or non-repeatable scenario. The
baseline target is zero observed flaky cases, zero failed executions and
identical traces for all eight scenarios. Thirty repeats provide a finite
sample, not proof that flakiness is impossible or a test of concurrency/load.

### Controlled Kubernetes configuration-state validation

Run `npm run scenario:cloud-state -- /absolute/path/cloud-state-evidence.json`
to execute an isolated integration scenario. The optional JSON output path must
not already exist. Prerequisites are Docker, kind, kubectl, and a locally
available agent image:
`ghcr.io/chuducanh242002/di-agent:service-sla-visibility-20261218`.
The existing image-building instructions above describe how to build that
agent image. The test uses `kindest/node:v1.36.1` and builds a temporary,
backend-only application image with `deploy/cloud-state.Dockerfile`.

The runner creates a uniquely named disposable kind cluster with its own
temporary kubeconfig. It does not use or change the current Kubernetes context,
deploy the standard manifests, read production Secrets, mount host files into
workload pods, expose public endpoints, or call Azure. The workloads are a
synthetic dashboard producer and an IP collector with a real di-agent sidecar.
It validates:

1. **Healthy:** ConfigMap-selected `http://127.0.0.1:8080` permits publication;
   the observation is fresh, publication reports success, and the real agent
   contains ingested fiber-link properties.
2. **Fault:** Change the ConfigMap to unused loopback port `18080` and roll out
   the collector. Observations remain fresh, publication reports an explicit
   failure, and the fresh agent sidecar has no ingested fiber-link properties.
3. **Recovered:** Restore the original ConfigMap value and roll out again.
   Fresh telemetry and agent publication recover in a new pod.

Each phase verifies the URL actually loaded by the collector, not just the
ConfigMap value. The report records configuration resource versions, Deployment
revisions, pod identities, observation timestamps, metrics, agent state and the
overall verdict, including failed phase evidence when available. Cleanup of the
cluster, temporary application image and kubeconfig is attempted on all exit
paths; cleanup errors also fail the command. This scenario uses pod replacement:
in-memory status and agent data reset between phases; it does not demonstrate
hot reload or preservation of agent history across restarts.

The collector now accepts optional `DI_AGENT_URL`, defaulting to the existing
`http://127.0.0.1:8080`. The existing HTTP-loopback-only validation is retained.
The eight-profile transport coverage denominator is unchanged. This cloud test
demonstrates controlled configuration failure/recovery, not a long-term
publication success percentage, production availability, or customer validation.
