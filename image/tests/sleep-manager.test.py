"""轻休眠管理器和只读探针的无外部依赖测试。"""

import importlib.util
import json
import os
from pathlib import Path
import sqlite3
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
