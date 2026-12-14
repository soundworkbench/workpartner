"""轻休眠管理器和只读探针的无外部依赖测试。"""

import importlib.util
import io
import json
import os
from pathlib import Path
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
from urllib.request import urlopen, Request
from urllib.error import HTTPError


ROOT = Path(__file__).resolve().parents[1]


def load(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / "bin" / (name + ".py"))
    module = importlib.util.module_from_spec(spec); sys.modules[name] = module; spec.loader.exec_module(module); return module


sleep = load("wp-sleep-manager")
probe = load("wp-sleep-probe")


class SleepManagerTest(unittest.TestCase):
    def test_seconds_override_and_range_validation(self):
        with patch.dict(os.environ, {"WP_IDLE_REAP_SECONDS": "1.5", "WP_WEB_SLEEP_SECONDS": "2", "AIONUI_PORT": "1"}, clear=False):
            config = sleep.Config.from_env()
        self.assertEqual(config.reap_seconds, 1.5)
        self.assertEqual(config.web_sleep_seconds, 2)
        self.assertEqual(config.port, 25808)

    def test_idle_cpu_ratio_override_and_range_validation(self):
        for raw, expected in [('0.0', 0.0), ('0.125', 0.125), ('0.5', 0.5), ('-0.1', 0.02),
                              ('0.5001', 0.02), ('invalid', 0.02)]:
            with self.subTest(raw=raw), patch.dict(os.environ, {'WP_IDLE_REAP_CPU_RATIO': raw}, clear=False):
                self.assertEqual(sleep.Config.from_env().idle_cpu_ratio, expected)

    def test_idle_reap_only_kills_quiet_owned_candidate(self):
        table = {
            10: {"pid": 10, "ppid": 1, "comm": "aionui-web", "argv0": "aionui-web", "cpu": 1, "cmdline": "aionui-web"},
            11: {"pid": 11, "ppid": 10, "comm": "claude", "argv0": "claude", "cpu": 1, "cmdline": "claude"},
            12: {"pid": 12, "ppid": 10, "comm": "chromium", "argv0": "chromium", "cpu": 5, "cmdline": "chromium"},
            13: {"pid": 13, "ppid": 10, "comm": "cc-connect", "argv0": "cc-connect", "cpu": 1, "cmdline": "cc-connect"},
        }
        manager = sleep.SleepManager(sleep.Config(1, 60, 1, 25808))
        manager.proc = Path(tempfile.mkdtemp())
        manager.cpu_seen[99] = (1, 0)
        active = {**table, 12: {**table[12], "cpu": 11}}
        with patch.object(sleep, "processes", side_effect=[table, active]), patch.object(sleep, "_owner_busy", return_value=False), patch.object(sleep, "terminate") as kill:
            manager.reap(now=0)
            manager.reap(now=2)
        kill.assert_called_once()
        self.assertEqual(kill.call_args.args[0], 11)
        self.assertNotIn(99, manager.cpu_seen)

    def test_low_cpu_web_engine_is_reaped_after_continuous_idle(self):
        manager = sleep.SleepManager(sleep.Config(60, 60, 1, 25808, 0.02))
        table = {
            1: {"pid": 1, "ppid": 0, "comm": "aionui-web", "argv0": "aionui-web", "cpu": 0, "cmdline": "aionui-web"},
            2: {"pid": 2, "ppid": 1, "comm": "claude", "argv0": "claude", "cpu": 0, "cmdline": "claude"},
        }
        samples = []
        for timestamp, cpu in ((0, 0), (20, 10), (40, 20), (61, 30)):
            samples.append({1: table[1], 2: {**table[2], "cpu": cpu}})
        with patch.object(sleep, "processes", side_effect=samples), patch.object(sleep, "_owner_busy", return_value=False), patch.object(sleep, "terminate", return_value=True) as kill:
            for timestamp in (0, 20, 40, 61):
                manager.reap(now=timestamp)
        kill.assert_called_once_with(2, proc=manager.proc)

    def test_active_web_engine_resets_idle_timer(self):
        manager = sleep.SleepManager(sleep.Config(60, 60, 1, 25808, 0.02))
        parent = {"pid": 1, "ppid": 0, "comm": "aioncore", "argv0": "aioncore", "cpu": 0, "cmdline": "aioncore"}
        samples = [{1: parent, 2: {"pid": 2, "ppid": 1, "comm": "claude", "argv0": "claude", "cpu": cpu, "cmdline": "claude"}} for cpu in (0, 100, 200)]
        with patch.object(sleep, "processes", side_effect=samples), patch.object(sleep, "_owner_busy", return_value=False), patch.object(sleep, "terminate") as kill:
            manager.reap(now=0); manager.reap(now=20); manager.reap(now=61)
        kill.assert_not_called()

    def test_cc_connect_descendants_and_unrelated_pid1_descendants_are_skipped(self):
        bridge = {"pid": 10, "ppid": 1, "comm": "cc-connect", "argv0": "cc-connect", "cpu": 0, "cmdline": "cc-connect"}
        claude = {"pid": 11, "ppid": 10, "comm": "claude", "argv0": "claude", "cpu": 0, "cmdline": "claude"}
        browser = {"pid": 12, "ppid": 10, "comm": "chromium", "argv0": "chromium", "cpu": 0, "cmdline": "chromium"}
        bash = {"pid": 20, "ppid": 1, "comm": "bash", "argv0": "bash", "cpu": 0, "cmdline": "bash"}
        child = {"pid": 21, "ppid": 20, "comm": "claude", "argv0": "claude", "cpu": 0, "cmdline": "claude"}
        self.assertFalse(sleep.candidate(claude, {10: bridge, 11: claude}))
        self.assertFalse(sleep.candidate(browser, {10: bridge, 12: browser}))
        self.assertFalse(sleep.candidate(child, {1: {"pid": 1, "ppid": 0, "comm": "init", "argv0": "init", "cpu": 0, "cmdline": "init"}, 20: bash, 21: child}))

    def test_orphan_browser_is_candidate(self):
        browser = {"pid": 12, "ppid": 1, "comm": "chromium", "argv0": "chromium", "cpu": 0, "cmdline": "chromium"}
        self.assertTrue(sleep.candidate(browser, {12: browser}))
        self.assertFalse(sleep._owner_busy(browser, {12: browser}, 25808))

    def test_orphan_playwright_services_are_not_candidates(self):
        for argv0, cmdline in (
            ("node", "node /data/work/playwright-crawl.js"),
            ("npx", "npx @playwright/mcp --port 8931"),
        ):
            with self.subTest(cmdline=cmdline):
                item = {"pid": 12, "ppid": 1, "comm": argv0, "argv0": argv0, "cpu": 0, "cmdline": cmdline}
                self.assertFalse(sleep.candidate(item, {12: item}))

    def test_pid_reuse_with_lower_cpu_resets_idle_timer(self):
        manager = sleep.SleepManager(sleep.Config(60, 60, 1, 25808, 0.02))
        parent = {"pid": 1, "ppid": 0, "comm": "aioncore", "argv0": "aioncore", "cpu": 0, "cmdline": "aioncore"}
        samples = [
            {1: parent, 2: {"pid": 2, "ppid": 1, "comm": "claude", "argv0": "claude", "cpu": 100, "starttime": 10, "cmdline": "claude"}},
            {1: parent, 2: {"pid": 2, "ppid": 1, "comm": "claude", "argv0": "claude", "cpu": 100, "starttime": 10, "cmdline": "claude"}},
            {1: parent, 2: {"pid": 2, "ppid": 1, "comm": "claude", "argv0": "claude", "cpu": 1, "starttime": 10, "cmdline": "claude"}},
        ]
        with patch.object(sleep, "processes", side_effect=samples), patch.object(sleep, "_owner_busy", return_value=False), patch.object(sleep, "terminate") as kill:
            manager.reap(now=0); manager.reap(now=50); manager.reap(now=59)
        kill.assert_not_called()
        self.assertEqual(manager.cpu_seen[2], (1, 59, 59, 10))

    def test_pid_reuse_with_changed_starttime_resets_idle_timer(self):
        manager = sleep.SleepManager(sleep.Config(60, 60, 1, 25808, 0.02))
        parent = {"pid": 1, "ppid": 0, "comm": "aioncore", "argv0": "aioncore", "cpu": 0, "cmdline": "aioncore"}
        samples = [
            {1: parent, 2: {"pid": 2, "ppid": 1, "comm": "claude", "argv0": "claude", "cpu": 0, "starttime": 10, "cmdline": "claude"}},
            {1: parent, 2: {"pid": 2, "ppid": 1, "comm": "claude", "argv0": "claude", "cpu": 0, "starttime": 10, "cmdline": "claude"}},
            {1: parent, 2: {"pid": 2, "ppid": 1, "comm": "claude", "argv0": "claude", "cpu": 0, "starttime": 20, "cmdline": "claude"}},
        ]
        with patch.object(sleep, "processes", side_effect=samples), patch.object(sleep, "_owner_busy", return_value=False), patch.object(sleep, "terminate") as kill:
            manager.reap(now=0); manager.reap(now=50); manager.reap(now=59)
        kill.assert_not_called()
        self.assertEqual(manager.cpu_seen[2], (0, 59, 59, 20))

    def test_terminate_uses_only_safe_process_groups(self):
        gone = lambda _proc: {}
        with patch.object(sleep.os, "getpgid", return_value=123), patch.object(sleep.os, "getpgrp", return_value=1), patch.object(sleep.os, "killpg") as killpg, patch.object(sleep.os, "kill") as kill:
            self.assertTrue(sleep.terminate(123, processes_fn=gone, wait=0))
        self.assertEqual(killpg.call_args_list, [unittest.mock.call(123, sleep.signal.SIGTERM),
                                                  unittest.mock.call(123, sleep.signal.SIGKILL)])
        kill.assert_not_called()
        with patch.object(sleep.os, "getpgid", return_value=1), patch.object(sleep.os, "getpgrp", return_value=1), patch.object(sleep.os, "kill") as kill:
            self.assertTrue(sleep.terminate(123, processes_fn=gone, wait=0))
        self.assertEqual(kill.call_args_list, [unittest.mock.call(123, sleep.signal.SIGTERM),
                                               unittest.mock.call(123, sleep.signal.SIGKILL)])
        with patch.object(sleep.os, "getpgid", return_value=456), patch.object(sleep.os, "getpgrp", return_value=1), patch.object(sleep.os, "killpg") as killpg, patch.object(sleep.os, "kill") as kill:
            self.assertTrue(sleep.terminate(123, processes_fn=gone, wait=0))
        killpg.assert_not_called()
        self.assertEqual(kill.call_args_list, [unittest.mock.call(123, sleep.signal.SIGTERM),
                                               unittest.mock.call(123, sleep.signal.SIGKILL)])

    def test_terminate_treats_process_gone_before_sigkill_as_success(self):
        with patch.object(sleep.os, "getpgid", return_value=1), patch.object(sleep.os, "getpgrp", return_value=1), patch.object(sleep.os, "kill", side_effect=[None, ProcessLookupError]):
            self.assertTrue(sleep.terminate(123, processes_fn=lambda _proc: {123: {"state": "R"}}, wait=0))

    def test_bridge_busy_checks_each_session_state_with_encoded_query(self):
        socket_path = "/data/.cc-connect/data/run/api.sock"
        calls = []
        responses = {
            "/sessions": [
                {"project": "my project", "session_key": "key/a"},
                {"project": "second", "session_key": "two"},
            ],
            "/assistant/state?project=my+project&session_key=key%2Fa": {"busy": False},
            "/assistant/state?project=second&session_key=two": {"busy": False},
        }

        def get(url, **kwargs):
            calls.append((url, kwargs))
            return responses.get(url)

        with patch.object(sleep, "_http_json", side_effect=get):
            self.assertFalse(sleep.bridge_busy())
        self.assertEqual([url for url, _ in calls], list(responses))
        self.assertTrue(all(kwargs == {"unix_socket": socket_path} for _, kwargs in calls))

    def test_aionui_busy_checks_non_finished_conversation_runtime(self):
        calls = []
        responses = {
            "http://127.0.0.1:25808/api/conversations?limit=10000": {
                "data": {"items": [
                    {"id": "finished/one", "status": "finished"},
                    {"id": "active/one", "status": "running"},
                ]}
            },
            "http://127.0.0.1:25808/api/conversations/active%2Fone": {
                "data": {"runtime": {"is_processing": False}}
            },
        }

        def get(url, **kwargs):
            calls.append(url)
            return responses.get(url)

        with patch.object(sleep, "_http_json", side_effect=get):
            self.assertFalse(sleep.aionui_busy(25808))
        self.assertEqual(calls, [
            "http://127.0.0.1:25808/api/conversations?limit=10000",
            "http://127.0.0.1:25808/api/conversations/active%2Fone",
        ])

        responses["http://127.0.0.1:25808/api/conversations/active%2Fone"] = {
            "data": {"runtime": {"is_processing": True}}
        }
        with patch.object(sleep, "_http_json", side_effect=get):
            self.assertTrue(sleep.aionui_busy(25808))

    def test_stop_one_terminates_process_group(self):
        process = type("Process", (), {"pid": 123, "poll": lambda self: None, "wait": lambda self, timeout: None})()
        with patch.object(sleep.os, "killpg") as killpg:
            sleep.SleepManager()._stop_one(process)
        killpg.assert_called_once_with(123, sleep.signal.SIGTERM)

    def test_sentinel_reuses_addresses(self):
        self.assertTrue(sleep.ReusableThreadingHTTPServer.allow_reuse_address)

    def test_sentinel_reports_status_and_wakes_on_regular_request(self):
        with tempfile.TemporaryDirectory() as directory:
            state = sleep.STATE_FILE
            state.unlink(missing_ok=True)
            config = sleep.Config(1, 60, 1, 0)
            # Allocate a free unprivileged port for the test.
            import socket
            sock = socket.socket(); sock.bind(("127.0.0.1", 0)); config = sleep.Config(1, 60, 1, sock.getsockname()[1]); sock.close()
            manager = sleep.SleepManager(config)
            manager._launch = lambda: None
            with patch.object(sleep, "aionui_busy", return_value=False):
                self.assertTrue(manager.enter_sleep())
            try:
                with urlopen(f"http://127.0.0.1:{config.port}/_sleep_status") as response:
                    self.assertEqual(response.status, 200)
                    self.assertEqual(json.loads(response.read()), {"sleeping": True, "mode": "light"})
                request = Request(f"http://127.0.0.1:{config.port}/wake")
                try: urlopen(request)
                except Exception as error: self.assertIn("503", str(error))
                for _ in range(30):
                    if not manager.sleeping: break
                    time.sleep(0.02)
                self.assertFalse(manager.sleeping)

                # Gateway login is a POST and must wake the sleeping service too.
                with patch.object(sleep, "aionui_busy", return_value=False):
                    self.assertTrue(manager.enter_sleep())
                request = Request(
                    f"http://127.0.0.1:{config.port}/login",
                    data=b'{"username":"admin"}', method="POST",
                )
                try:
                    urlopen(request)
                except HTTPError as error:
                    self.assertEqual(error.code, 503)
                    self.assertEqual(error.headers["X-WP-Waking"], "1")
                    self.assertEqual(error.headers["Cache-Control"], "no-store")
                    self.assertEqual(json.loads(error.read()), {"message": "网页正在唤醒，请稍候"})
                else:
                    self.fail("POST /login unexpectedly succeeded")
                for _ in range(30):
                    if not manager.sleeping: break
                    time.sleep(0.02)
                self.assertFalse(manager.sleeping)
            finally:
                if manager.sentinel:
                    manager.sentinel.shutdown()
                state.unlink(missing_ok=True)

    def test_web_recycle_threshold_from_cgroup_and_env(self):
        mib = sleep.MIB
        with tempfile.TemporaryDirectory() as directory:
            cgroup = Path(directory)
            default_cfg = sleep.Config()
            # Missing memory.max falls back to 1536 MiB.
            self.assertEqual(sleep.web_recycle_threshold(default_cfg, cgroup), 1536 * mib)
            (cgroup / "memory.max").write_text("max\n")
            self.assertEqual(sleep.web_recycle_threshold(default_cfg, cgroup), 1536 * mib)
            # 2 GiB -> clamped up to 1024 MiB.
            (cgroup / "memory.max").write_text(f"{2048 * mib}\n")
            self.assertEqual(sleep.web_recycle_threshold(default_cfg, cgroup), 1024 * mib)
            # 4 GiB -> 35% = 1433 MiB.
            (cgroup / "memory.max").write_text(f"{4096 * mib}\n")
            self.assertEqual(sleep.web_recycle_threshold(default_cfg, cgroup), int(4096 * mib * 0.35))
            # 6 GiB -> clamped down to 1536 MiB.
            (cgroup / "memory.max").write_text(f"{6144 * mib}\n")
            self.assertEqual(sleep.web_recycle_threshold(default_cfg, cgroup), 1536 * mib)

            with patch.dict(os.environ, {
                "WP_WEB_MAX_RSS_MIB": "512",
                "WP_WEB_RECYCLE_CONFIRM_CYCLES": "3",
                "WP_WEB_RECYCLE_COOLDOWN_SECONDS": "180",
                "WP_WEB_RECYCLE_LIMIT_RATIO": "0.4",
            }, clear=False):
                cfg = sleep.Config.from_env()
            self.assertEqual(sleep.web_recycle_threshold(cfg, cgroup), 512 * mib)
            self.assertEqual(cfg.web_recycle_confirm_cycles, 3)
            self.assertEqual(cfg.web_recycle_cooldown_seconds, 180.0)
            self.assertEqual(cfg.web_recycle_limit_ratio, 0.4)

            with patch.dict(os.environ, {
                "WP_WEB_MAX_RSS_MIB": "invalid",
                "WP_WEB_RECYCLE_CONFIRM_CYCLES": "0",
                "WP_WEB_RECYCLE_COOLDOWN_SECONDS": "-5",
            }, clear=False):
                bad_cfg = sleep.Config.from_env()
            self.assertIsNone(bad_cfg.web_max_rss_bytes)
            self.assertEqual(bad_cfg.web_recycle_confirm_cycles, 2)
            self.assertEqual(bad_cfg.web_recycle_cooldown_seconds, 300.0)

    def test_web_backend_rss_excludes_engines_tools_and_bridge(self):
        mib = sleep.MIB
        table = {
            1: {"pid": 1, "ppid": 0, "comm": "start.sh", "argv0": "start.sh", "state": "S", "rss": 20 * mib, "cmdline": "start.sh"},
            10: {"pid": 10, "ppid": 1, "comm": "aionui-web", "argv0": "aionui-web", "state": "S", "rss": 100 * mib, "cmdline": "aionui-web"},
            11: {"pid": 11, "ppid": 10, "comm": "aioncore", "argv0": "aioncore", "state": "S", "rss": 1400 * mib, "cmdline": "aioncore"},
            12: {"pid": 12, "ppid": 11, "comm": "claude", "argv0": "claude", "state": "S", "rss": 2000 * mib, "cmdline": "claude"},
            13: {"pid": 13, "ppid": 12, "comm": "python3", "argv0": "python3", "state": "S", "rss": 1500 * mib, "cmdline": "python3 grep aioncore"},
            14: {"pid": 14, "ppid": 11, "comm": "chromium", "argv0": "chromium", "state": "S", "rss": 800 * mib, "cmdline": "chromium"},
            20: {"pid": 20, "ppid": 1, "comm": "cc-connect", "argv0": "cc-connect", "state": "S", "rss": 500 * mib, "cmdline": "cc-connect"},
            21: {"pid": 21, "ppid": 20, "comm": "aioncore", "argv0": "aioncore", "state": "S", "rss": 300 * mib, "cmdline": "aioncore"},
            30: {"pid": 30, "ppid": 1, "comm": "aioncore", "argv0": "aioncore", "state": "S", "rss": 900 * mib, "cmdline": "aioncore"},
        }
        # Only managed web root (pid 10) and its direct aioncore (pid 11) count.
        self.assertEqual(sleep.web_backend_rss(table, web_pid=10), 1500 * mib)
        # Verify _stat parses /proc/<pid>/statm into rss bytes.
        with tempfile.TemporaryDirectory() as directory:
            entry = Path(directory) / "42"
            entry.mkdir()
            (entry / "stat").write_text("42 (aioncore) S 10 10 10 0 -1 0 0 0 0 0 5 6 0 0 20 0 1 0 123 0 0\n")
            (entry / "cmdline").write_bytes(b"/opt/aionui/aioncore\0--serve\0")
            pages = (128 * mib) // sleep._page_size()
            (entry / "statm").write_text(f"{pages} {pages} 0\n")
            parsed = sleep._stat(entry)
        self.assertEqual(parsed["rss"], pages * sleep._page_size())

    def test_web_memory_recycle_after_two_consecutive_cycles_ignores_web_activity(self):
        mib = sleep.MIB
        cfg = sleep.Config(1, 60, 30, 25808, web_max_rss_bytes=1024 * mib, web_recycle_confirm_cycles=2, web_recycle_cooldown_seconds=300)
        manager = sleep.SleepManager(cfg)
        old_web = type("FakeWeb", (), {"pid": 10, "poll": lambda self: None})()
        preview = type("FakePreview", (), {"pid": 99, "poll": lambda self: None})()
        new_web = type("FakeWeb", (), {"pid": 20, "poll": lambda self: None})()
        manager.web = old_web
        manager.preview = preview

        high = {
            10: {"pid": 10, "ppid": 1, "comm": "aionui-web", "argv0": "aionui-web", "state": "S", "cpu": 0, "rss": 100 * mib, "cmdline": "aionui-web"},
            11: {"pid": 11, "ppid": 10, "comm": "aioncore", "argv0": "aioncore", "state": "S", "cpu": 0, "rss": 1100 * mib, "cmdline": "aioncore"},
        }
        low = {
            10: {**high[10], "rss": 80 * mib},
            11: {**high[11], "rss": 200 * mib},
        }
        stopped = []
        launched = []
        manager._stop_one = lambda proc: stopped.append(proc)

        def fake_launch():
            launched.append(True)
            manager.web = new_web

        manager._launch = fake_launch
        stderr = io.StringIO()
        with patch.object(sleep, "aionui_busy", return_value=False), \
                patch.object(manager, "web_activity", return_value=True), \
                patch.object(sys, "stderr", stderr):
            # Single spike then dip resets consecutive count.
            self.assertFalse(manager.check_web_memory(now=0, table=high))
            self.assertFalse(manager.check_web_memory(now=30, table=low))
            self.assertEqual(stopped, [])
            # Two consecutive high cycles trigger gentle recycle even when web_activity() is True.
            self.assertFalse(manager.check_web_memory(now=60, table=high))
            self.assertTrue(manager.check_web_memory(now=90, table=high))

        self.assertEqual(stopped, [old_web])
        self.assertEqual(len(launched), 1)
        self.assertIs(manager.web, new_web)
        self.assertIs(manager.preview, preview)
        self.assertIn("1200 MiB", stderr.getvalue())
        self.assertIn("1024 MiB", stderr.getvalue())
        self.assertIn("循环符号链接", stderr.getvalue())

    def test_web_memory_recycle_defers_while_busy_or_active_engine(self):
        mib = sleep.MIB
        cfg = sleep.Config(1, 60, 30, 25808, idle_cpu_ratio=0.02, web_max_rss_bytes=1024 * mib,
                           web_recycle_confirm_cycles=2, web_recycle_cooldown_seconds=300)
        manager = sleep.SleepManager(cfg)
        web = type("FakeWeb", (), {"pid": 10, "poll": lambda self: None})()
        manager.web = web
        stopped = []
        launched = []
        manager._stop_one = lambda proc: stopped.append(proc)
        manager._launch = lambda: (launched.append(True), setattr(manager, "web", type("NewWeb", (), {"pid": 20, "poll": lambda self: None})()))

        # Case 1: aionui_busy() True defers without interrupting, then recycles once idle.
        high_only = {
            10: {"pid": 10, "ppid": 1, "comm": "aionui-web", "argv0": "aionui-web", "state": "S", "cpu": 0, "rss": 100 * mib, "cmdline": "aionui-web"},
            11: {"pid": 11, "ppid": 10, "comm": "aioncore", "argv0": "aioncore", "state": "S", "cpu": 0, "rss": 1200 * mib, "cmdline": "aioncore"},
        }
        with patch.object(sleep, "aionui_busy", side_effect=[True, False]), patch.object(sys, "stderr", io.StringIO()):
            self.assertFalse(manager.check_web_memory(now=0, table=high_only))
            self.assertFalse(manager.check_web_memory(now=30, table=high_only))
            self.assertTrue(manager.pending_recycle)
            self.assertEqual(stopped, [])
            self.assertTrue(manager.check_web_memory(now=60, table=high_only))
            self.assertFalse(manager.pending_recycle)
        self.assertEqual(len(stopped), 1)
        self.assertEqual(len(launched), 1)

        # Case 2: active engine tool child under web subtree defers even when aionui_busy() is False.
        manager2 = sleep.SleepManager(cfg)
        manager2.web = type("FakeWeb", (), {"pid": 10, "poll": lambda self: None})()
        stopped2 = []
        manager2._stop_one = lambda proc: stopped2.append(proc)
        manager2._launch = lambda: setattr(manager2, "web", type("NewWeb", (), {"pid": 30, "poll": lambda self: None})())

        def make_table(tool_cpu):
            return {
                10: {"pid": 10, "ppid": 1, "comm": "aionui-web", "argv0": "aionui-web", "state": "S", "cpu": 0, "rss": 100 * mib, "cmdline": "aionui-web"},
                11: {"pid": 11, "ppid": 10, "comm": "aioncore", "argv0": "aioncore", "state": "S", "cpu": 0, "rss": 1200 * mib, "cmdline": "aioncore"},
                12: {"pid": 12, "ppid": 11, "comm": "claude", "argv0": "claude", "state": "S", "cpu": 10, "starttime": 5, "rss": 200 * mib, "cmdline": "claude"},
                13: {"pid": 13, "ppid": 12, "comm": "python3", "argv0": "python3", "state": "R", "cpu": tool_cpu, "starttime": 6, "rss": 150 * mib, "cmdline": "python3"},
            }

        with patch.object(sleep, "aionui_busy", return_value=False), patch.object(sys, "stderr", io.StringIO()):
            self.assertFalse(manager2.check_web_memory(now=0, table=make_table(0)))
            # Tool child consumed 300 ticks in 30s (10% CPU > 2%) -> active, must defer.
            self.assertFalse(manager2.check_web_memory(now=30, table=make_table(300)))
            self.assertTrue(manager2.pending_recycle)
            self.assertEqual(stopped2, [])
            # Tool child now idle -> recycles immediately.
            self.assertTrue(manager2.check_web_memory(now=60, table=make_table(300)))
            self.assertFalse(manager2.pending_recycle)
        self.assertEqual(len(stopped2), 1)

    def test_web_memory_recycle_cooldown_and_repeat_alert(self):
        mib = sleep.MIB
        cfg = sleep.Config(1, 60, 30, 25808, web_max_rss_bytes=1024 * mib,
                           web_recycle_confirm_cycles=2, web_recycle_cooldown_seconds=300)
        manager = sleep.SleepManager(cfg)
        manager.web = type("FakeWeb", (), {"pid": 10, "poll": lambda self: None})()
        recycles = []
        manager._stop_one = lambda proc: recycles.append(proc.pid)
        manager._launch = lambda: setattr(manager, "web", type("FakeWeb", (), {"pid": 10, "poll": lambda self: None})())
        high = {
            10: {"pid": 10, "ppid": 1, "comm": "aionui-web", "argv0": "aionui-web", "state": "S", "cpu": 0, "rss": 1200 * mib, "cmdline": "aionui-web"},
        }
        stderr = io.StringIO()
        with patch.object(sleep, "aionui_busy", return_value=False), patch.object(sys, "stderr", stderr):
            self.assertFalse(manager.check_web_memory(now=0, table=high))
            self.assertTrue(manager.check_web_memory(now=30, table=high))
            self.assertEqual(len(recycles), 1)
            # During cooldown (t < 330), high RSS must not restart repeatedly.
            self.assertFalse(manager.check_web_memory(now=60, table=high))
            self.assertFalse(manager.check_web_memory(now=90, table=high))
            self.assertFalse(manager.check_web_memory(now=329, table=high))
            self.assertEqual(len(recycles), 1)
            # After cooldown expires (t >= 330), repeated exceedance triggers with repeat warning.
            self.assertTrue(manager.check_web_memory(now=330, table=high))
            self.assertEqual(len(recycles), 2)
        self.assertIn("重复超限告警", stderr.getvalue())

    def test_web_memory_recycle_skipped_while_sleeping(self):
        mib = sleep.MIB
        cfg = sleep.Config(1, 60, 30, 25808, web_max_rss_bytes=1024 * mib, web_recycle_confirm_cycles=1)
        manager = sleep.SleepManager(cfg)
        manager.sleeping = True
        manager.web = None
        called = []
        manager._launch = lambda: called.append(True)
        self.assertFalse(manager.check_web_memory(now=0, table={}))
        self.assertEqual(called, [])

    def test_auto_relaunch_after_unexpected_web_exit_and_rapid_crash_backoff(self):
        cfg = sleep.Config(1, 60, 30, 25808)
        manager = sleep.SleepManager(cfg)
        proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"], start_new_session=True)
        self.addCleanup(lambda: (proc.kill(), proc.wait()) if proc.poll() is None else None)
        manager.web = proc
        # Pretend the process has been running for 200 seconds before watchdog kills it.
        manager._web_started_at = time.monotonic() - 200.0
        launched = []

        def fake_launch():
            launched.append(time.monotonic())
            replacement = type("FreshWeb", (), {
                "pid": 99999,
                "poll": lambda self: None,
                "wait": lambda self, timeout=None: time.sleep(timeout or 0),
            })()
            manager.web = replacement
            manager._web_started_at = time.monotonic()

        manager._launch = fake_launch
        os.killpg(proc.pid, signal.SIGTERM)
        proc.wait(timeout=2)
        started = time.monotonic()
        with patch.object(sys, "stderr", io.StringIO()):
            manager._wait_next_tick(0.3)
        self.assertEqual(len(launched), 1)
        self.assertLess(launched[0] - started, 0.5)

        # Rapid crash (<10s uptime) applies exponential backoff rather than tight looping.
        crashed = type("CrashedWeb", (), {"pid": 55, "poll": lambda self: 1})()
        manager.web = crashed
        manager._web_started_at = 100.0
        manager._restart_delay = 1.0
        manager._restart_at = 0.0
        launched.clear()
        with patch.object(sys, "stderr", io.StringIO()):
            self.assertFalse(manager.ensure_web_running(now=100.5))
            self.assertEqual(launched, [])
            self.assertAlmostEqual(manager._restart_at, 101.5)
            self.assertEqual(manager._restart_delay, 2.0)
            # Before backoff expires, still skips.
            self.assertFalse(manager.ensure_web_running(now=101.0))
            self.assertEqual(launched, [])
            # Once backoff expires, relaunches.
            self.assertTrue(manager.ensure_web_running(now=101.5))
            self.assertEqual(len(launched), 1)

    def test_stop_web_cleans_up_aioncore_in_separate_process_group_and_respects_starttime(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            proc_dir = root / "proc"
            proc_dir.mkdir()
            child_script = root / "stuck_aioncore.py"
            child_script.write_text(
                "import os, signal, time\n"
                "signal.signal(signal.SIGTERM, signal.SIG_IGN)\n"
                "print(os.getpid(), flush=True)\n"
                "time.sleep(60)\n"
            )
            wrapper = root / "web_split_pgrp.py"
            wrapper.write_text(
                "import os, subprocess, sys, time\n"
                "py = os.environ['HOLD_PYTHON']\n"
                "child = subprocess.Popen(['aioncore', sys.argv[1]], executable=py,\n"
                "                         env=os.environ, stdout=subprocess.PIPE, text=True,\n"
                "                         start_new_session=True)\n"
                "child_pid = int(child.stdout.readline())\n"
                "print(os.getpid(), child_pid, flush=True)\n"
                "time.sleep(60)\n"
            )
            web_root = subprocess.Popen(
                ["aionui-web", str(wrapper), str(child_script)],
                executable=sys.executable,
                env={**os.environ, "HOLD_PYTHON": sys.executable},
                stdout=subprocess.PIPE, text=True, start_new_session=True,
            )
            root_pid, child_pid = map(int, web_root.stdout.readline().split())

            def cleanup():
                for pid in (child_pid, root_pid):
                    try:
                        os.kill(pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                if web_root.poll() is None:
                    web_root.wait(timeout=3)
                web_root.stdout.close()

            self.addCleanup(cleanup)
            self.assertEqual(os.getpgid(root_pid), root_pid)
            self.assertEqual(os.getpgid(child_pid), child_pid)
            self.assertNotEqual(os.getpgid(child_pid), root_pid)
            os.symlink(f"/proc/{root_pid}", proc_dir / str(root_pid))
            os.symlink(f"/proc/{child_pid}", proc_dir / str(child_pid))

            manager = sleep.SleepManager(sleep.Config(1, 60, 30, 25808), proc=proc_dir)
            manager.web = web_root
            stderr = io.StringIO()
            with patch.object(sys, "stderr", stderr):
                manager._stop_web(leftover_wait=0.2)
            self.assertEqual(web_root.wait(timeout=3), -signal.SIGTERM)
            deadline = time.monotonic() + 2.0
            while time.monotonic() < deadline:
                try:
                    os.kill(child_pid, 0)
                except ProcessLookupError:
                    break
                time.sleep(0.05)
            with self.assertRaises(ProcessLookupError):
                os.kill(child_pid, 0)
            self.assertIn("SIGTERM->SIGKILL", stderr.getvalue())

        # Starttime mismatch (PID reuse) must never signal the new process.
        manager2 = sleep.SleepManager(sleep.Config(1, 60, 30, 25808))
        manager2.web = type("FakeWeb", (), {"pid": 100, "poll": lambda self: None})()
        manager2._stop_one = lambda _proc: None
        before = {
            100: {"pid": 100, "ppid": 1, "comm": "aionui-web", "argv0": "aionui-web", "state": "S", "starttime": 50, "cmdline": "aionui-web"},
            500: {"pid": 500, "ppid": 100, "comm": "aioncore", "argv0": "aioncore", "state": "S", "starttime": 100, "cmdline": "aioncore"},
        }
        after = {
            500: {"pid": 500, "ppid": 1, "comm": "aioncore", "argv0": "aioncore", "state": "S", "starttime": 200, "cmdline": "aioncore"},
        }
        with patch.object(sleep, "processes", side_effect=[before, after]), \
                patch.object(sleep.os, "kill") as kill_mock:
            manager2._stop_web(leftover_wait=0.1)
        kill_mock.assert_not_called()


class ProbeTest(unittest.TestCase):
    def test_probe_detects_bridge_cron_and_latest_activity(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); data = root / "bridge"; aio = root / "aionui"; data.mkdir(); aio.mkdir()
            config = root / "config.toml"
            config.write_text('[[projects]]\n[[projects.platforms]]\ntype = "feishu"\n')
            (data / "session.log").write_text("x")
            (data / "jobs.json").write_text(json.dumps({"jobs": [{"enabled": True, "schedule": "* * * * *"}]}))
            db = aio / "aionui-backend.db"; sqlite3.connect(db).close()
            with patch.object(probe, "CONFIG", config), patch.object(probe, "DATA", data), patch.object(probe, "AIONUI", aio), patch.object(probe, "STATE", root / "state"):
                result = {"hasFeishuBridge": probe.has_feishu_bridge(), "hasActiveCron": probe.has_active_cron(), "lastActivityTs": probe.last_activity(), "sleeping": False}
            self.assertTrue(result["hasFeishuBridge"]); self.assertTrue(result["hasActiveCron"]); self.assertIsInstance(result["lastActivityTs"], int)


if __name__ == "__main__":
    unittest.main()
