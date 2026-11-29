#!/usr/bin/env python3
"""Exercise the opt-in Orca supervisor without starting the rest of the image."""

import json
import os
import shlex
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
            # Model the image ENV at entry, independently of the host shell.
            runtime_keys = ("IS_SANDBOX", "ORCA_SERVE_RUNTIME", "DO_NOT_TRACK", "ORCA_TELEMETRY_DISABLED")
            for key in runtime_keys:
                env.pop(key, None)
            dockerfile = (ROOT / "image/Dockerfile").read_text().replace("\\\n", " ")
            for line in dockerfile.splitlines():
                if line.startswith("ENV "):
                    for assignment in shlex.split(line[4:]):
                        key, separator, value = assignment.partition("=")
                        if separator:
                            env[key] = value
            provision = root / 'provision'
            provision.write_text('#!/bin/sh\ntouch "$ORCA_TEST_PROVISIONED"\n')
            provision.chmod(0o755)
            env.update(ORCA_USER_DATA=str(root / "data"), ORCA_LOG_DIR=str(root / "logs"),
                       WP_ORCA_PROVISION_BIN=str(provision), ORCA_TEST_PROVISIONED=str(root / 'provisioned'))
            result = self.run_shell(
                f". {SUPERVISOR}; start_orca_if_enabled; env",
                env,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            for key in runtime_keys:
                self.assertNotIn(key + "=", result.stdout)
            self.assertFalse((root / "data").exists())
            self.assertFalse((root / "logs").exists())
            self.assertFalse((root / "provisioned").exists())

    def test_enabled_switch_passes_options_and_restarts_after_exit(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            calls = root / "calls"
            provision = root / 'provision'
            provision.write_text('#!/bin/sh\ntouch "$ORCA_TEST_PROVISIONED"\nexit 1\n')
            provision.chmod(0o755)
            fake = root / "orca"
            fake.write_text(
                "#!/bin/sh\n"
                "env > \"$ORCA_TEST_CALLS.env\"\n"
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
            runtime_keys = ('IS_SANDBOX', 'ORCA_SERVE_RUNTIME', 'DO_NOT_TRACK', 'ORCA_TELEMETRY_DISABLED')
            for key in runtime_keys:
                env.pop(key, None)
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
            command = (f". {SUPERVISOR}; orca_supervisor_pid=''; start_orca_if_enabled; "
                       f"env > '{root / 'parent.env'}'; sleep 30")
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
                child_env = Path(str(calls) + '.env').read_text()
                for setting in ('ORCA_SERVE_RUNTIME=orcad', 'IS_SANDBOX=1',
                                'DO_NOT_TRACK=1', 'ORCA_TELEMETRY_DISABLED=1'):
                    self.assertIn(setting, child_env.splitlines())
                parent_env = (root / 'parent.env').read_text()
                for key in runtime_keys:
                    self.assertNotIn(key + '=', parent_env)
            finally:
                try:
                    os.killpg(process.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
                process.wait(timeout=5)

    def test_provision_retries_after_a_failure_while_container_runs(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            attempts = root / 'attempts'
            provision = root / 'provision'
            provision.write_text(
                "#!/bin/sh\n"
                "n=0; test -f \"$ORCA_TEST_ATTEMPTS\" && n=$(cat \"$ORCA_TEST_ATTEMPTS\")\n"
                "n=$((n + 1)); printf '%s' \"$n\" > \"$ORCA_TEST_ATTEMPTS\"\n"
                "test \"$n\" -ge 2\n",
                encoding='utf-8')
            provision.chmod(0o755)
            fake = root / 'orca'
            fake.write_text('#!/bin/sh\nexit 0\n', encoding='utf-8')
            fake.chmod(0o755)
            env = os.environ.copy()
            env.update(WP_ORCA='1', WP_ORCA_BIN=str(fake), WP_ORCA_PROVISION_BIN=str(provision),
                       ORCA_TEST_ATTEMPTS=str(attempts), WP_ORCA_PROVISION_RETRY_INITIAL='1',
                       WP_ORCA_PROVISION_RETRY_MAX='2', ORCA_USER_DATA=str(root / 'data'),
                       ORCA_LOG_DIR=str(root / 'logs'))
            process = subprocess.Popen(
                ['bash', '-c', f'. {SUPERVISOR}; start_orca_if_enabled; sleep 2'],
                cwd=ROOT, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                start_new_session=True)
            try:
                deadline = time.monotonic() + 10
                while time.monotonic() < deadline:
                    if attempts.exists() and attempts.read_text() == '2':
                        break
                    time.sleep(0.05)
                self.assertEqual(attempts.read_text(), '2')
            finally:
                if process.poll() is None:
                    os.killpg(process.pid, signal.SIGTERM)
                process.wait(timeout=5)

    def test_orca_wrapper_follows_user_data_override(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            env_file = root / 'env'
            real = root / 'real-orca'
            real.write_text('#!/bin/sh\nprintf %s "$ORCA_USER_DATA_PATH" > "$ORCA_TEST_ENV"\n', encoding='utf-8')
            real.chmod(0o755)
            env = {**os.environ, 'ORCA_REAL_BIN': str(real), 'ORCA_TEST_ENV': str(env_file)}
            result = subprocess.run([str(ROOT / 'image/bin/orca'), 'pair', '--json'], cwd=ROOT,
                                    env=env, check=False, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(env_file.read_text(), '/data/.orca')
            env['ORCA_USER_DATA'] = str(root / 'custom')
            result = subprocess.run([str(ROOT / 'image/bin/orca'), 'pair', '--json'], cwd=ROOT,
                                    env=env, check=False, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(env_file.read_text(), str(root / 'custom'))

    def test_killing_supervisor_stops_orcad_process_group(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            fake = root / "orca"
            fake.write_text(
                "#!/bin/bash\n"
                "echo $$ > \"$ORCA_DAEMON_PID\"\n"
                "(trap 'wait; exit 0' TERM INT; sleep 300 & echo $! > \"$ORCA_GRANDCHILD_PID\"; wait) &\n"
                "child=$!\n"
                "trap 'wait \"$child\"; exit 0' TERM INT\n"
                "echo \"$child\" > \"$ORCA_CHILD_PID\"\n"
                "wait \"$child\"\n",
                encoding="utf-8",
            )
            fake.chmod(0o755)
            env = os.environ.copy()
            env.update(WP_ORCA="1", WP_ORCA_BIN=str(fake), ORCA_USER_DATA=str(root / "data"),
                       ORCA_LOG_DIR=str(root / "logs"), ORCA_DAEMON_PID=str(root / "daemon.pid"),
                       ORCA_CHILD_PID=str(root / "child.pid"), WP_ORCA_PORT="6772")
            env['ORCA_GRANDCHILD_PID'] = str(root / 'grandchild.pid')
            process = subprocess.Popen(
                ["bash", "-c", f". {SUPERVISOR}; start_orca_if_enabled; echo $orca_supervisor_pid > '{root / 'supervisor.pid'}'; wait \"$orca_supervisor_pid\""],
                cwd=ROOT, env=env, start_new_session=True,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
            try:
                deadline = time.monotonic() + 10
                while time.monotonic() < deadline and not (root / "grandchild.pid").exists():
                    time.sleep(0.1)
                self.assertTrue((root / "child.pid").exists())
                supervisor_pid = int((root / "supervisor.pid").read_text())
                pids = [int((root / name).read_text()) for name in ('daemon.pid', 'child.pid', 'grandchild.pid')]
                os.kill(supervisor_pid, signal.SIGTERM)
                process.wait(timeout=15)
                deadline = time.monotonic() + 3
                while time.monotonic() < deadline and any(Path(f'/proc/{pid}').exists() for pid in pids):
                    time.sleep(0.1)
                for pid in [supervisor_pid, *pids]:
                    self.assertFalse(Path(f"/proc/{pid}").exists(), "Orca parent or descendant survived supervisor TERM")
            finally:
                if process.poll() is None:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait(timeout=5)

    def test_eperm_keeps_live_lock_in_data_root(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            data = root / 'data'
            data.mkdir()
            lock = data / 'orcad.lock'
            original = json.dumps({'pid': os.getpid()})
            lock.write_text(original)
            env = {**os.environ, 'WP_ORCA': '1', 'WP_ORCA_BIN': '/bin/true',
                   'ORCA_USER_DATA': str(data), 'ORCA_LOG_DIR': str(root / 'logs')}
            result = self.run_shell(
                f''' . {SUPERVISOR}
kill() {{
  if [ "$1" = -0 ] && [ "$2" = {os.getpid()} ]; then
    echo 'kill: Operation not permitted' >&2
    return 1
  fi
  builtin kill "$@"
}}
start_orca_if_enabled
sleep 0.2
kill -TERM "$orca_supervisor_pid"
wait "$orca_supervisor_pid"
''', env)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('exists but is not signalable', result.stderr)
            self.assertEqual(lock.read_text(), original)


if __name__ == "__main__":
    unittest.main()
