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

    def test_idle_reap_only_kills_quiet_owned_candidate(self):
        table = {
            10: {"pid": 10, "ppid": 1, "comm": "cc-connect", "argv0": "cc-connect", "cpu": 1, "cmdline": "cc-connect"},
            11: {"pid": 11, "ppid": 10, "comm": "claude", "argv0": "claude", "cpu": 1, "cmdline": "claude"},
            12: {"pid": 12, "ppid": 10, "comm": "chromium", "argv0": "chromium", "cpu": 5, "cmdline": "chromium"},
            13: {"pid": 13, "ppid": 10, "comm": "cc-connect", "argv0": "cc-connect", "cpu": 1, "cmdline": "cc-connect"},
        }
        manager = sleep.SleepManager(sleep.Config(1, 60, 1, 25808))
        manager.proc = Path(tempfile.mkdtemp())
        manager.cpu_seen[99] = (1, 0)
        active = {**table, 12: {**table[12], "cpu": 6}}
        with patch.object(sleep, "processes", side_effect=[table, active]), patch.object(sleep, "_owner_busy", return_value=False), patch.object(sleep, "terminate") as kill:
            manager.reap(now=0)
            manager.reap(now=2)
        kill.assert_called_once()
        self.assertEqual(kill.call_args.args[0], 11)
        self.assertNotIn(99, manager.cpu_seen)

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
                with urlopen(f"http://127.0.0.1:{config.port}/_wp/sleep/status") as response:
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
