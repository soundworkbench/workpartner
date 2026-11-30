#!/usr/bin/env python3
"""Real Orca 1.4.281 + web renderer + Chromium; no simulated RPC or browser."""
import json
import importlib.util
from importlib.machinery import SourceFileLoader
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
SCRIPT = ROOT / 'image/bin/wp-orca-provision'
ORCA = os.environ.get('ORCA_REAL_BIN') or os.environ.get('ORCA_BIN')
CHROMIUM = os.environ.get('WP_ORCA_CHROMIUM') or shutil.which('chromium')


def load_provision_module():
    loader = SourceFileLoader('wp_orca_provision', str(SCRIPT))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class OrcaProvisionPathTest(unittest.TestCase):
    def test_orca_cli_receives_data_root(self):
        module = load_provision_module()
        with tempfile.TemporaryDirectory(prefix='wp-orca-env-test-') as directory:
            root = Path(directory)
            fake = root / 'fake-orca'
            record = root / 'received-path'
            fake.write_text(
                f'#!{sys.executable}\n'
                'import json, os\n'
                f'open({str(record)!r}, "w").write(os.environ["ORCA_USER_DATA_PATH"])\n'
                'print(json.dumps({"ok": True, "result": {}}))\n',
                encoding='utf-8')
            fake.chmod(0o700)
            original_orca = module.ORCA
            module.ORCA = str(fake)
            try:
                with mock.patch.dict(os.environ, {}, clear=False):
                    os.environ.pop('ORCA_USER_DATA_PATH', None)
                    os.environ['ORCA_USER_DATA'] = str(root / 'user-data')
                    module.run_json([module.ORCA])
                    self.assertEqual(record.read_text(), str(root / 'user-data'))

                    os.environ.pop('ORCA_USER_DATA', None)
                    module.run_json([module.ORCA])
                    self.assertEqual(record.read_text(), '/data/.orca')
            finally:
                module.ORCA = original_orca

    def test_remove_device_uses_default_data_root_without_home_config(self):
        module = load_provision_module()
        with tempfile.TemporaryDirectory(prefix='wp-orca-path-test-') as directory:
            root = Path(directory)
            registry = root / 'orca-devices.json'
            registry.write_text(json.dumps([{'deviceId': 'temporary'},
                                            {'deviceId': 'other'}]))
            with mock.patch.dict(os.environ, {'ORCA_USER_DATA': '',
                                              'ORCA_USER_DATA_PATH': ''},
                                 clear=False):
                self.assertEqual(module.orca_data_root(), Path('/data/.orca'))
            real_path = module.Path

            def redirected_path(value):
                return root if value == '/data/.orca' else real_path(value)

            with mock.patch.dict(os.environ, {'HOME': str(root / 'home'),
                                              'ORCA_USER_DATA': '',
                                              'ORCA_USER_DATA_PATH': ''},
                                 clear=False), \
                    mock.patch.object(module, 'Path', side_effect=redirected_path):
                module.remove_device('temporary')
            self.assertEqual(json.loads(registry.read_text()), [{'deviceId': 'other'}])
            self.assertFalse((root / 'home').exists())

    def test_remove_device_uses_orca_user_data_override(self):
        module = load_provision_module()
        with tempfile.TemporaryDirectory(prefix='wp-orca-path-test-') as directory:
            root = Path(directory)
            data = root / 'data'
            data.mkdir()
            registry = data / 'orca-devices.json'
            registry.write_text(json.dumps([{'deviceId': 'temporary'},
                                            {'deviceId': 'other'}]))
            home = root / 'home'
            with mock.patch.dict(os.environ, {'HOME': str(home),
                                              'ORCA_USER_DATA': str(data),
                                              'ORCA_USER_DATA_PATH': str(root / 'ignored')},
                                 clear=False):
                module.remove_device('temporary')
            self.assertEqual(json.loads(registry.read_text()), [{'deviceId': 'other'}])
            self.assertFalse(home.exists())


@unittest.skipUnless(ORCA and Path(ORCA).is_file() and CHROMIUM,
                     'Orca 1.4.281 package and Chromium are unavailable')
class OrcaProvisionTest(unittest.TestCase):
    def setUp(self):
        version = subprocess.run([str(ORCA), '--version'], capture_output=True, text=True, timeout=10, check=True)
        self.assertEqual(version.stdout.strip(), '1.4.281')
        self.temp = tempfile.TemporaryDirectory(prefix='wp-orca-provision-test-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.home, self.data, self.org = [self.root / name for name in ('home', 'data', 'org')]
        for path in (self.home, self.data, self.org):
            path.mkdir()
        self.settings = {'feishuBridge': True}
        self.write_org()
        with socket.socket() as probe:
            probe.bind(('0.0.0.0', 0))
            port = probe.getsockname()[1]
        host = socket.gethostbyname(socket.gethostname())
        self.env = dict(os.environ, HOME=str(self.home), ORCA_USER_DATA=str(self.data),
                        ORCA_USER_DATA_PATH=str(self.data),
                        WORKPARTNER_ORG_DIR=str(self.org), WP_ORCA='1', WP_ORCA_PORT=str(port),
                        WP_ORCA_LOCAL_HOST=host, WP_ORCA_ADDRESS='wss://example.invalid/_wp/orca/',
                        WP_ORCA_BIN=str(ORCA), WP_ORCA_CHROMIUM=str(CHROMIUM),
                        ORCA_PROVISION_LOG=str(self.root / 'provision.log'),
                        WP_CC_CONNECT_DIR=str(self.root / 'bridge'),
                        PARTNER_BRIDGE_MODEL='fixture-claude', PARTNER_DEFAULT_EFFORT='high',
                        ORCA_SERVE_SUPERVISOR_APP_ROOT=str(Path(ORCA).resolve().parent.parent))
        for key in ('ORCA_PAIRING_CODE', 'ORCA_ENVIRONMENT'):
            self.env.pop(key, None)
        self.provision_env = dict(self.env)
        self.provision_env.pop('ORCA_USER_DATA_PATH', None)
        self.server_log = (self.root / 'server.log').open('w')
        self.addCleanup(self.server_log.close)
        # The supervisor's filter excludes the initial pairing offer from logs.
        self.server = subprocess.Popen(
            ['bash', '-c', '"$WP_ORCA_BIN" serve --bind "$WP_ORCA_LOCAL_HOST" --port "$WP_ORCA_PORT" '
             '--pairing-address "$WP_ORCA_LOCAL_HOST" --refuse-public 2>&1 | '
             "sed -u -E '/[Pp]airing[[:space:]_-]*[Uu][Rr][Ll]|[Ww]eb client [Uu][Rr][Ll]:|pairing=/d'"],
            env=self.env, stdout=self.server_log, stderr=subprocess.STDOUT, start_new_session=True)
        self.addCleanup(self.stop, self.server)
        deadline = time.monotonic() + 45
        while time.monotonic() < deadline:
            try:
                if self.bots() == []:
                    break
            except (subprocess.SubprocessError, ValueError, KeyError):
                time.sleep(0.3)
        else:
            self.fail('orcad did not become ready')

    def write_org(self):
        (self.org / 'organization.json').write_text(json.dumps({'features': {'orca': self.settings}}))

    def bots(self):
        result = subprocess.run([str(ORCA), 'bot', 'list', '--json'], env=self.env,
                                capture_output=True, text=True, timeout=5, check=True)
        return json.loads(result.stdout)['result']['bots']

    def provision(self, success=True):
        output = (self.root / 'helper.log').open('w')
        with output:
            process = subprocess.Popen([str(SCRIPT)], env=self.provision_env, stdout=output,
                                       stderr=subprocess.STDOUT, start_new_session=True)
            peak = 0
            deadline = time.monotonic() + 180
            try:
                while process.poll() is None and time.monotonic() < deadline:
                    peak = max(peak, self.pss(process.pid))
                    time.sleep(0.1)
                self.assertIsNotNone(process.poll(), 'provision timed out')
                self.assertEqual(process.returncode, 0 if success else 1,
                                 (self.root / 'provision.log').read_text())
            finally:
                self.stop(process)
        self.assertLess(peak, 1024 * 1024, 'provision process tree exceeded 1 GiB PSS')
        return peak

    def test_first_run_idempotence_persona_revocation_and_bridge(self):
        base = Path(self.env['WP_CC_CONNECT_DIR'])
        base.mkdir()
        (base / 'run').mkdir()
        os.mkfifo(base / 'run/restart.fifo')
        control = os.open(base / 'run/restart.fifo', os.O_RDWR | os.O_NONBLOCK)
        self.addCleanup(os.close, control)
        (base / 'config.toml').write_text('[[projects]]\nname="main"\n[projects.agent]\ntype="claudecode"\n')
        peak = self.provision()
        self.assertEqual(os.read(control, 1024), b'restart\n')
        bots = self.bots()
        self.assertEqual([bot['name'] for bot in bots], ['工作伙伴'])
        self.assertEqual(bots[0]['agent'], 'claude')
        # Read Orca's generated artifacts; only the owner web client writes the bot.
        souls = list((self.data / 'bots').glob('*/SOUL.md'))
        self.assertEqual(len(souls), 1)
        soul = souls[0].read_text()
        self.assertIn('飞书消息的回复只写在最终消息里', soul)
        self.assertIn('不要调用 orchestration reply', soul)
        state = self.data / 'default-bot.json'
        before = state.read_bytes()
        self.assertEqual(json.loads(before)['id'], bots[0]['id'])
        self.assertTrue(json.loads(before)['createdAt'])
        self.assertEqual(state.stat().st_mode & 0o777, 0o600)
        import tomllib
        agent = tomllib.loads((base / 'config.toml').read_text())['projects'][0]['agent']
        self.assertEqual(agent['type'], 'orca')
        self.assertEqual(agent['options']['bot_id'], bots[0]['id'])
        self.provision()
        self.assertEqual(len(self.bots()), 1)
        self.assertEqual(state.read_bytes(), before)
        with self.assertRaises(BlockingIOError):
            os.read(control, 1024)
        self.settings['defaultBot'] = {'name': '后来修改的组织名称'}
        self.write_org()
        self.provision()
        self.assertEqual(len(self.bots()), 1, 'saved bot id must win over organization rename')
        self.assertEqual(state.read_bytes(), before)
        registry = self.data / 'orca-devices.json'
        self.assertEqual(len(json.loads(registry.read_bytes())), 0, 'temporary devices remain')
        self.assertFalse((self.data / 'provision-device.json').exists())
        log = (self.root / 'provision.log').read_text()
        for forbidden in ('orca://', '#pairing=', 'devicePublicKey', 'token', 'ticket'):
            self.assertNotIn(forbidden, log)
        print(f'first=1 second=1 renamed-config=1 agent=claude devices=0 peak_pss_mib={peak / 1024:.1f}', flush=True)

    def test_custom_name_and_browser_failure_retries(self):
        self.settings['defaultBot'] = {'name': '测试工作伙伴'}
        self.write_org()
        self.provision_env['WP_ORCA_CHROMIUM'] = '/missing/chromium'
        self.provision(success=False)
        self.assertEqual(len(self.bots()), 0)
        self.assertFalse((self.data / 'default-bot.json').exists())
        registry = self.data / 'orca-devices.json'
        self.assertEqual(len(json.loads(registry.read_bytes())), 0)
        self.provision_env['WP_ORCA_CHROMIUM'] = str(CHROMIUM)
        with (self.root / 'interrupted.log').open('w') as output:
            process = subprocess.Popen([str(SCRIPT)], env=self.provision_env, stdout=output,
                                       stderr=subprocess.STDOUT, start_new_session=True)
            try:
                deadline = time.monotonic() + 15
                while time.monotonic() < deadline and not (self.data / 'provision-device.json').exists():
                    time.sleep(0.02)
                self.assertTrue((self.data / 'provision-device.json').exists())
                process.terminate()
                self.assertEqual(process.wait(timeout=10), 1)
            finally:
                self.stop(process)
        self.assertEqual(len(json.loads(registry.read_bytes())), 0)
        self.assertEqual(len(self.bots()), 0)
        self.provision()
        self.assertEqual([bot['name'] for bot in self.bots()], ['测试工作伙伴'])
        # Recover a lost marker after creation without duplicating the bot.
        (self.data / 'default-bot.json').unlink()
        self.provision()
        self.assertEqual(len(self.bots()), 1)
        state = self.data / 'default-bot.json'
        state.write_text(json.dumps({'id': 'deleted-bot'}))
        self.provision()
        self.assertEqual(json.loads(state.read_bytes())['id'], self.bots()[0]['id'])

    @staticmethod
    def pss(pid):
        entries = {}
        for path in Path('/proc').glob('[0-9]*/status'):
            try:
                fields = dict(line.split(':', 1) for line in path.read_text().splitlines() if ':' in line)
                entries[int(path.parent.name)] = (int(fields['PPid']), int(fields.get('VmRSS', '0 kB').split()[0]))
            except (OSError, ValueError, KeyError):
                pass
        descendants = {pid}
        while True:
            children = {child for child, (parent, _) in entries.items() if parent in descendants}
            if children <= descendants:
                break
            descendants |= children
        total = 0
        for child in descendants:
            try:
                for line in Path(f'/proc/{child}/smaps_rollup').read_text().splitlines():
                    if line.startswith('Pss:'):
                        total += int(line.split()[1])
            except (OSError, ValueError):
                pass
        return total

    @staticmethod
    def stop(process):
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGTERM)
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait(timeout=5)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            try:
                os.killpg(process.pid, 0)
            except ProcessLookupError:
                return
            time.sleep(0.1)
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


if __name__ == '__main__':
    suite = unittest.TestSuite([
        unittest.defaultTestLoader.loadTestsFromTestCase(OrcaProvisionPathTest),
        unittest.defaultTestLoader.loadTestsFromTestCase(OrcaProvisionTest),
    ])
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    print(f'tests={result.testsRun} failures={len(result.failures)} errors={len(result.errors)} skipped={len(result.skipped)}')
    raise SystemExit(not result.wasSuccessful())
