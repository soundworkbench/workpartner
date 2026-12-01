#!/usr/bin/env python3
"""Desktop provisioning and supervisor tests, using the Orca 1.4.281 CLI schema."""
import importlib.util
from importlib.machinery import SourceFileLoader
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]


class DesktopOrcaTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.bin = self.root / 'bin'
        shutil.copytree(ROOT / 'image/bin', self.bin)
        shutil.copytree(ROOT / 'gateway/organization', self.root / 'organization')
        self.org = self.root / 'org'
        self.org.mkdir()
        (self.org / 'organization.json').write_text(json.dumps({'desktop': {'enabled': True}}))
        self.data = self.root / 'data'
        self.soul = self.data / 'bots' / 'bot' / 'SOUL.md'
        self.soul.parent.mkdir(parents=True)
        self.soul.write_bytes('用户人设\r\n保留手工内容\r\n'.encode())
        self.bot = {'id': 'fixture-id', 'name': '工作伙伴', 'agent': 'claude'}
        (self.soul.parent / 'bot.json').write_text(json.dumps(self.bot))
        (self.data / 'default-bot.json').write_text(json.dumps(self.bot))
        self.listener = socket.socket()
        self.listener.bind(('127.0.0.1', 0))
        self.listener.listen(20)
        self.addCleanup(self.listener.close)
        self.port = self.listener.getsockname()[1]
        self.fake = self.root / 'orca'
        self.fake.write_text(f'''#!{sys.executable}
import json, os, sys
from pathlib import Path
root = Path(os.environ['TEST_ROOT'])
args = sys.argv[1:]
with (root / 'calls').open('a') as stream: stream.write(json.dumps(args) + '\\n')
if args[:2] == ['bot', 'list']:
    result = {{'bots': [{self.bot!r}]}}
elif args[:3] == ['bot', 'tools', 'add']:
    if (root / 'fail').exists():
        print('private-response-never-log'); sys.exit(1)
    (root / 'registered').write_text('yes')
    result = {{'tool': {{'name': 'workpartner-desktop'}}}}
elif args[:2] == ['bot', 'tools']:
    own = [{{'name': 'workpartner-desktop', 'detail': 'http://127.0.0.1:{self.port}/mcp'}}] if (root / 'registered').exists() else []
    result = {{'agent': 'claude', 'own': own, 'inherited': [{{'name': 'workpartner-desktop'}}]}}
else:
    sys.exit(1)
print(json.dumps({{'ok': True, 'result': result}}))
''')
        self.fake.chmod(0o700)
        self.env = {**os.environ, 'WP_ORCA': '1', 'WORKPARTNER_ORG_DIR': str(self.org),
                    'PARTNER_INTERNAL_ORIGIN': 'http://127.0.0.1:1',
                    'WP_DESKTOP_MCP_PROXY_PORT': str(self.port), 'ORCA_USER_DATA': str(self.data),
                    'ORCA_PROVISION_LOG': str(self.root / 'provision.log'),
                    'WP_CC_CONNECT_DIR': str(self.root / 'bridge'), 'WP_ORCA_BIN': str(self.fake),
                    'TEST_ROOT': str(self.root), 'ORCA_LOG_DIR': str(self.root / 'logs')}

    def run_provision(self):
        result = subprocess.run([sys.executable, '-I', str(self.bin / 'wp-orca-provision')],
                                env=self.env, capture_output=True, text=True, timeout=15)
        self.assertEqual(result.returncode, 0, result.stderr)
        return result

    def calls(self):
        path = self.root / 'calls'
        return [json.loads(row) for row in path.read_text().splitlines()] if path.exists() else []

    def test_existing_bot_registers_once_preserves_persona_and_replaces_only_marker(self):
        original = self.soul.read_bytes()
        state = (self.data / 'default-bot.json').read_bytes()
        self.run_provision()
        soul = self.soul.read_bytes()
        self.assertTrue(soul.startswith(original))
        for word in ['USER_REJECTED', 'USER_STOPPED', '本机访问设置', '在线设备与权限', '确认框']:
            self.assertIn(word, soul.decode())
        self.run_provision()
        self.assertEqual(self.soul.read_bytes(), soul)
        self.assertEqual((self.data / 'default-bot.json').read_bytes(), state)
        adds = [args for args in self.calls() if args[:3] == ['bot', 'tools', 'add']]
        self.assertEqual(len(adds), 1)
        self.assertEqual(adds[0][3:], [f'http://127.0.0.1:{self.port}/mcp', '--name', 'workpartner-desktop', '--bot', self.bot['name'], '--json'])
        changed = soul.replace('调用本机文件'.encode(), b'outdated') + b'\ncustom tail\n'
        self.soul.write_bytes(changed)
        self.run_provision()
        self.assertEqual(self.soul.read_bytes(), soul + b'\ncustom tail\n')
        self.assertNotIn('private-response-never-log', (self.root / 'provision.log').read_text())

    def test_registration_failure_continues_bridge_and_retries_next_start(self):
        (self.root / 'fail').touch()
        self.run_provision()
        self.assertIn('机器人与飞书桥继续启动', (self.root / 'provision.log').read_text())
        self.assertNotIn('private-response-never-log', (self.root / 'provision.log').read_text())
        (self.root / 'fail').unlink()
        self.run_provision()
        self.assertTrue((self.root / 'registered').exists())
        self.assertEqual(len([args for args in self.calls() if args[:3] == ['bot', 'tools', 'add']]), 2)

    def test_unreachable_proxy_or_disabled_desktop_never_blocks_default_bot(self):
        self.listener.close()
        self.run_provision()
        self.assertFalse((self.root / 'registered').exists())
        self.assertFalse(any(args[:2] == ['bot', 'tools'] for args in self.calls()))
        (self.org / 'organization.json').write_text('{"desktop":{"enabled":false}}')
        original = self.soul.read_bytes()
        self.run_provision()
        self.assertEqual(self.soul.read_bytes(), original)

    def test_new_bot_path_and_failed_attach_still_refresh_bridge(self):
        with mock.patch.dict(os.environ, self.env):
            loader = SourceFileLoader('desktop_provision', str(self.bin / 'wp-orca-provision'))
            spec = importlib.util.spec_from_loader(loader.name, loader)
            module = importlib.util.module_from_spec(spec)
            loader.exec_module(module)
            (self.data / 'default-bot.json').unlink()
            (self.root / 'fail').touch()
            with mock.patch.object(module, 'wait_for_orca', return_value=[]), \
                    mock.patch.object(module, 'provision', return_value=self.bot), \
                    mock.patch.object(module, 'refresh_bridge') as bridge:
                self.assertEqual(module.main(), 0)
                bridge.assert_called_once()
            self.assertTrue((self.data / 'default-bot.json').exists())
            self.assertIn('USER_STOPPED', self.soul.read_text())
            self.assertTrue(any(args[:3] == ['bot', 'tools', 'add'] for args in self.calls()))

    def test_malformed_markers_preserve_all_user_bytes(self):
        self.soul.write_text('custom\n<!-- BEGIN WORKPARTNER DESKTOP -->\nunclosed')
        original = self.soul.read_bytes()
        self.run_provision()
        self.assertEqual(self.soul.read_bytes(), original)
        self.assertTrue((self.root / 'registered').exists())

    def test_supervisor_gates_restarts_exports_and_cleans_child_and_backoff(self):
        # Keep the real --check validation but replace the serving process with a tiny mock.
        proxy = self.bin / 'wp-desktop-mcp-proxy.mjs'
        proxy.write_text('''import fs from 'node:fs';
import { desktopProxySettings } from './wp-desktop-mcp-settings.mjs';
const config = desktopProxySettings();
if (process.argv.includes('--check')) {
  if (config) console.log(config.url); else process.exitCode = 1;
} else {
  fs.appendFileSync(process.env.TEST_ROOT + '/proxy-pids', process.pid + '\\n');
  if (!fs.existsSync(process.env.TEST_ROOT + '/keep-running')) process.exit(7);
  setInterval(() => {}, 1000);
  process.on('SIGTERM', () => process.exit(0));
}
''')
        source = f'. "{self.bin / "orca-supervisor.sh"}"\n'
        for patch in [{'WP_ORCA': '0'}, {'PARTNER_INTERNAL_ORIGIN': ''}]:
            result = subprocess.run(['bash', '-c', source + 'start_desktop_mcp_proxy'],
                                    env={**self.env, **patch}, capture_output=True, timeout=5)
            self.assertEqual(result.returncode, 0)
            self.assertFalse((self.root / 'proxy-pids').exists())
        (self.org / 'organization.json').write_text('{"desktop":{"enabled":false}}')
        subprocess.run(['bash', '-c', source + 'start_desktop_mcp_proxy'], env=self.env, check=True, timeout=5)
        self.assertFalse((self.root / 'proxy-pids').exists())
        (self.org / 'organization.json').write_text('{"desktop":{"enabled":true}}')
        # Run the entrypoint's real cleanup as well as direct supervisor TERM.
        entrypoint = (ROOT / 'image/bin/start.sh').read_text()
        cleanup = entrypoint[entrypoint.index('cleanup() {'):entrypoint.index('# Near the memory limit')]
        command = source + '''bridge_supervisor_pid=''
orca_supervisor_pid=''
orca_provision_pid=''
desktop_mcp_proxy_supervisor_pid=''
''' + cleanup + '''start_orca() { :; }
WP_ORCA_PROVISION_BIN=/bin/true
start_orca_if_enabled
printf '%s' "$WP_DESKTOP_MCP_PROXY_URL" > "$TEST_ROOT/url"
printf '%s' "$desktop_mcp_proxy_supervisor_pid" > "$TEST_ROOT/supervisor-pid"
wait "$desktop_mcp_proxy_supervisor_pid"
'''
        for stop_during_backoff in [False, True]:
            (self.root / 'proxy-pids').unlink(missing_ok=True)
            (self.root / 'keep-running').unlink(missing_ok=True)
            process = subprocess.Popen(['bash', '-c', command], env=self.env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
            try:
                deadline = time.monotonic() + 8
                while not (self.root / 'proxy-pids').exists() and time.monotonic() < deadline:
                    time.sleep(0.02)
                if not stop_during_backoff:
                    (self.root / 'keep-running').touch()
                    while len((self.root / 'proxy-pids').read_text().splitlines()) < 2 and time.monotonic() < deadline:
                        time.sleep(0.02)
                    self.assertGreaterEqual(len((self.root / 'proxy-pids').read_text().splitlines()), 2)
                else:
                    time.sleep(0.1)
                supervisor = int((self.root / 'supervisor-pid').read_text())
                children = Path(f'/proc/{supervisor}/task/{supervisor}/children').read_text().split()
                if stop_during_backoff:
                    process.terminate()
                else:
                    os.kill(supervisor, signal.SIGTERM)
                process.wait(timeout=5)
                for pid in [str(supervisor), *children, *(self.root / 'proxy-pids').read_text().splitlines()]:
                    self.assertFalse(Path(f'/proc/{pid}').exists(), f'orphan process {pid}')
                self.assertEqual((self.root / 'url').read_text(), f'http://127.0.0.1:{self.port}/mcp')
                self.assertIn('retrying in 2s', (self.root / 'logs/desktop-mcp-proxy.log').read_text())
            finally:
                if process.poll() is None:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait()


if __name__ == '__main__':
    unittest.main()
