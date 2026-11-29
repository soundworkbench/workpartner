#!/usr/bin/env python3
"""Run the image Orca supervisor against the published Orca server package.

Set ORCA_REAL_BIN (or ORCA_BIN) to the extracted package's ``orca-ide``
launcher.  The suite is intentionally dependency free and skips when that
binary is unavailable, which keeps the normal offline image test run useful.
"""

import json
import http.client
import http.server
import os
import select
import signal
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import unittest
from urllib.parse import urlsplit
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
SUPERVISOR = ROOT / "image" / "bin" / "orca-supervisor.sh"
PREFIX = "/_wp/orca/"


def find_orca():
    candidates = [os.environ.get("ORCA_REAL_BIN"), os.environ.get("ORCA_BIN"), "/opt/orca/bin/orca-ide"]
    candidates.append(shutil.which("orca"))
    for candidate in candidates:
        if candidate and Path(candidate).is_file() and os.access(candidate, os.X_OK):
            return Path(candidate)
    return None


ORCA_BIN = find_orca()
if ORCA_BIN is None:
    print("SKIP: Orca 1.4.281 package not found; set ORCA_REAL_BIN to its executable")


class PrefixProxy(http.server.ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, address, backend_host, backend_port):
        self.backend_host = backend_host
        self.backend_port = backend_port
        self.records = []
        self.ws_handshakes = 0
        super().__init__(address, PrefixProxyHandler)


class PrefixProxyHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args):
        return
    def _target(self):
        raw = self.path.split("?", 1)[0]
        if not raw.startswith(PREFIX):
            return None
        target = raw[len(PREFIX) - 1:]
        return target or "/"

    def do_GET(self):
        target = self._target()
        if target is None:
            self.send_error(404)
            return
        if self.headers.get("Upgrade", "").lower() == "websocket":
            self._websocket(target)
            return
        connection = http.client.HTTPConnection(self.server.backend_host, self.server.backend_port, timeout=15)
        try:
            headers = {key: value for key, value in self.headers.items() if key.lower() not in {"host", "connection"}}
            connection.request("GET", target, headers=headers)
            response = connection.getresponse()
            body = response.read()
            self.server.records.append((self.path, response.status))
            self.send_response(response.status)
            for key, value in response.getheaders():
                if key.lower() not in {"connection", "transfer-encoding", "content-length"}:
                    self.send_header(key, value)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        finally:
            connection.close()

    def _websocket(self, target):
        backend = socket.create_connection((self.server.backend_host, self.server.backend_port), timeout=15)
        try:
            request = [f"GET {target} HTTP/1.1\r\n"]
            for key, value in self.headers.items():
                if key.lower() != "host":
                    request.append(f"{key}: {value}\r\n")
            request.append(f"Host: {self.server.backend_host}:{self.server.backend_port}\r\n\r\n")
            backend.sendall("".join(request).encode("latin-1"))
            response = b""
            while b"\r\n\r\n" not in response:
                chunk = backend.recv(65536)
                if not chunk:
                    return
                response += chunk
            head, remainder = response.split(b"\r\n\r\n", 1)
            self.request.sendall(head + b"\r\n\r\n")
            if head.startswith(b"HTTP/1.1 101"):
                self.server.ws_handshakes += 1
            sockets = [self.request, backend]
            if remainder:
                self.request.sendall(remainder)
            self.request.settimeout(0.2)
            backend.settimeout(0.2)
            while True:
                readable, _, _ = select.select(sockets, [], [], 1)
                if not readable:
                    continue
                for source in readable:
                    try:
                        data = source.recv(65536)
                    except socket.timeout:
                        continue
                    if not data:
                        return
                    (backend if source is self.request else self.request).sendall(data)
        finally:
            backend.close()


def bind_address():
    try:
        output = subprocess.check_output(
            ["ip", "-4", "-o", "addr", "show", "scope", "global"],
            text=True,
            stderr=subprocess.DEVNULL,
        )
        for line in output.splitlines():
            fields = line.split()
            if len(fields) > 3:
                return fields[3].split("/", 1)[0]
    except (OSError, subprocess.CalledProcessError):
        pass
    try:
        for address in socket.gethostbyname_ex(socket.gethostname())[2]:
            if not address.startswith("127."):
                return address
    except OSError:
        pass
    return "127.0.0.1"


def free_port():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def wait_for_port(host, port, timeout=45):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            with socket.create_connection((host, port), timeout=0.5):
                return
        except OSError:
            time.sleep(0.2)
    raise AssertionError(f"Orca did not listen on the test port within {timeout}s")


def wait_for_port_down(host, port, timeout=15):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            with socket.create_connection((host, port), timeout=0.2):
                time.sleep(0.2)
        except OSError:
            return
    raise AssertionError("Orca port stayed open after stopping orcad")


def read_lock(home):
    lock = home / ".config" / "orca" / "orcad.lock"
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        try:
            value = json.loads(lock.read_text(encoding="utf-8"))
            pid = value.get("pid")
            if isinstance(pid, int) and pid > 0:
                return lock, pid
        except (OSError, ValueError):
            pass
        time.sleep(0.2)
    raise AssertionError("Orca lock did not contain a live pid")


def rss_kib(pid):
    for line in Path(f"/proc/{pid}/status").read_text(encoding="ascii").splitlines():
        if line.startswith("VmRSS:"):
            return int(line.split()[1])
    raise AssertionError("orcad VmRSS was unavailable")


@unittest.skipUnless(ORCA_BIN is not None, "published Orca package is unavailable")
class OrcaRealTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="wp-orca-real-")
        self.root = Path(self.temp.name)
        self.home = self.root / "home"
        self.home.mkdir()
        self.data = self.root / "data"
        self.logs = self.root / "logs"
        self.host = bind_address()
        self.port = free_port()
        self.proxy_port = free_port()
        package_root = ORCA_BIN.resolve().parent.parent
        web_root = package_root / "out" / "web"
        if not (web_root / "web-index.html").is_file():
            raise AssertionError("Orca desktop deb renderer is missing; prepare pkg/orca/out/web first")
        self.address = f"ws://127.0.0.1:{self.proxy_port}{PREFIX}"
        self.env = os.environ.copy()
        self.env.update(
            HOME=str(self.home),
            PATH=f"{ORCA_BIN.parent}:{self.env.get('PATH', '')}",
            WP_ORCA="1",
            WP_ORCA_PORT=str(self.port),
            WP_ORCA_ADDRESS=self.address,
            WP_ORCA_BIN=str(ORCA_BIN),
            ORCA_USER_DATA=str(self.data),
            ORCA_LOG_DIR=str(self.logs),
            ORCA_SERVE_RUNTIME="orcad",
            DO_NOT_TRACK="1",
            ORCA_TELEMETRY_DISABLED="1",
        )
        self.processes = []
        self.orca_pids = set()
        self.proxy = None

    def tearDown(self):
        if self.proxy is not None:
            self.proxy.shutdown()
            self.proxy.server_close()
        for pid in self.orca_pids:
            try:
                os.kill(pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
        for process in self.processes:
            if process.poll() is None:
                try:
                    os.killpg(process.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait(timeout=5)
        for pid in self.orca_pids:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        try:
            self.temp.cleanup()
        except OSError:
            # A detached Orca daemon can hold its SQLite directory briefly;
            # cleanup is retried after the process termination above.
            time.sleep(0.5)
            self.temp.cleanup()

    def launch(self):
        if self.proxy is None:
            self.proxy = PrefixProxy(("127.0.0.1", self.proxy_port), self.host, self.port)
            proxy_thread = threading.Thread(target=self.proxy.serve_forever, daemon=True)
            proxy_thread.start()
        command = f". {SUPERVISOR}; start_orca_if_enabled; wait \"$orca_supervisor_pid\""
        process = subprocess.Popen(
            ["bash", "-c", command],
            cwd=ROOT,
            env=self.env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        self.processes.append(process)
        wait_for_port(self.host, self.port)
        return process

    def pair(self):
        result = subprocess.run(
            [str(ORCA_BIN), "pair", "--address", self.address, "--rotate", "--json"],
            env=self.env,
            cwd=ROOT,
            text=True,
            capture_output=True,
            timeout=30,
            check=False,
        )
        self.assertEqual(result.returncode, 0, "orca pair failed")
        try:
            payload = json.loads(result.stdout)
            result_data = payload["result"]
        except (ValueError, KeyError, TypeError):
            self.fail("orca pair did not return JSON result")
        self.assertIsInstance(result_data.get("pairingUrl"), str)
        self.assertIsInstance(result_data.get("webClientUrl"), str)
        self.assertTrue(urlsplit(result_data["webClientUrl"]).path.startswith(PREFIX))
        return result_data["webClientUrl"]

    def test_web_bundle_mounts_under_prefix_and_uses_prefixed_assets_and_ws(self):
        self.launch()
        web_client_url = self.pair()
        parsed = urlsplit(web_client_url)
        scheme = {"ws": "http", "wss": "https"}.get(parsed.scheme, parsed.scheme)
        browser_url = parsed._replace(scheme=scheme).geturl()
        browser = shutil.which("chromium") or shutil.which("chromium-browser") or shutil.which("google-chrome")
        self.assertIsNotNone(browser, "Chromium is required for the real Orca web test")
        result = subprocess.run(
            [browser, "--headless", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
             "--dump-dom", "--virtual-time-budget=15000", browser_url],
            text=True, capture_output=True, timeout=45, check=False,
        )
        self.assertEqual(result.returncode, 0, "headless Chromium failed to load Orca")
        dom = result.stdout.lower()
        self.assertNotIn("unbridged", dom)
        self.assertIn("<title>orca web</title>", dom)
        self.assertRegex(dom, r'id=["\']root["\'][^>]*>\s*<', "Orca root stayed empty")
        self.assertGreater(self.proxy.ws_handshakes, 0, "Orca websocket did not handshake through the prefix")
        self.assertTrue(self.proxy.records, "browser did not request the Orca page")
        for path, status in self.proxy.records:
            self.assertTrue(path.startswith(PREFIX), f"request escaped Orca prefix: {path}")
            if "/assets/" in path or "/wasm/" in path:
                self.assertEqual(status, 200, f"web asset failed through Orca prefix: {path}")

    def test_enabled_pair_restart_stale_lock_and_idle_rss(self):
        self.launch()
        lock, first_pid = read_lock(self.home)
        self.orca_pids.add(first_pid)
        self.pair()

        # The report records this exact two-minute idle sample; avoid logging
        # any pairing data or process identifiers in the test output.
        wait_seconds = int(os.environ.get("ORCA_RSS_WAIT_SECONDS", "120"))
        time.sleep(wait_seconds)
        measured = rss_kib(first_pid)
        print(f"orcad idle RSS after {wait_seconds}s: {measured} KiB")

        os.kill(first_pid, signal.SIGTERM)
        wait_for_port_down(self.host, self.port)
        deadline = time.monotonic() + 45
        restarted_pid = None
        while time.monotonic() < deadline:
            try:
                _, candidate = read_lock(self.home)
                if candidate != first_pid:
                    restarted_pid = candidate
                    self.orca_pids.add(candidate)
                    break
            except AssertionError:
                pass
            time.sleep(0.2)
        self.assertIsNotNone(restarted_pid, "supervisor did not restart orcad")
        wait_for_port(self.host, self.port)

        # Stop the first supervisor before planting a dead lock, then prove a
        # fresh supervisor removes it and starts the real daemon.
        process = self.processes[-1]
        os.killpg(process.pid, signal.SIGTERM)
        process.wait(timeout=10)
        wait_for_port_down(self.host, self.port)
        lock.parent.mkdir(parents=True, exist_ok=True)
        lock.write_text(json.dumps({"pid": 99999999}), encoding="utf-8")
        self.launch()
        _, stale_replaced_pid = read_lock(self.home)
        self.orca_pids.add(stale_replaced_pid)
        self.assertNotEqual(stale_replaced_pid, 99999999)

    def test_unset_switch_does_not_start_or_create_orca_data(self):
        env = self.env.copy()
        env.pop("WP_ORCA", None)
        result = subprocess.run(
            ["bash", "-c", f". {SUPERVISOR}; start_orca_if_enabled"],
            cwd=ROOT,
            env=env,
            text=True,
            capture_output=True,
            timeout=15,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(self.data.exists())
        self.assertFalse(self.logs.exists())
        self.assertFalse((self.home / ".config" / "orca").exists())


if __name__ == "__main__":
    unittest.main()
