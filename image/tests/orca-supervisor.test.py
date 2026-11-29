#!/usr/bin/env python3
"""Exercise the opt-in Orca supervisor without starting the rest of the image."""

import json
import os
import signal
import subprocess
import tempfile
import time
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
SUPERVISOR = ROOT / "image" / "bin" / "orca-supervisor.sh"


class OrcaSupervisorTest(unittest.TestCase):
    def run_shell(self, command, env, timeout=15):
        return subprocess.run(
            ["bash", "-c", command], cwd=ROOT, env=env,
            text=True, capture_output=True, timeout=timeout, check=False,
        )

    def test_unset_switch_does_not_create_orca_directories(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            env = os.environ.copy()
            env.pop("WP_ORCA", None)
            provision = root / 'provision'
            provision.write_text('#!/bin/sh\ntouch "$ORCA_TEST_PROVISIONED"\n')
            provision.chmod(0o755)
            env.update(ORCA_USER_DATA=str(root / "data"), ORCA_LOG_DIR=str(root / "logs"),
                       WP_ORCA_PROVISION_BIN=str(provision), ORCA_TEST_PROVISIONED=str(root / 'provisioned'))
            result = self.run_shell(
                f". {SUPERVISOR}; start_orca_if_enabled",
                env,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertFalse((root / "data").exists())
            self.assertFalse((root / "logs").exists())
            self.assertFalse((root / "provisioned").exists())

    def test_enabled_switch_passes_options_and_restarts_after_exit(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            calls = root / "calls"
            provision = root / "provision"
            provision.write_text('#!/bin/sh\ntouch "$ORCA_TEST_PROVISIONED"\nexit 1\n')
            provision.chmod(0o755)
            fake = root / "orca"
            fake.write_text(
                "#!/bin/sh\n"
                "printf '%s\\n' \"$*\" >> \"$ORCA_TEST_CALLS\"\n"
                "echo 'Pairing URL: redacted'\n"
                "exit 7\n",
                encoding="utf-8",
            )
            fake.chmod(0o755)
            data_root = root / "data"
            data_root.mkdir()
            stale = data_root / "orcad.lock"
            stale.write_text(json.dumps({"pid": 99999999}), encoding="utf-8")
            env = os.environ.copy()
            env.update(
                WP_ORCA="1",
                WP_ORCA_PROVISION_BIN=str(provision),
                ORCA_TEST_PROVISIONED=str(root / "provisioned"),
                WP_ORCA_BIN=str(fake),
                WP_ORCA_PORT="6771",
                WP_ORCA_ADDRESS="wss://example.invalid/_wp/orca/",
                ORCA_USER_DATA=str(data_root),
                ORCA_LOG_DIR=str(root / "logs"),
                ORCA_TEST_CALLS=str(calls),
            )
            command = f". {SUPERVISOR}; orca_supervisor_pid=''; start_orca_if_enabled; sleep 30"
            process = subprocess.Popen(
                ["bash", "-c", command], cwd=ROOT, env=env,
                start_new_session=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
            try:
                deadline = time.monotonic() + 12
                while time.monotonic() < deadline and (not calls.exists() or len(calls.read_text().splitlines()) < 2):
                    time.sleep(0.1)
                self.assertTrue(calls.exists())
                self.assertTrue((root / "provisioned").exists())
                call_lines = calls.read_text(encoding="utf-8").splitlines()
                self.assertGreaterEqual(len(call_lines), 2)
                self.assertIn("serve --bind ", call_lines[0])
                self.assertIn("--port 6771", call_lines[0])
                self.assertIn("--pairing-address wss://example.invalid/_wp/orca/", call_lines[0])
                self.assertIn("--refuse-public", call_lines[0])
                log = root / "logs" / "serve.log"
                self.assertTrue(log.exists())
                self.assertNotIn("Pairing URL:", log.read_text(encoding="utf-8"))
                self.assertFalse(stale.exists())
            finally:
                try:
                    os.killpg(process.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
                process.wait(timeout=5)

    def test_killing_supervisor_stops_orcad_process_group(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            fake = root / "orca"
            fake.write_text(
                "#!/bin/bash\n"
                "(trap 'exit 0' TERM INT; echo $$ > \"$ORCA_DAEMON_PID\"; while :; do sleep 1; done) &\n"
                "child=$!\n"
                "echo \"$child\" > \"$ORCA_CHILD_PID\"\n"
                "wait \"$child\"\n",
                encoding="utf-8",
            )
            fake.chmod(0o755)
            env = os.environ.copy()
            env.update(WP_ORCA="1", WP_ORCA_BIN=str(fake), ORCA_USER_DATA=str(root / "data"),
                       ORCA_LOG_DIR=str(root / "logs"), ORCA_DAEMON_PID=str(root / "daemon.pid"),
                       ORCA_CHILD_PID=str(root / "child.pid"), WP_ORCA_PORT="6772")
            process = subprocess.Popen(
                ["bash", "-c", f". {SUPERVISOR}; start_orca_if_enabled; echo $orca_supervisor_pid > '{root / 'supervisor.pid'}'; wait \"$orca_supervisor_pid\""],
                cwd=ROOT, env=env, start_new_session=True,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
            try:
                deadline = time.monotonic() + 10
                while time.monotonic() < deadline and not (root / "child.pid").exists():
                    time.sleep(0.1)
                self.assertTrue((root / "child.pid").exists())
                supervisor_pid = int((root / "supervisor.pid").read_text())
                os.kill(supervisor_pid, signal.SIGTERM)
                process.wait(timeout=10)
                child_pid = int((root / "child.pid").read_text())
                for _ in range(30):
                    if not Path(f"/proc/{child_pid}").exists():
                        break
                    time.sleep(0.1)
                self.assertFalse(Path(f"/proc/{child_pid}").exists(), "daemon-entry survived supervisor TERM")
            finally:
                if process.poll() is None:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait(timeout=5)


if __name__ == "__main__":
    unittest.main()
