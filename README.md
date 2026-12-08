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
including links not selected for routing.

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

From this repository, build the dashboard and the agent. The agent command
assumes a sibling `di-agent` checkout and its configured Go toolchain:

```sh
docker build -t transport-observability-lab:auto-routing-20261208 .
AGENT_BUILD_DIR=$(mktemp -d)
(cd ../di-agent/semantic-map/go && CGO_ENABLED=0 go build -o "$AGENT_BUILD_DIR/di-agent" ./cmd/agent)
docker build -f deploy/agent.Dockerfile -t transport-lab-agent:dev "$AGENT_BUILD_DIR"
rm "$AGENT_BUILD_DIR/di-agent"
rmdir "$AGENT_BUILD_DIR"
```

Make both images available to every eligible worker, for example by publishing
them to a private registry and updating the image references, or importing them
into each worker's container runtime. The manifests use `IfNotPresent`, so use
a new tag or refresh each worker's cached image when rebuilding.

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
# Create the namespace only if it does not already exist:
kubectl create namespace transport-distributed-demo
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
   automatically switches if the microwave backhaul is healthy and better on
   both loss and delay.
2. Three fresh measurements verify the simulated switch. Review the
   measurements and agent evidence, or click **Investigate with Azure Foundry**
   for an advisory explanation.
3. Restoring fiber alone does not switch back. Degrading the active microwave
   can trigger a switch to healthy fiber. To demonstrate rollback at Site 1,
   reset and start the advanced rollback demonstration.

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

## Development

Run `npm test` for the TypeScript build and Node.js tests. Main directories:
`src/` (server and simulation), `frontend/` (UI), `deploy/` (standard
Kubernetes stack), `deploy-oke/` (Oracle overlay), and `test/`.
