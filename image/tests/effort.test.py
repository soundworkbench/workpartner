"""Reasoning effort persistence stays bounded and preserves unrelated settings."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import tomllib
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]


def load(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / 'bin' / (name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


effort = load('wp-effort')
bridge_model = ROOT / 'bin' / 'wp-bridge-model.py'
class EffortTest(unittest.TestCase):
    def test_get_normalizes_legacy_values_and_set_is_atomic(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); claude = root / 'settings.json'; codex = root / 'config.toml'
            claude.write_text(json.dumps({'model': 'fixture', 'effortLevel': 'xhigh', 'other': True}))
            codex.write_text('model = "fixture"\nother = true\nmodel_reasoning_effort = "max"\n')
            with mock.patch.object(effort, 'CLAUDE', claude), mock.patch.object(effort, 'CODEX', codex):
                self.assertEqual(effort.current(), 'high')
                effort.update_claude('low'); effort.update_codex('low')
            self.assertEqual(json.loads(claude.read_text())['other'], True)
            parsed = tomllib.loads(codex.read_text())
            self.assertEqual(parsed['model_reasoning_effort'], 'low')
            self.assertTrue(parsed['other'])

    def test_set_updates_top_level_when_profiles_repeat_the_same_key_and_prevalidates_both_files(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); claude = root / 'settings.json'; codex = root / 'config.toml'
            original_claude = json.dumps({'effortLevel': 'medium', 'keep': 1}) + '\n'
            claude.write_text(original_claude)
            codex.write_text('model_reasoning_effort = "medium"\n[profiles.fast]\nmodel_reasoning_effort = "low"\n')
            with mock.patch.object(effort, 'CLAUDE', claude), mock.patch.object(effort, 'CODEX', codex):
                effort.update_both('high')
            parsed = tomllib.loads(codex.read_text())
            self.assertEqual(parsed['model_reasoning_effort'], 'high')
            self.assertEqual(parsed['profiles']['fast']['model_reasoning_effort'], 'low')
            self.assertEqual(json.loads(claude.read_text())['effortLevel'], 'high')

            claude.write_text(original_claude)
            codex.write_text('[profiles.fast]\nmodel_reasoning_effort = "low"\ninvalid = [\n')
            with mock.patch.object(effort, 'CLAUDE', claude), mock.patch.object(effort, 'CODEX', codex):
                with self.assertRaises((ValueError, tomllib.TOMLDecodeError)):
                    effort.update_both('high')
            self.assertEqual(claude.read_text(), original_claude)

    def test_bridge_effort_set_rejects_out_of_range_and_keeps_config_valid(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); (root / 'data' / 'run').mkdir(parents=True)
            (root / 'config.toml').write_text('''data_dir = "{data}"\n[[projects]]\nname = "person"\n[projects.agent.options]\nmodel = "fixture"\nreasoning_effort = "medium"\n'''.format(data=root / 'data'))
            env = dict(os.environ, WP_CC_CONNECT_DIR=str(root))
            bad = subprocess.run(['python3', '-I', str(bridge_model), 'effort-set', 'max'], env=env, capture_output=True, text=True)
            self.assertNotEqual(bad.returncode, 0)
            good = subprocess.run(['python3', '-I', str(bridge_model), 'effort-set', 'low'], env=env, capture_output=True, text=True)
            self.assertEqual(good.returncode, 0)
            self.assertEqual(tomllib.loads((root / 'config.toml').read_text())['projects'][0]['agent']['options']['reasoning_effort'], 'low')


if __name__ == '__main__':
    unittest.main()
