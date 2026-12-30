import json
import os
import socket
import subprocess
import time
from pathlib import Path
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from robot.api.deco import keyword, library


@library(scope="SUITE", auto_keywords=False)
class TransportLabLibrary:
    def __init__(self) -> None:
        self.repo_root = Path(__file__).resolve().parents[1]
        self.server: subprocess.Popen[str] | None = None
        self.base_url: str | None = None
        self.workflow_id: int | None = None
        self.failed_verification_at: int | None = None
        self.discovery_route: str | None = None
        self.discovery_revision: int | None = None

    @keyword("Start Local Dashboard")
    def start_local_dashboard(self) -> None:
        self._start_dashboard("src/server.mjs")

    @keyword("Start Dashboard With Ineligible Backup")
    def start_dashboard_with_ineligible_backup(self) -> None:
        self._start_dashboard("robot/scenario_server.mjs", "blocked")

    @keyword("Start Dashboard With Verification Failure")
    def start_dashboard_with_verification_failure(self) -> None:
        self._start_dashboard("robot/scenario_server.mjs", "rollback")

    def _start_dashboard(self, entrypoint: str, scenario: str | None = None) -> None:
        dist_index = self.repo_root / "dist" / "index.html"
        if not dist_index.is_file():
            raise RuntimeError("Built dashboard assets are missing; run `npm run build` first")

        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]

        env = {
            "PATH": os.environ.get("PATH", ""),
            "HOME": os.environ.get("HOME", ""),
            "PORT": str(port),
        }
        self.server = subprocess.Popen(
            ["node", entrypoint, *([scenario] if scenario else [])],
            cwd=self.repo_root,
            env=env,
        )
        self.base_url = f"http://127.0.0.1:{port}"

        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if self.server.poll() is not None:
                raise RuntimeError(
                    f"Dashboard server exited during startup with status {self.server.returncode}"
                )
            try:
                self._request_json("GET", "/api/state", timeout=0.5)
                return
            except URLError:
                time.sleep(0.1)
        self.stop_local_dashboard()
        raise RuntimeError("Dashboard server did not become ready within 15 seconds")

    @keyword("Stop Local Dashboard")
    def stop_local_dashboard(self) -> None:
        if self.server is None or self.server.poll() is not None:
            return
        self.server.terminate()
        try:
            self.server.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.server.kill()
            self.server.wait(timeout=5)

    @keyword("Trigger Fiber Backhaul Degradation")
    def trigger_fiber_backhaul_degradation(self) -> dict[str, Any]:
        state = self._request_json(
            "POST",
            "/api/link-condition",
            {"id": "fiber-backhaul", "condition": "degraded"},
        )
        self.workflow_id = state["sites"]["site-1"]["workflow"]["id"]
        return state

    @keyword("Get Discovery Snapshot")
    def get_discovery_snapshot(self) -> dict[str, Any]:
        return self._request_json("GET", "/api/discovery/snapshot")

    @keyword("Discovery Should Not Have Run")
    def discovery_should_not_have_run(self, state: dict[str, Any]) -> None:
        if state.get("status") != "not-run" or state.get("snapshot") is not None:
            raise AssertionError(f"Expected an empty initial discovery state, got {state}")
        simulation = self._request_json("GET", "/api/state")
        self.discovery_route = simulation["route"]
        self.discovery_revision = simulation["revision"]

    @keyword("Run Simulated Discovery")
    def run_simulated_discovery(self) -> dict[str, Any]:
        state = self._request_json("POST", "/api/discovery/refresh", {})
        if state.get("status") != "completed":
            raise AssertionError(f"Simulated discovery did not complete: {state}")
        return state

    @keyword("Discovery Snapshot Should Be Complete")
    def discovery_snapshot_should_be_complete(self, state: dict[str, Any]) -> None:
        if state.get("source") != "simulated" or state.get("snapshot", {}).get("provenance") != "simulated":
            raise AssertionError("Discovery results must be marked as simulated")
        snapshot = state["snapshot"]
        nodes = {item["id"] for item in snapshot["nodes"]}
        links = {item["id"] for item in snapshot["links"]}
        if not all(snapshot.get(category) for category in ("nodes", "links", "services", "inventory")):
            raise AssertionError("Expected nodes, links, services and inventory in the discovery snapshot")
        for link in snapshot["links"]:
            if link["sourceNodeId"] not in nodes or link["targetNodeId"] not in nodes:
                raise AssertionError(f"Link references an unknown node: {link}")
        for service in snapshot["services"]:
            if service["sourceNodeId"] not in nodes or service["targetNodeId"] not in nodes:
                raise AssertionError(f"Service references an unknown node: {service}")
            if not set(service["linkIds"]).issubset(links):
                raise AssertionError(f"Service references an unknown link: {service}")
        if any(item["nodeId"] not in nodes for item in snapshot["inventory"]):
            raise AssertionError("Inventory references an unknown node")

    @keyword("Repeated Discovery Should Preserve IDs")
    def repeated_discovery_should_preserve_ids(self, first: dict[str, Any], second: dict[str, Any]) -> None:
        for category in ("nodes", "links", "services", "inventory"):
            first_ids = [item["id"] for item in first["snapshot"][category]]
            second_ids = [item["id"] for item in second["snapshot"][category]]
            if first_ids != second_ids:
                raise AssertionError(f"Repeated discovery changed {category} IDs")

    @keyword("Discovery Should Not Change Routing")
    def discovery_should_not_change_routing(self, state: dict[str, Any]) -> None:
        if state.get("status") != "completed":
            raise AssertionError(f"Expected a completed discovery run, got {state}")
        current = self._request_json("GET", "/api/state")
        if self.discovery_route is None or self.discovery_revision is None:
            raise RuntimeError("Get the initial simulation state before running discovery")
        if current["route"] != self.discovery_route or current["revision"] != self.discovery_revision:
            raise AssertionError("Discovery changed the existing routing simulation")

    @keyword("Trigger Optical Link Degradation")
    def trigger_optical_link_degradation(self) -> None:
        state = self._request_json("POST", "/api/link-condition", {
            "id": "optical-fronthaul-2", "condition": "degraded",
        })
        if state["route"] != "A" or state["degradation"]["incidents"]:
            raise AssertionError("A new optical fault must not immediately create an incident or change the route")

    @keyword("Wait For Persistent Optical Incident")
    def wait_for_persistent_optical_incident(self, timeout: float = 45) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            state = self._request_json("GET", "/api/state", timeout=2)
            if state["route"] != "A":
                raise AssertionError("Optical incident monitoring must not change the route")
            incidents = state["degradation"]["incidents"]
            if incidents:
                incident = incidents[0]
                if (
                    len(incidents) != 1
                    or incident["linkId"] != "optical-fronthaul-2"
                    or incident["status"] != "active"
                    or incident["detectedAt"] - incident["startedAt"] < 30000
                    or incident["evidence"]["values"]["received_power_dbm"] >= -22
                    or "cause is unknown" not in incident["explanation"]
                ):
                    raise AssertionError(f"Unexpected persistent incident: {incidents}")
                return
            time.sleep(0.2)
        raise AssertionError(f"Persistent optical incident was not detected within {timeout} seconds")

    @keyword("Restore Optical Link And Wait For Recovery")
    def restore_optical_link_and_wait_for_recovery(self, timeout: float = 12) -> None:
        self._request_json("POST", "/api/link-condition", {
            "id": "optical-fronthaul-2", "condition": "healthy",
        })
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            state = self._request_json("GET", "/api/state", timeout=2)
            incident = state["degradation"]["incidents"][0]
            if state["route"] != "A":
                raise AssertionError("Incident recovery must not change the route")
            if incident["status"] == "resolved":
                if incident["recoverySamples"] != 3 or incident["resolvedAt"] is None:
                    raise AssertionError(f"Recovery was not supported by three samples: {incident}")
                return
            if incident["status"] != "recovering":
                raise AssertionError(f"Unexpected incident state during recovery: {incident}")
            time.sleep(0.2)
        raise AssertionError(f"Optical incident did not resolve within {timeout} seconds")

    @keyword("Route Should Still Be A And Collecting")
    def route_should_still_be_a_and_collecting(self, state: dict[str, Any]) -> None:
        site = state["sites"]["site-1"]
        workflow = site["workflow"]
        if site["route"] != "A" or workflow["status"] != "collecting" or workflow["samples"] != 1:
            raise AssertionError("The route must remain on A while degraded samples are collected")

    @keyword("Wait Until Service Policy Blocks Backup")
    def wait_until_service_policy_blocks_backup(self, timeout: float = 15) -> None:
        if self.workflow_id is None:
            raise RuntimeError("Trigger Fiber Backhaul Degradation must run first")
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            state = self._request_json("GET", "/api/state", timeout=2)
            self._assert_not_switched(state)
            status = state["sites"]["site-1"]["workflow"]["status"]
            if status == "blocked":
                self._assert_service_policy_block(state)
                return
            if status != "collecting":
                raise AssertionError(f"Unexpected workflow status while collecting: {status!r}")
            time.sleep(0.1)
        raise AssertionError(f"Service-policy block did not occur within {timeout} seconds")

    @keyword("Route Should Remain Blocked For Further Samples")
    def route_should_remain_blocked_for_further_samples(self, timeout: float = 10) -> None:
        state = self._request_json("GET", "/api/state", timeout=2)
        previous_at = state["domainSample"]["at"]
        fresh_samples = 0
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            state = self._request_json("GET", "/api/state", timeout=2)
            self._assert_service_policy_block(state)
            sample_at = state["domainSample"]["at"]
            if sample_at > previous_at:
                previous_at = sample_at
                fresh_samples += 1
                if fresh_samples == 2:
                    return
            time.sleep(0.1)
        raise AssertionError(f"Expected two additional fresh samples within {timeout} seconds")

    def _assert_not_switched(self, state: dict[str, Any]) -> None:
        site = state["sites"]["site-1"]
        if site["workflow"]["id"] != self.workflow_id:
            raise AssertionError("The route workflow changed before the case completed")
        if site["route"] != "A" or site["trial"] is not None:
            raise AssertionError("The route must remain on A without starting a trial")
        if any(
            event.get("site") == "site-1"
            and ("samples" in event or event["message"].startswith("Applied simulated route"))
            for event in state["events"]
        ):
            raise AssertionError("Unexpected route trial for site 1")

    def _assert_service_policy_block(self, state: dict[str, Any]) -> None:
        self._assert_not_switched(state)
        site = state["sites"]["site-1"]
        workflow = site["workflow"]
        backup = site["measurements"]["B"]
        active = site["measurements"]["A"]
        if workflow["status"] != "blocked" or workflow["samples"] != 3:
            raise AssertionError(f"Expected a block after three degraded samples, got {workflow}")
        if not (active["loss"] >= 0.02 or active["delayMs"] >= 50 or active["utilization"] >= 0.85 or not active["available"]):
            raise AssertionError(f"Expected degraded active path, got {active}")
        if not backup["available"] or backup["loss"] >= 0.02 or backup["delayMs"] >= 50 or backup["utilization"] >= 0.85:
            raise AssertionError(f"Expected link-healthy backup, got {backup}")
        if backup["loss"] >= active["loss"] or backup["delayMs"] >= active["delayMs"]:
            raise AssertionError("Backup must improve both loss and RTT over the active path")
        if backup["delayMs"] <= 30 or "RTT exceeds 30 ms." not in workflow["reason"]:
            raise AssertionError(f"Expected interactive service RTT policy rejection, got {workflow['reason']!r}")

    @keyword("Trigger Site Two Fiber Degradation")
    def trigger_site_two_fiber_degradation(self) -> dict[str, Any]:
        state = self._request_json(
            "POST",
            "/api/link-condition",
            {"id": "site-2-fiber-backhaul", "condition": "degraded"},
        )
        self.workflow_id = state["sites"]["site-2"]["workflow"]["id"]
        return state

    @keyword("Site Two Should Be Collecting On Route A")
    def site_two_should_be_collecting_on_route_a(self, state: dict[str, Any]) -> None:
        site = state["sites"]["site-2"]
        if site["route"] != "A" or site["trial"] is not None or site["workflow"]["status"] != "collecting" or site["workflow"]["samples"] != 1:
            raise AssertionError("Expected the first degraded sample to leave site 2 collecting on route A")

    @keyword("Wait Until Site Two Trial Starts")
    def wait_until_site_two_trial_starts(self, timeout: float = 15) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            state = self._request_json("GET", "/api/state", timeout=2)
            site = self._site_two_for_workflow(state)
            status = site["workflow"]["status"]
            if status == "verifying":
                trial = site["trial"]
                if site["route"] != "B" or trial is None or trial["from"] != "A" or trial["to"] != "B" or site["workflow"]["samples"] != 3:
                    raise AssertionError("Expected a route A to B trial after three degraded samples")
                service = next(item for item in state["services"] if item["id"] == "uplink-heavy")
                if service["status"] != "meets-checks":
                    raise AssertionError("The backup must initially meet the uplink service checks")
                return
            if status != "collecting" or site["route"] != "A":
                raise AssertionError(f"Unexpected workflow before trial: {status!r}, route {site['route']!r}")
            time.sleep(0.1)
        raise AssertionError(f"Route trial did not start within {timeout} seconds")

    @keyword("Wait Until Backup Capacity Fails Verification")
    def wait_until_backup_capacity_fails_verification(self, timeout: float = 10) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            state = self._request_json("GET", "/api/state", timeout=2)
            site = self._site_two_for_workflow(state)
            trial = site["trial"]
            if site["route"] != "B" or site["workflow"]["status"] != "verifying" or trial is None:
                raise AssertionError("Trial ended before the failing verification sample was observed")
            failed = [sample for sample in trial["samples"] if not sample["servicesMeetChecks"]]
            if failed:
                service = next(item for item in state["services"] if item["id"] == "uplink-heavy")
                capacity = state["domainSample"]["links"]["site-2-microwave-backhaul"]["capacity_mbps"]
                if (
                    len(trial["samples"]) != 2
                    or not trial["samples"][0]["servicesMeetChecks"]
                    or failed[0]["at"] <= trial["samples"][0]["at"]
                    or capacity != 60
                    or service["status"] != "violation"
                    or service["path"]["throughputMbps"] >= 50
                    or "Estimated throughput is below 50 Mbit/s." not in service["reasons"]
                ):
                    raise AssertionError("Expected the capacity drop to violate the uplink throughput requirement")
                self.failed_verification_at = failed[0]["at"]
                return
            time.sleep(0.1)
        raise AssertionError(f"Failed verification sample was not observed within {timeout} seconds")

    @keyword("Wait Until Site Two Trial Rolls Back")
    def wait_until_site_two_trial_rolls_back(self, timeout: float = 10) -> None:
        if self.failed_verification_at is None:
            raise RuntimeError("Observe the failed verification sample before checking rollback")
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            state = self._request_json("GET", "/api/state", timeout=2)
            site = self._site_two_for_workflow(state)
            if site["workflow"]["status"] == "rolled-back":
                self._assert_site_two_rolled_back(state)
                return
            trial = site["trial"]
            if site["route"] != "B" or site["workflow"]["status"] != "verifying" or trial is None:
                raise AssertionError("Unexpected route or workflow while waiting for rollback")
            if not any(sample["at"] == self.failed_verification_at and not sample["servicesMeetChecks"] for sample in trial["samples"]):
                raise AssertionError("Failed verification sample was lost before the trial completed")
            time.sleep(0.1)
        raise AssertionError(f"Trial did not roll back within {timeout} seconds")

    @keyword("Rolled Back Route Should Not Retry After Backup Recovery")
    def rolled_back_route_should_not_retry_after_backup_recovery(self, timeout: float = 10) -> None:
        state = self._request_json("GET", "/api/state", timeout=2)
        self._assert_site_two_rolled_back(state)
        previous_at = state["domainSample"]["at"]
        fresh_samples = 0
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            state = self._request_json("GET", "/api/state", timeout=2)
            self._assert_site_two_rolled_back(state)
            sample_at = state["domainSample"]["at"]
            if sample_at > previous_at:
                previous_at = sample_at
                fresh_samples += 1
                if fresh_samples == 2:
                    return
            time.sleep(0.1)
        raise AssertionError(f"Expected two fresh post-rollback samples within {timeout} seconds")

    def _site_two_for_workflow(self, state: dict[str, Any]) -> dict[str, Any]:
        if self.workflow_id is None:
            raise RuntimeError("Trigger Site Two Fiber Degradation must run first")
        site = state["sites"]["site-2"]
        if site["workflow"]["id"] != self.workflow_id:
            raise AssertionError("Site 2 workflow changed unexpectedly")
        return site

    def _assert_site_two_rolled_back(self, state: dict[str, Any]) -> None:
        site = self._site_two_for_workflow(state)
        workflow = site["workflow"]
        if site["route"] != "A" or site["trial"] is not None or workflow["status"] != "rolled-back":
            raise AssertionError("Expected site 2 to remain rolled back on route A")
        if "modeled service checks failed" not in workflow["reason"]:
            raise AssertionError(f"Expected service-policy rollback, got {workflow['reason']!r}")
        events = [event for event in state["events"] if event.get("site") == "site-2"]
        outcomes = [event for event in events if "samples" in event]
        trials = [event for event in events if event["message"].startswith("Applied simulated route")]
        if len(trials) != 1 or len(outcomes) != 1 or outcomes[0]["samples"] != 3:
            raise AssertionError("Expected exactly one trial and three verification samples")
        active = site["measurements"]["A"]
        backup = site["measurements"]["B"]
        capacity = state["domainSample"]["links"]["site-2-microwave-backhaul"]["capacity_mbps"]
        throughput = min(60, capacity * (1 - backup["utilization"])) * (1 - backup["loss"])
        if active["loss"] < 0.02 and active["delayMs"] < 50 and active["utilization"] < 0.85 and active["available"]:
            raise AssertionError("Expected the original path to remain degraded after rollback")
        if not backup["available"] or throughput < 50:
            raise AssertionError("Expected backup throughput to recover after the failed sample")

    @keyword("Wait For Healthy Backup Workflow")
    def wait_for_healthy_backup_workflow(self, timeout: float = 20) -> dict[str, Any]:
        if self.workflow_id is None:
            raise RuntimeError("Trigger Fiber Backhaul Degradation must run first")
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            state = self._request_json("GET", "/api/state", timeout=2)
            site = state["sites"]["site-1"]
            workflow = site["workflow"]
            if workflow["id"] != self.workflow_id:
                raise AssertionError("The route workflow changed before the case completed")
            if site["route"] == "B" and (
                workflow["status"] not in ("verifying", "completed")
                or workflow["samples"] != workflow["requiredSamples"]
            ):
                raise AssertionError(
                    "Route B was selected before the workflow completed its degraded-sample gate"
                )
            if workflow["status"] in ("blocked", "rolled-back"):
                raise AssertionError(f"Healthy-backup workflow did not succeed: {workflow['reason']}")
            if workflow["status"] == "completed":
                return state
            time.sleep(0.1)
        raise AssertionError(f"Healthy-backup workflow timed out after {timeout} seconds")

    @keyword("Healthy Backup Workflow Should Be Completed")
    def healthy_backup_workflow_should_be_completed(self, state: dict[str, Any]) -> None:
        site = state["sites"]["site-1"]
        workflow = site["workflow"]
        if site["route"] != "B" or workflow["status"] != "completed" or site["trial"] is not None:
            raise AssertionError(
                "Expected route B to be retained after verification; "
                f"route={site['route']!r}, workflow={workflow['status']!r}, "
                f"trial_active={site['trial'] is not None}"
            )
        if workflow["proposal"]["to"] != "B" or "Kept simulated route B" not in workflow["reason"]:
            raise AssertionError(f"Unexpected completed workflow result: {workflow['reason']}")

        outcome = next(
            (
                event for event in state["events"]
                if event.get("site") == "site-1" and "samples" in event
            ),
            None,
        )
        if outcome is None or outcome["samples"] != 3:
            raise AssertionError("Expected three successful post-switch verification samples")

        service = next(
            (item for item in state["services"] if item.get("id") == "interactive"),
            None,
        )
        if service is None or service.get("status") != "meets-checks":
            raise AssertionError("The interactive service must meet its modeled checks on Path B")

    def _request_json(
        self,
        method: str,
        path: str,
        body: dict[str, Any] | None = None,
        timeout: float = 5,
    ) -> dict[str, Any]:
        if self.base_url is None:
            raise RuntimeError("Local dashboard is not running")
        data = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {"Content-Type": "application/json"} if data is not None else {}
        request = Request(f"{self.base_url}{path}", data=data, headers=headers, method=method)
        try:
            with urlopen(request, timeout=timeout) as response:
                result = json.loads(response.read())
        except HTTPError as error:
            detail = error.read().decode("utf-8", errors="replace")
            raise RuntimeError(f"Dashboard returned HTTP {error.code}: {detail}") from error
        except json.JSONDecodeError as error:
            raise RuntimeError("Dashboard returned invalid JSON") from error
        if not isinstance(result, dict):
            raise RuntimeError("Dashboard returned an unexpected response")
        return result
