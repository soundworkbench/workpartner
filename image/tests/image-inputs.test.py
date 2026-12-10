"""Check official source repacking, references, licenses and instruction preservation."""
import gzip
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import shutil
import sys
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


def module(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / 'bin' / (name + '.py'))
    loaded = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(loaded)
    return loaded


skills = module('wp-feishu-skills')
instructions = module('wp-sync-instructions')
spec = importlib.util.spec_from_file_location('download_inputs', ROOT.parent / 'tools/download-inputs.py')
downloads = importlib.util.module_from_spec(spec)
spec.loader.exec_module(downloads)


class InputsTest(unittest.TestCase):
    def test_orca_and_bridge_inputs_are_pinned_to_offline_fixtures(self):
        lock = json.loads((ROOT / 'third-party.lock.json').read_text())
        entries = {entry['destination']: entry for entry in lock['artifacts']}
        self.assertEqual(entries['cc-connect']['version'], '2.4.0')
        self.assertEqual(entries['cc-connect']['sha256'], '16c7e4073fd91773a1744f7ae2ae8a4bb3dae51b9ab1cd4cce54a2ce087948d9')
        self.assertEqual(entries['cc-connect']['bytes'], 57340088)
        orca = entries['orca']
        self.assertEqual((orca['version'], orca['format'], orca['stripComponents']), ('1.4.281', 'tar', 1))
        self.assertEqual(orca['sha256'], '5076e46d55d4221e55d2b3eec307be37c1f55a645b6535bb4b2fef378a759620')
        self.assertEqual(orca['bytes'], 71915437)
        web = entries['orca-web']
        self.assertEqual((web['version'], web['format']), ('1.4.281', 'deb-renderer'))
        self.assertEqual(web['sha256'], '5155625ba9320909b43092e764c5e0b7fd6d2f175b55d1b458590e5bd116742d')
        self.assertEqual(web['bytes'], 225495568)
        self.assertEqual(web['manifestSha256'], '3c8cb4680065f23ccbacd5ee26b6cec962af943133b97caa8e9cbf5e0506001f')
        for path, digest in ((Path('/tmp/orca-inputs/cc-connect-v2.4.0-linux-amd64'), entries['cc-connect']['sha256']),
                             (Path('/tmp/orca-inputs/orca-server-linux-x64.tar.gz'), orca['sha256'])):
            if path.is_file():
                import hashlib
                with path.open('rb') as payload:
                    self.assertEqual(hashlib.file_digest(payload, 'sha256').hexdigest(), digest)

    def test_orca_manifest_and_file_tampering_fail_offline_and_build_verification(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            pkg = root / 'pkg'
            entries = []
            for name, relative in (('orca', 'orca'), ('orca-web', 'orca/out/web')):
                target = pkg / relative
                target.mkdir(parents=True)
                (target / 'web-index.html').write_text('original')
                entry = {'destination': name, 'sha256': 'a' * 64, 'bytes': 8}
                downloads.write_manifest(target, entry, entry['sha256'])
                manifest = target / '.orca-content-manifest.json'
                entry['manifestSha256'] = hashlib.sha256(manifest.read_bytes()).hexdigest()
                entries.append(entry)
            (pkg / 'cc-connect').write_bytes(b'bridge fixture')
            entries.append({'destination': 'cc-connect', 'format': 'file', 'version': 'test',
                            'sha256': hashlib.sha256(b'bridge fixture').hexdigest()})
            (root / 'image').mkdir()
            (root / 'tools').mkdir()
            lock = root / 'image/third-party.lock.json'
            lock.write_text(json.dumps({'artifacts': entries}))
            shutil.copy(ROOT / 'build.sh', root / 'image/build.sh')
            shutil.copy(ROOT.parent / 'tools/download-inputs.py', root / 'tools/download-inputs.py')
            self.assertTrue(downloads.verify_orca(lock, pkg))
            web = pkg / 'orca/out/web'
            (web / 'web-index.html').write_text('tampered')
            with self.assertRaisesRegex(ValueError, 'replaced or damaged'):
                downloads.verify_orca(lock, pkg)
            # Rewriting the adjacent manifest must not authorize new bytes.
            downloads.write_manifest(web, entries[1], entries[1]['sha256'])
            commands = [
                [sys.executable, str(root / 'tools/download-inputs.py'), str(lock), str(pkg), '--verify-orca'],
                ['bash', str(root / 'image/build.sh'), str(pkg)],
            ]
            for command in commands:
                with self.subTest(command=command[0]):
                    result = subprocess.run(command, env={**os.environ, 'PKG': str(pkg)},
                                            capture_output=True, text=True, timeout=15)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn('Orca manifest SHA-256 mismatch', result.stderr)

    def test_baseline_install_preserves_personal_settings_and_is_repeatable(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            settings = root / 'settings.json'
            settings.write_text(json.dumps({'model': 'personal', 'permissions': {'allow': ['Read']},
                                            'hooks': {'PreToolUse': [{'matcher': 'Bash', 'hooks': [
                                                {'type': 'command', 'command': 'personal-hook'}]}]}}))
            for _ in range(2):
                subprocess.run(['bash', str(ROOT / 'agent-baseline/install.sh'), str(root), '/data/.claude/hooks'],
                               check=True, capture_output=True)
                current = json.loads(settings.read_text())
                self.assertEqual(current['model'], 'personal')
                self.assertEqual(current['permissions'], {'allow': ['Read']})
                bash = next(entry for entry in current['hooks']['PreToolUse'] if entry['matcher'] == 'Bash')
                self.assertEqual(len(bash['hooks']), 4)
                self.assertEqual(bash['hooks'][0]['command'], 'personal-hook')
                for hook, filename in zip(bash['hooks'][1:], (
                        'no-long-sleep.py', 'no-blocking-foreground.py', 'no-repeat-poll.py')):
                    self.assertTrue(hook['command'].endswith('/' + filename), hook['command'])
                self.assertTrue((root / 'hooks/no-long-sleep.py').is_file())

    def upstream(self, path, files):
        with tarfile.open(path, 'w:gz') as archive:
            for name, data in files.items():
                entry = tarfile.TarInfo('upstream-commit/' + name)
                entry.size = len(data)
                archive.addfile(entry, io.BytesIO(data))

    def test_pack_is_repeatable_and_retains_only_skills_and_licenses(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            sources = [root / 'one.tgz', root / 'two.tgz']
            self.upstream(sources[0], {'skills/lark-doc/SKILL.md': b'official document skill',
                                     'skills/lark-doc/references/read.md': b'reference', 'LICENSE': b'license one',
                                     'main.go': b'not a skill'})
            self.upstream(sources[1], {'skills/meegle/SKILL.md': b'project skill', 'LICENSE': b'license two'})
            first, second = root / 'first.tgz', root / 'second.tgz'
            skills.pack(sources, first)
            skills.pack(sources, second)
            self.assertEqual(first.read_bytes(), second.read_bytes())
            with tarfile.open(first) as bundle:
                self.assertEqual(set(bundle.getnames()), {'lark-doc/SKILL.md', 'lark-doc/references/read.md',
                                                         'meegle/SKILL.md', 'LICENSE-lark', 'LICENSE-meegle'})
            destination = root / 'skills'
            skills.install(first, destination)
            self.assertEqual((destination / 'lark-doc/references/read.md').read_bytes(), b'reference')
            self.assertEqual((destination / 'LICENSE-meegle').read_bytes(), b'license two')
            self.assertEqual(json.loads((destination / '.wp-feishu-skills.json').read_text()), ['feishu', 'lark-doc', 'meegle'])
            self.assertEqual((destination / 'feishu/SKILL.md').read_bytes(), (ROOT / 'home/feishu-SKILL.md').read_bytes())
            custom = root / 'policy.md'
            custom.write_text('organization policy')
            skills.install(first, destination, custom)
            self.assertEqual((destination / 'feishu/SKILL.md').read_text(), 'organization policy')

    def test_invalid_archive_does_not_write_files(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / 'bad.tgz'
            self.upstream(source, {'../escape': b'bad'})
            with self.assertRaises(ValueError):
                skills.install(source, root / 'skills')
            self.assertEqual(list((root / 'skills').iterdir()), [])

    def test_instruction_block_update_keeps_personal_bytes_and_history(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            work = root / 'work'
            work.mkdir()
            template = root / 'CLAUDE.md'
            template.write_bytes((ROOT / 'home/CLAUDE.md').read_bytes())
            personal = b'Personal instructions\r\nKeep this exactly.\r\n'
            target = work / 'CLAUDE.md'
            target.write_bytes(personal)
            instructions.sync(template, work, 'Colleague', memory_bytes=3 * 2 ** 30)
            self.assertTrue(target.read_bytes().startswith(personal))
            first = target.read_bytes()
            instructions.sync(template, work, 'Colleague', memory_bytes=3 * 2 ** 30)
            self.assertEqual(target.read_bytes(), first)
            self.assertTrue((work / 'AGENTS.md').is_symlink())

    def test_released_instruction_block_upgrades_and_renders_personal_budget(self):
        source = ROOT / 'home/CLAUDE.md'
        for memory, expected in ((3 * 2 ** 30, (3072, 512)), (2 ** 30, (1024, 512))):
            with self.subTest(memory=memory), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                history = json.loads((ROOT / 'bin/legacy-instructions.json').read_text())
                target = root / 'CLAUDE.md'
                old = history[-1]['template'].replace('__NAME__', 'Colleague').encode()
                target.write_bytes(b'Personal prefix\r\n' + old + b'Personal suffix\r\n')
                target.chmod(0o640)
                (root / 'AGENTS.md').write_bytes(b'Own agent instructions\r\n')
                instructions.sync(source, root, 'Colleague', memory_bytes=memory)
                updated = target.read_bytes()
                old_span, new_span = instructions.block_span(old), instructions.block_span(updated)
                self.assertEqual(updated[:new_span[0]], b'Personal prefix\r\n' + old[:old_span[0]])
                self.assertEqual(updated[new_span[1]:], old[old_span[1]:] + b'Personal suffix\r\n')
                rendered = updated.decode()
                self.assertIn(f'内存上限为 {expected[0]} MiB', rendered)
                self.assertIn(f'后台任务最多使用 {expected[1]} MiB', rendered)
                for text in (
                    '同一轮里等它们全部完成',
                    '不要用睡眠或轮询',
                    '同时最多运行 3 个',
                    '互相独立的工作用子代理并行处理',
                    '查网页优先用自带的网页搜索',
                    '容器内置的无头浏览器（Chromium/Playwright）',
                    '每次只开一个实例、用完立即关闭',
                ):
                    self.assertEqual(rendered.count(text), 1)
                self.assertNotIn('不要自己写脚本抓网页', rendered)
                self.assertNotIn('__MEMORY', rendered)
                metadata = target.stat()
                instructions.sync(source, root, 'Colleague', memory_bytes=memory)
                self.assertEqual(target.stat(), metadata)
                self.assertEqual((root / 'AGENTS.md').read_bytes(), b'Own agent instructions\r\n')
                self.assertEqual(target.stat().st_mode & 0o777, 0o640)

    def test_memory_budget_uses_effective_container_limit_then_deployment_setting(self):
        with tempfile.TemporaryDirectory() as temporary:
            limit = Path(temporary) / 'memory.max'
            env = {'PARTNER_MEMORY_BYTES': str(3 * 2 ** 30)}
            limit.write_text(str(8 * 2 ** 30))
            self.assertEqual(instructions.memory_budget(env, [limit]), 8 * 2 ** 30)
            limit.write_text('max')
            self.assertEqual(instructions.memory_budget(env, [limit]), 3 * 2 ** 30)
            limit.unlink()
            self.assertEqual(instructions.memory_budget(env, [limit]), 3 * 2 ** 30)


if __name__ == '__main__':
    unittest.main()
