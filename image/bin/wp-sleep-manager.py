#!/usr/bin/env python3
"""轻休眠和闲置进程回收管理器。

只使用 Python 标准库。这个文件同时提供小型、无副作用的扫描函数，方便镜像
测试在没有真实 /proc、AionUI 或消息桥的环境中验证安全边界。
"""

from __future__ import annotations

import http.client
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import quote, urlencode, urlsplit


PROTECTED = {
    "cc-connect", "start.sh", "wp-memory-watchdog.py", "wp-sleep-manager.py",
    "wp-sync-instructions.py", "orca",
}
ENGINES = {"claude", "codex", "codex.real"}
BROWSERS = {"chrome", "chromium", "headless_shell", "playwright"}
STATE_FILE = Path("/tmp/wp-light-sleep.state")


def _positive(name: str, default: float, minimum: float = 0.1, maximum: float = 7 * 24 * 3600) -> float:
    raw = os.environ.get(name)
    if raw is None or raw == "":
        return default
    try:
        value = float(raw)
    except ValueError:
        return default
    return value if minimum <= value <= maximum else default


class Config:
    def __init__(self, reap_seconds: float = 30 * 60, web_sleep_seconds: float = 120 * 60,
                 check_interval: float = 30, port: int = 25808, idle_cpu_ratio: float = 0.02):
        self.reap_seconds = reap_seconds
        self.web_sleep_seconds = web_sleep_seconds
        self.check_interval = check_interval
        self.port = port
        self.idle_cpu_ratio = idle_cpu_ratio

    @classmethod
    def from_env(cls) -> "Config":
        reap = _positive("WP_IDLE_REAP_SECONDS", 0.0, 0.0, 7 * 24 * 3600)
        if not reap:
            reap = _positive("WP_IDLE_REAP_MINUTES", 30, 0.1, 7 * 24 * 60) * 60
        web = _positive("WP_WEB_SLEEP_SECONDS", 0.0, 0.0, 7 * 24 * 3600)
        if not web:
            web = _positive("WP_WEB_SLEEP_MINUTES", 120, 0.1, 7 * 24 * 60) * 60
        interval = _positive("WP_SLEEP_CHECK_INTERVAL_SECONDS", 30, 0.1, 3600)
        try:
            port = int(os.environ.get("AIONUI_PORT", "25808"))
        except ValueError:
            port = 25808
        if not 1024 <= port <= 65535:
            port = 25808
        raw_ratio = os.environ.get("WP_IDLE_REAP_CPU_RATIO")
        try:
            idle_cpu_ratio = float(raw_ratio) if raw_ratio not in (None, "") else 0.02
        except (TypeError, ValueError):
            idle_cpu_ratio = 0.02
        if not 0.0 <= idle_cpu_ratio <= 0.5:
            idle_cpu_ratio = 0.02
        return cls(reap, web, interval, port, idle_cpu_ratio)


def _clk_tck() -> float:
    try:
        value = float(os.sysconf("SC_CLK_TCK"))
        return value if value > 0 else 100.0
    except (AttributeError, OSError, TypeError, ValueError):
        return 100.0


def _stat(entry: Path) -> dict[str, Any] | None:
    """安全读取 /proc/<pid>，进程消失时返回 None。"""
    try:
        text = (entry / "stat").read_text()
        close = text.rindex(")")
        fields = text[close + 2:].split()
        argv = (entry / "cmdline").read_bytes().split(b"\0")
        first = argv[0].decode(errors="replace") if argv and argv[0] else ""
        comm = text[text.index("(") + 1:close]
        return {
            "pid": int(entry.name), "comm": comm, "ppid": int(fields[1]),
            "state": fields[0], "cpu": int(fields[11]) + int(fields[12]), "argv0": os.path.basename(first),
            "cmdline": " ".join(x.decode(errors="replace") for x in argv if x),
            "starttime": int(fields[19]) if len(fields) > 19 else None,
        }
    except (OSError, ValueError, IndexError):
        return None


def processes(proc: Path = Path("/proc")) -> dict[int, dict[str, Any]]:
    table = {}
    try:
        entries = list(proc.iterdir())
    except OSError:
        return table
    for entry in entries:
        if entry.name.isdigit():
            item = _stat(entry)
            if item:
                table[item["pid"]] = item
    return table


def ancestry(pid: int, table: dict[int, dict[str, Any]]) -> list[dict[str, Any]]:
    result, seen = [], set()
    while pid in table and pid not in seen:
        seen.add(pid)
        item = table[pid]
        result.append(item)
        pid = item["ppid"]
    return result


def _name(item: dict[str, Any]) -> str:
    return os.path.basename(item.get("argv0", "")) or item.get("comm", "")


def _is_cc_connect(item: dict[str, Any]) -> bool:
    return _name(item).lower() == "cc-connect" or item.get("comm", "").lower() == "cc-connect"


def _is_web_service(item: dict[str, Any]) -> bool:
    names = ("aionui-web", "aioncore")
    name = _name(item).lower()
    comm = item.get("comm", "").lower()
    command = item.get("cmdline", "").lower()
    return name in names or comm in names or any(service in command for service in names)


def _is_browser(item: dict[str, Any]) -> bool:
    name = _name(item).lower()
    comm = item.get("comm", "").lower()
    command = item.get("cmdline", "").lower()
    return name in BROWSERS or comm in BROWSERS or any(
        word in command for word in ("/chrome", "/chromium", "headless_shell", "playwright")
    )


def _is_orphan_browser_binary(item: dict[str, Any]) -> bool:
    """Recognize only browser executable names for the PID 1 orphan fallback."""
    binaries = {"chrome", "chromium", "headless_shell"}
    return _name(item).lower() in binaries or item.get("comm", "").lower() in binaries


def candidate(item: dict[str, Any], table: dict[int, dict[str, Any]]) -> bool:
    name = _name(item).lower()
    comm = item.get("comm", "").lower()
    if name in PROTECTED or comm in PROTECTED:
        return False
    is_engine = name in ENGINES or comm in ENGINES
    chain = ancestry(item["pid"], table)
    # 飞书桥和它的多智能体子桥拥有会话级空闲回收，外部回收器不得介入。
    if any(_is_cc_connect(parent) for parent in chain[1:]):
        return False
    # 网页服务拥有这些引擎和浏览器，交由网页活动状态保护。
    if any(_is_web_service(parent) for parent in chain[1:]):
        return is_engine or _is_browser(item)
    # 只有明确的 PID 1 孤儿浏览器允许兜底回收。
    return _is_orphan_browser_binary(item) and item.get("ppid") == 1


def _http_json(url: str, timeout: float = 1.5, unix_socket: str | None = None) -> Any | None:
    try:
        if unix_socket:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
                sock.settimeout(timeout)
                sock.connect(unix_socket)
                request = b"GET " + url.encode() + b" HTTP/1.0\r\nHost: localhost\r\n\r\n"
                sock.sendall(request)
                chunks = []
                while True:
                    chunk = sock.recv(65536)
                    if not chunk:
                        break
                    chunks.append(chunk)
            raw = b"".join(chunks).split(b"\r\n\r\n", 1)[-1]
            if not chunks or not b" 2" in chunks[0].split(b"\r\n", 1)[0]:
                return None
        else:
            parsed = urlsplit(url)
            conn = http.client.HTTPConnection(parsed.hostname, parsed.port, timeout=timeout)
            path = parsed.path or "/"
            if parsed.query:
                path += "?" + parsed.query
            conn.request("GET", path)
            response = conn.getresponse()
            if response.status < 200 or response.status >= 300:
                return None
            raw = response.read()
            conn.close()
        return json.loads(raw.decode())
    except (OSError, ValueError, json.JSONDecodeError, UnicodeError):
        return None


def _busy_value(value: Any) -> bool:
    if isinstance(value, dict):
        if value.get("busy") is True or value.get("is_processing") is True:
            return True
        return any(_busy_value(v) for v in value.values())
    if isinstance(value, list):
        return any(_busy_value(v) for v in value)
    return False


def bridge_busy() -> bool:
    sock = "/data/.cc-connect/data/run/api.sock"
    sessions = _http_json("/sessions", unix_socket=sock)
    if not isinstance(sessions, list):
        return True
    for session in sessions:
        if not isinstance(session, dict):
            return True
        project = session.get("project")
        session_key = session.get("session_key")
        if project is None or session_key is None:
            return True
        query = urlencode({"project": project, "session_key": session_key})
        state = _http_json(f"/assistant/state?{query}", unix_socket=sock)
        if not isinstance(state, dict) or state.get("busy") is True:
            return True
    return False


def aionui_busy(port: int) -> bool:
    result = _http_json(f"http://127.0.0.1:{port}/api/conversations?limit=10000")
    if not isinstance(result, dict) or not isinstance(result.get("data"), dict):
        return True
    items = result["data"].get("items")
    if not isinstance(items, list):
        return True
    for item in items:
        if not isinstance(item, dict):
            return True
        if item.get("status") == "finished":
            continue
        conversation_id = item.get("id")
        if conversation_id is None:
            return True
        detail = _http_json(
            f"http://127.0.0.1:{port}/api/conversations/{quote(str(conversation_id), safe='')}"
        )
        if not isinstance(detail, dict) or not isinstance(detail.get("data"), dict):
            return True
        runtime = detail["data"].get("runtime")
        if isinstance(runtime, dict) and runtime.get("is_processing") is True:
            return True
    return False


def _owner_busy(item: dict[str, Any], table: dict[int, dict[str, Any]], port: int) -> bool:
    chain = ancestry(item["pid"], table)
    if any(_is_web_service(p) for p in chain[1:]):
        return aionui_busy(port)
    if _is_orphan_browser_binary(item) and item.get("ppid") == 1:
        return False
    # 无法确定归属时宁可跳过，避免误杀。
    return True


def terminate(pid: int, processes_fn=None, proc: Path = Path("/proc"), wait: float = 5.0) -> bool:
    if processes_fn is None:
        processes_fn = processes
    try:
        pgid = os.getpgid(pid)
        use_group = pgid == pid and pgid != os.getpgrp()
    except (ProcessLookupError, PermissionError, OSError):
        use_group = False

    def send(sig: signal.Signals) -> None:
        if use_group:
            os.killpg(pid, sig)
        else:
            os.kill(pid, sig)

    try:
        send(signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        return False
    deadline = time.monotonic() + wait
    while time.monotonic() < deadline:
        current = processes_fn(proc)
        if pid not in current or current[pid].get("state") == "Z":
            return True
        time.sleep(min(0.1, max(0.0, deadline - time.monotonic())))
    try:
        send(signal.SIGKILL)
    except ProcessLookupError:
        pass
    except PermissionError:
        return False
    return True


class WakeHandler(BaseHTTPRequestHandler):
    manager: "SleepManager"
    def log_message(self, *_args):
        return

    def _handle_request(self):
        if self.command == "GET" and urlsplit(self.path).path == "/_sleep_status":
            body = b'{"sleeping":true,"mode":"light"}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        body = '{"message":"网页正在唤醒，请稍候"}'.encode()
        self.send_response(503)
        self.send_header("X-WP-Waking", "1")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)
        threading.Thread(target=self.manager.wake, daemon=True).start()

    def do_GET(self):  # noqa: N802
        self._handle_request()

    def do_POST(self):  # noqa: N802
        self._handle_request()

    def do_HEAD(self):  # noqa: N802
        self._handle_request()

    def do_PUT(self):  # noqa: N802
        self._handle_request()

    def do_DELETE(self):  # noqa: N802
        self._handle_request()

    def do_PATCH(self):  # noqa: N802
        self._handle_request()

    def do_OPTIONS(self):  # noqa: N802
        self._handle_request()


class ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True


class SleepManager:
    def __init__(self, config: Config | None = None, proc: Path = Path("/proc")):
        self.config = config or Config.from_env()
        self.proc = proc
        self.table: dict[int, dict[str, Any]] = {}
        self.cpu_seen: dict[int, tuple[int, float, float, int | None]] = {}
        self.last_web_active = time.monotonic()
        self.web: subprocess.Popen | None = None
        self.preview: subprocess.Popen | None = None
        self.sentinel: ThreadingHTTPServer | None = None
        self._sentinel_ready = threading.Event()
        self.sleeping = False
        self._lock = threading.RLock()
        self._wake_event = threading.Event()
        self._restart_at = 0.0
        self._restart_delay = 1.0

    def _launch(self):
        try:
            if self.web is None or self.web.poll() is not None:
                self.web = subprocess.Popen([
                    "/opt/aionui/aionui-web", "start", "--static-dir", "/opt/aionui/static-wp",
                    "--remote", "--port", str(self.config.port), "--no-open", "--data-dir", "/data/aionui-data",
                ], start_new_session=True)
            if Path("/data/.zp-preview-relay-key").exists() and (self.preview is None or self.preview.poll() is not None):
                origin = os.environ.get("PARTNER_GATEWAY_ORIGIN", "")
                self.preview = subprocess.Popen(["node", "/opt/workpartner/preview/workspace.mjs", origin], start_new_session=True)
            self._restart_delay = 1.0
            self._restart_at = 0.0
        except OSError as error:
            self._restart_at = time.monotonic() + self._restart_delay
            self._restart_delay = min(60.0, self._restart_delay * 2)
            print(f"网页服务启动失败，稍后重试：{error}", file=sys.stderr, flush=True)

    def _stop_one(self, process: subprocess.Popen | None):
        if process is None or process.poll() is not None:
            return
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError:
            return
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            try: process.wait(timeout=1)
            except subprocess.TimeoutExpired: pass

    def stop_services(self):
        self._stop_one(self.web); self._stop_one(self.preview)
        self.web = self.preview = None

    def _wait_ready(self, timeout: float = 30.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if _http_json(f"http://127.0.0.1:{self.config.port}/api/auth/status") is not None:
                return True
            time.sleep(0.2)
        print("轻休眠：网页服务启动超时，继续等待其自行恢复", file=sys.stderr, flush=True)
        return False

    def _sentinel(self):
        try:
            server = ReusableThreadingHTTPServer(("0.0.0.0", self.config.port), WakeHandler)
        except OSError as error:
            print(f"轻休眠：唤醒哨兵绑定失败：{error}", file=sys.stderr, flush=True)
            self._sentinel_ready.set()
            return
        server.manager = self
        WakeHandler.manager = self
        self.sentinel = server
        self._sentinel_ready.set()
        server.serve_forever(poll_interval=0.2)

    def enter_sleep(self):
        with self._lock:
            if self.sleeping or os.environ.get("WP_ORCA") == "1" or aionui_busy(self.config.port):
                return False
            self.stop_services()
            STATE_FILE.write_text('{"sleeping":true,"mode":"light"}')
            self.sleeping = True
            self._sentinel_ready.clear()
            threading.Thread(target=self._sentinel, daemon=True).start()
            self._sentinel_ready.wait(timeout=2)
            if self.sentinel is None:
                self.sleeping = False
                STATE_FILE.unlink(missing_ok=True)
                self._launch()
                return False
            print("轻休眠：网页服务已挂起，保留飞书桥", file=sys.stderr, flush=True)
            return True

    def wake(self):
        with self._lock:
            if not self.sleeping:
                return
            if self.sentinel:
                self.sentinel.shutdown(); self.sentinel.server_close(); self.sentinel = None
            self.sleeping = False
            STATE_FILE.unlink(missing_ok=True)
            self._launch()
            self.last_web_active = time.monotonic()
            print("轻休眠：收到网页访问，正在恢复网页服务", file=sys.stderr, flush=True)
        self._wake_event.set()
        threading.Thread(target=self._wait_ready, daemon=True).start()

    def web_activity(self) -> bool:
        hex_port = f"{self.config.port:04X}"
        for name in ("/proc/net/tcp", "/proc/net/tcp6"):
            try:
                for line in Path(name).read_text().splitlines()[1:]:
                    fields = line.split()
                    if len(fields) >= 4 and fields[1].rsplit(":", 1)[-1].upper() == hex_port and fields[3] == "01":
                        return True
            except OSError:
                pass
        for path in (Path("/data/aionui-data/aionui-backend.db"), Path("/data/aionui-data/aionui-backend.db-wal")):
            try:
                if time.time() - path.stat().st_mtime < self.config.check_interval * 2:
                    return True
            except OSError:
                pass
        return False

    def reap(self, now: float | None = None):
        now = time.monotonic() if now is None else now
        self.table = processes(self.proc)
        for pid in set(self.cpu_seen) - set(self.table):
            self.cpu_seen.pop(pid, None)
        for item in list(self.table.values()):
            if not candidate(item, self.table):
                continue
            previous = self.cpu_seen.get(item["pid"])
            if previous is None:
                self.cpu_seen[item["pid"]] = (item["cpu"], now, now, item.get("starttime"))
                continue
            # Accept the old two-field shape left by older in-memory callers.
            if len(previous) == 2:
                last_cpu, last_sample_time = previous
                idle_since = last_sample_time
                prev_start = None
            elif len(previous) == 3:
                last_cpu, last_sample_time, idle_since = previous
                prev_start = None
            else:
                last_cpu, last_sample_time, idle_since, prev_start = previous
            item_start = item.get("starttime")
            if (item["cpu"] < last_cpu or
                    (item_start is not None and prev_start is not None and item_start != prev_start)):
                self.cpu_seen[item["pid"]] = (item["cpu"], now, now, item_start)
                continue
            dt = now - last_sample_time
            delta_cpu = item["cpu"] - last_cpu
            active = ((dt > 0 and (delta_cpu / _clk_tck()) / dt > self.config.idle_cpu_ratio) or
                      (dt <= 0 and delta_cpu > 0))
            if active:
                self.cpu_seen[item["pid"]] = (item["cpu"], now, now, item_start)
                continue
            self.cpu_seen[item["pid"]] = (item["cpu"], now, idle_since, item_start)
            if now - idle_since < self.config.reap_seconds or _owner_busy(item, self.table, self.config.port):
                continue
            if terminate(item["pid"], proc=self.proc):
                print(f"闲置回收：已结束 {item.get('comm', '进程')}，pid {item['pid']}", file=sys.stderr, flush=True)
                self.cpu_seen.pop(item["pid"], None)

    def run(self):
        def stop(_signum, _frame):
            self.stop_services()
            if self.sentinel:
                self.sentinel.shutdown()
            raise SystemExit(0)
        signal.signal(signal.SIGTERM, stop)
        signal.signal(signal.SIGINT, stop)
        self._launch()
        while True:
            self.reap()
            if not self.sleeping:
                if (self.web is None or self.web.poll() is not None) and time.monotonic() >= self._restart_at:
                    self._launch()
                if self.web_activity():
                    self.last_web_active = time.monotonic()
                elif time.monotonic() - self.last_web_active >= self.config.web_sleep_seconds:
                    self.enter_sleep()
            time.sleep(self.config.check_interval)


def main() -> int:
    if os.environ.get("WP_SLEEP_ENABLED") != "1":
        return 0
    try:
        SleepManager().run()
    except KeyboardInterrupt:
        return 0
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
