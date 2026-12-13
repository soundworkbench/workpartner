"""Exercise template, onboarding, startup and administrator migration behavior."""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import tomllib
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]


def module(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / 'bin' / (name + '.py'))
    loaded = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(loaded)
    return loaded


bridge = module('wp-bridge-defaults')
onboard = module('feishu-onboard')
ENV = {'PARTNER_BRIDGE_MODEL': 'fixture-claude', 'PARTNER_DEFAULT_EFFORT': 'high'}


class BridgeDefaultsTest(unittest.TestCase):
    def test_scoped_wildcard_matches_only_its_provider(self):
        self.assertEqual(bridge.model_names('mp-codex/*'), {'mp-codex/*', 'codex/*'})
        self.assertNotIn('*', bridge.model_names('mp-codex/*'))
        self.assertTrue(bridge.allowed(['mp-codex/*'], 'codex/gpt-6.1-sol'))
        self.assertFalse(bridge.allowed(['mp-codex/*'], 'claude/claude-opus-5-5'))

    def test_orca_bridge_conditions_and_disabled_bytes(self):
        source = self.template().replace(b'__CLAUDE_MODEL__', b'fixture-claude') \
            .replace(b'__EFFORT__', b'high')
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            org, data = root / 'organization', root / 'orca'
            org.mkdir(); data.mkdir()
            target, baseline = root / 'config.toml', root / 'baseline.toml'
            baseline.write_bytes(source)
            bridge.migrate(baseline, ENV['PARTNER_BRIDGE_MODEL'], ENV['PARTNER_DEFAULT_EFFORT'])
            original_behavior = baseline.read_bytes()
            for switch, feature, state, expected in [
                ('1', True, True, 'orca'), ('1', False, True, 'claudecode'),
                ('', True, True, 'claudecode'), ('1', True, False, 'claudecode'),
                ('1', None, True, 'claudecode'), ('1', 'true', True, 'claudecode'),
            ]:
                with self.subTest(switch=switch, feature=feature, state=state):
                    settings = {'defaultBot': {'name': '工作伙伴', 'id': 'not-a-state-file'}}
                    if feature is not None:
                        settings['feishuBridge'] = feature
                    (org / 'organization.json').write_text(json.dumps({'features': {'orca': settings}}))
                    saved = data / 'default-bot.json'
                    if state:
                        saved.write_text(json.dumps({'id': 'bot-fixture'}))
                    else:
                        saved.unlink(missing_ok=True)
                    target.write_bytes(source)
                    with patch.dict(os.environ, dict(ENV, WP_ORCA=switch, ORCA_USER_DATA=str(data),
                                                     WORKPARTNER_ORG_DIR=str(org))), \
                            contextlib.redirect_stderr(io.StringIO()):
                        bridge.refresh(target)
                        self.assertFalse(bridge.refresh(target))
                    agent = tomllib.loads(target.read_text())['projects'][0]['agent']
                    self.assertEqual(agent['type'], expected)
                    if expected == 'orca':
                        self.assertEqual(agent['options']['bot_id'], 'bot-fixture')
                    else:
                        self.assertEqual(target.read_bytes(), original_behavior)

    def test_invalid_orca_configuration_is_disabled_with_chinese_error(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'organization.json'
            for value in [None, [], {'defaultBot': False}, {'defaultBot': None},
                          {'defaultBot': {'name': 123}}, {'feishuBridge': 1}]:
                with self.subTest(value=value):
                    path.write_text(json.dumps({'features': {'orca': value}}))
                    warnings = []
                    with patch.dict(os.environ, WORKPARTNER_ORG_DIR=directory):
                        self.assertIsNone(bridge.orca_settings(warnings.append))
                    self.assertIn('按关闭处理', ''.join(warnings))
            path.write_text('{}')
            with patch.dict(os.environ, WORKPARTNER_ORG_DIR=directory):
                self.assertEqual(bridge.orca_settings(), {'name': '工作伙伴', 'feishuBridge': False})

    def test_work_dir_upgrade_is_always_ignored(self):
        for current in ({}, {'work_dir': '/data/agents/s12345678'}):
            config = {'projects': [{'agent': {'options': current}}]}
            template = {'projects': [{'agent': {'options': {'work_dir': '/data/work', 'other': 'new'}}}]}
            upgrades = [{'key': 'projects.agent.options.work_dir', 'from': ['/data/agents/s12345678']},
                        {'key': 'projects.agent.options.other', 'from': []}]
            self.assertEqual(list(bridge.template_upgrades(config, template, upgrades)),
                             [(('projects', 0, 'agent', 'options'), 'other', 'new')])

    def test_effort_marker_follows_default_once_then_preserves_user_choice(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            target = root / 'config.toml'
            target.write_bytes(self.old_config())
            # A config without a marker still follows the organization's new default.
            self.assertTrue(bridge.migrate(target, ENV['PARTNER_BRIDGE_MODEL'], 'medium'))
            self.assertEqual(tomllib.loads(target.read_text())['projects'][0]['agent']['options']['reasoning_effort'], 'medium')
            marker = root / bridge.EFFORT_MARKER
            self.assertEqual(json.loads(marker.read_text()), {'effort': 'medium'})

            # The bridge command records an explicit low choice in the marker.
            env = dict(os.environ, WP_CC_CONNECT_DIR=str(root))
            result = subprocess.run(['python3', '-I', str(ROOT / 'bin/wp-bridge-model.py'), 'effort-set', 'low'],
                                    env=env, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(tomllib.loads(target.read_text())['projects'][0]['agent']['options']['reasoning_effort'], 'low')
            # A later organization default change must not bounce the user back.
            self.assertFalse(bridge.migrate(target, ENV['PARTNER_BRIDGE_MODEL'], 'high'))
            self.assertEqual(tomllib.loads(target.read_text())['projects'][0]['agent']['options']['reasoning_effort'], 'low')
            self.assertEqual(json.loads(marker.read_text())['user_effort'], 'low')

            # Organization defaults are restricted to the three supported options.
            with self.assertRaises(ValueError):
                bridge.migrate(target, ENV['PARTNER_BRIDGE_MODEL'], 'xhigh')

    def test_marker_only_update_does_not_report_a_configuration_migration(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / 'config.toml'
            target.write_bytes(self.template().replace(b'__CLAUDE_MODEL__', b'fixture-claude').replace(b'__EFFORT__', b'high'))
            self.assertTrue(bridge.migrate(target, 'fixture-claude', 'high'))
            (Path(directory) / bridge.EFFORT_MARKER).write_text(json.dumps({'effort': 'low'}))
            self.assertFalse(bridge.migrate(target, 'fixture-claude', 'high'))
            self.assertEqual(json.loads((Path(directory) / bridge.EFFORT_MARKER).read_text()), {'effort': 'high'})

    def test_bridge_effort_set_rejects_legacy_alias(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); (root / 'data' / 'run').mkdir(parents=True)
            (root / 'config.toml').write_bytes(self.template().replace(b'__CLAUDE_MODEL__', b'fixture-claude').replace(b'__EFFORT__', b'medium'))
            result = subprocess.run(['python3', '-I', str(ROOT / 'bin/wp-bridge-model.py'), 'effort-set', 'xhigh'],
                                    env=dict(os.environ, WP_CC_CONNECT_DIR=str(root)), capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(tomllib.loads((root / 'config.toml').read_text())['projects'][0]['agent']['options']['reasoning_effort'], 'medium')

    def test_administrator_migration_rejects_effort_alias(self):
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / 'config.toml'
            config.write_bytes(self.old_config())
            result = subprocess.run(['python3', '-I', '-B', str(ROOT.parent / 'tools/migrate-bridge.py'), str(config),
                                     '--model', ENV['PARTNER_BRIDGE_MODEL'], '--effort', 'xhigh'],
                                    capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(config.read_bytes(), self.old_config())

    def template(self):
        return (ROOT / 'home/cc-connect-feishu.toml').read_bytes()

    def old_config(self):
        return self.template().replace(b'type = "claudecode"', b'type = "codex"') \
            .replace(b'mode = "bypassPermissions"', b'mode = "yolo"') \
            .replace(b'__CLAUDE_MODEL__', b'old-codex').replace(b'__EFFORT__', b'low') \
            .replace(b'__APP_SECRET__', b'fixture-private-value') \
            .replace(b'model = "old-codex"', b'"model" = \'old-codex\' # keep comment')

    def check_agent(self, content):
        projects = tomllib.loads(content.decode())['projects']
        for project in projects:
            self.assertEqual(project['agent']['type'], 'claudecode')
            self.assertEqual(project['agent']['options']['mode'], 'bypassPermissions')
            self.assertEqual(project['agent']['options']['model'], ENV['PARTNER_BRIDGE_MODEL'])
            self.assertEqual(project['agent']['options']['reasoning_effort'], 'high')
            self.assertEqual(project['agent']['options']['append_system_prompt'], bridge.BACKGROUND_PROMPT)

    def expected(self, source):
        newline = b'\r\n' if b'\r\n' in source else b'\n'
        prompt = json.dumps(bridge.BACKGROUND_PROMPT, ensure_ascii=False).encode()
        source = source.replace(b'[[projects.platforms]]', newline + b'append_system_prompt = ' + prompt + newline
                                + b'[[projects.platforms]]', 1)
        return source.replace(b'type = "codex"', b'type = "claudecode"') \
            .replace(b'mode = "yolo"', b'mode = "bypassPermissions"') \
            .replace(b'\'old-codex\' # keep comment', b'"fixture-claude" # keep comment') \
            .replace(b'reasoning_effort = "low"', b'reasoning_effort = "high"')

    def test_template_and_existing_configs_preserve_every_unmanaged_byte(self):
        template = tomllib.loads(self.template().decode())
        self.assertEqual(template['projects'][0]['agent']['type'], 'claudecode')
        self.assertNotIn('agent_session_idle_timeout_mins', template)
        self.assertNotIn('agent_session_idle_timeout_mins', template['projects'][0])
        for newline in (b'\n', b'\r\n'):
            with self.subTest(newline=newline), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                target = root / 'real.toml'
                source = self.old_config().replace(b'\n', newline)
                target.write_bytes(source)
                target.chmod(0o640)
                link = root / 'config.toml'
                link.symlink_to(target)
                with patch.dict(os.environ, ENV):
                    self.assertTrue(bridge.refresh(link))
                    self.assertEqual(target.read_bytes(), self.expected(source))
                    self.check_agent(target.read_bytes())
                    metadata = target.stat()
                    self.assertFalse(bridge.refresh(link))
                    self.assertEqual(target.stat(), metadata)
                self.assertTrue(link.is_symlink())
                self.assertEqual(target.stat().st_mode & 0o777, 0o640)
                self.assertEqual(list(root.glob('.bridge-*')), [])

    def test_organization_upgrade_keys_follow_the_template_without_overriding_personal_values(self):
        old = self.old_config()
        template = self.template().replace(b'reaction_emoji = "OnIt"', b'reaction_emoji = "none"') \
            .replace(b'typing_marker = "..."', b'typing_marker = "..."\nspinner_image = "/opt/fixture/spinner.gif"\n\n[queue_batch]\ndebounce_ms = 0')
        upgrades = [{'key': 'stream_preview.spinner_image'}, {'key': 'queue_batch.debounce_ms', 'from': [1500]},
                    {'key': 'projects.platforms.options.reaction_emoji', 'from': ['OnIt']},
                    {'key': 'stream_preview.not_in_template'}]
        personal = old.replace(b'reaction_emoji = "OnIt"', b'reaction_emoji = "THUMBSUP"') \
            .replace(b'typing_marker = "..."', b'typing_marker = "..."\nspinner_image = "/data/mine.gif"') + b'\n[queue_batch]\ndebounce_ms = 800\n'
        superseded = old + b'\n[queue_batch]\ndebounce_ms = 1500 # kept comment\n'
        cases = [(old, ('none', '/opt/fixture/spinner.gif', 0)), (personal, ('THUMBSUP', '/data/mine.gif', 800)),
                 (superseded, ('none', '/opt/fixture/spinner.gif', 0))]
        for source, (emoji, spinner, debounce) in cases:
            with self.subTest(emoji=emoji, debounce=debounce), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                (root / 'template.toml').write_bytes(template)
                (root / 'organization.json').write_text(json.dumps({'bridge': {'upgradeKeys': upgrades}}))
                target = root / 'config.toml'
                target.write_bytes(source)
                with patch.dict(os.environ, dict(ENV, WORKPARTNER_ORG_DIR=directory)), \
                        patch.object(bridge, 'TEMPLATE', root / 'template.toml'):
                    self.assertTrue(bridge.refresh(target))
                    content = target.read_bytes()
                    metadata = target.stat()
                    self.assertFalse(bridge.refresh(target))
                    self.assertEqual(target.stat(), metadata)
                self.check_agent(content)
                parsed = tomllib.loads(content.decode())
                self.assertEqual(parsed['projects'][0]['platforms'][0]['options']['reaction_emoji'], emoji)
                self.assertEqual(parsed['stream_preview']['spinner_image'], spinner)
                self.assertEqual(parsed['queue_batch']['debounce_ms'], debounce)
                self.assertNotIn('not_in_template', parsed['stream_preview'])
                self.assertIn(b'fixture-private-value', content)
                if source is superseded:
                    self.assertIn(b'debounce_ms = 0 # kept comment', content)

    def test_agent_option_upgrades_reach_every_project(self):
        template = self.template().replace(b'reasoning_effort = "__EFFORT__"',
                                           b'reasoning_effort = "__EFFORT__"\nstream_partial_text = true')
        second = self.old_config().split(b'[[projects]]', 1)[1].replace(b'__PROJECT__', b'second')
        personal = b'reasoning_effort = "low"\nstream_partial_text = false'
        source = self.old_config() + b'\n[[projects]]' + second.replace(b'reasoning_effort = "low"', personal)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'template.toml').write_bytes(template)
            (root / 'organization.json').write_text(json.dumps(
                {'bridge': {'upgradeKeys': [{'key': 'projects.agent.options.stream_partial_text'}]}}))
            target = root / 'config.toml'
            target.write_bytes(source)
            with patch.dict(os.environ, dict(ENV, WORKPARTNER_ORG_DIR=directory)), \
                    patch.object(bridge, 'TEMPLATE', root / 'template.toml'):
                self.assertTrue(bridge.refresh(target))
                content = target.read_bytes()
                self.assertFalse(bridge.refresh(target))
        self.check_agent(content)
        projects = tomllib.loads(content.decode())['projects']
        self.assertEqual([p['agent']['options']['stream_partial_text'] for p in projects], [True, False])

    def test_project_key_upgrades_reach_every_project_and_keep_personal_values(self):
        template = self.template().replace(b'show_context_indicator = false',
                                           b'show_context_indicator = false\nreset_on_idle_mins = 720')
        second = self.old_config().split(b'[[projects]]', 1)[1].replace(b'__PROJECT__', b'second')
        third = second.replace(b'name = "second"', b'name = "third"\nreset_on_idle_mins = 0')
        source = self.old_config() + b'\n[[projects]]' + second + b'\n[[projects]]' + third
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'template.toml').write_bytes(template)
            (root / 'organization.json').write_text(json.dumps(
                {'bridge': {'upgradeKeys': [{'key': 'projects.reset_on_idle_mins'}]}}))
            target = root / 'config.toml'
            target.write_bytes(source)
            with patch.dict(os.environ, dict(ENV, WORKPARTNER_ORG_DIR=directory)), \
                    patch.object(bridge, 'TEMPLATE', root / 'template.toml'):
                self.assertTrue(bridge.refresh(target))
                content = target.read_bytes()
                self.assertFalse(bridge.refresh(target))
        self.check_agent(content)
        projects = tomllib.loads(content.decode())['projects']
        self.assertEqual([p.get('reset_on_idle_mins') for p in projects], [720, 720, 0])
        self.assertEqual([p['name'] for p in projects][1:], ['second', 'third'])

    def test_agent_session_idle_timeout_upgrade_reaches_all_projects_and_keeps_personal_values(self):
        template = self.template().replace(
            b'name = "__PROJECT__"',
            b'name = "__PROJECT__"\nagent_session_idle_timeout_mins = 30', 1)
        second = self.old_config().split(b'[[projects]]', 1)[1].replace(b'__PROJECT__', b'second')
        second = second.replace(b'name = "second"', b'name = "second"\nagent_session_idle_timeout_mins = 0')
        third = self.old_config().split(b'[[projects]]', 1)[1].replace(b'__PROJECT__', b'third')
        third = third.replace(b'name = "third"', b'name = "third"\nagent_session_idle_timeout_mins = 60')
        source = self.old_config() + b'\n[[projects]]' + second + b'\n[[projects]]' + third
        upgrades = [{'key': 'projects.agent_session_idle_timeout_mins'}]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'template.toml').write_bytes(template)
            (root / 'organization.json').write_text(json.dumps({'bridge': {'upgradeKeys': upgrades}}))
            target = root / 'config.toml'; target.write_bytes(source)
            with patch.dict(os.environ, dict(ENV, WORKPARTNER_ORG_DIR=directory)), \
                    patch.object(bridge, 'TEMPLATE', root / 'template.toml'):
                self.assertTrue(bridge.refresh(target))
                content = target.read_bytes()
                metadata = target.stat()
                self.assertFalse(bridge.refresh(target))
                self.assertEqual(target.stat(), metadata)
        projects = tomllib.loads(content.decode())['projects']
        self.assertEqual([p.get('agent_session_idle_timeout_mins') for p in projects], [30, 0, 60])

    def test_public_bridge_template_keeps_stream_idle_timeout_at_120(self):
        self.assertEqual(tomllib.loads(self.template().decode())['idle_timeout_mins'], 120)

    def test_only_the_bridge_ends_turns_for_background_work(self):
        sync = module('wp-sync-instructions')
        end_turn = '然后结束本轮'
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, ENV):
            root = Path(directory)
            sync.sync(ROOT / 'home/CLAUDE.md', root, 'Colleague', memory_bytes=4 * 2 ** 30)
            web = (root / 'CLAUDE.md').read_text()
            self.assertEqual((root / 'AGENTS.md').read_text(), web)
            config = root / 'config.toml'
            config.write_bytes(self.template())
            self.assertTrue(bridge.refresh(config))
            prompt = tomllib.loads(config.read_text())['projects'][0]['agent']['options']['append_system_prompt']
        self.assertNotIn(end_turn, web)
        self.assertIn('同一轮里等它们全部完成', web)
        self.assertIn(end_turn, prompt)
        self.assertIn('完成时会唤醒你', prompt)
        for limit in ('4096 MiB', '512 MiB', '同时最多运行 3 个'):
            self.assertIn(limit, web)

    def test_missing_keys_multiple_projects_and_string_lookalikes(self):
        source = '''note = """
[projects.agent.options]
model = "decoy"
"""
[[projects]]
name = "first"
[projects.agent]
type = "codex"
[projects.agent.options]
work_dir = "/data/work"
[[projects.platforms]]
type = "feishu"
[projects.platforms.options]
model = "platform-model"
allow_from = "fixture-person"
[[projects]]
name = "second"
'''
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, ENV):
            target = Path(directory) / 'config.toml'
            target.write_text(source)
            self.assertTrue(bridge.refresh(target))
            self.check_agent(target.read_bytes())
            parsed = tomllib.loads(target.read_text())
            original = tomllib.loads(source)
            self.assertEqual(parsed['note'], original['note'])
            self.assertEqual(parsed['projects'][0]['platforms'], original['projects'][0]['platforms'])
            self.assertFalse(bridge.refresh(target))

    def test_managed_provider_lists_the_catalog_and_keeps_personal_providers_and_choices(self):
        catalog = [{'id': 'fixture-claude', 'key': 'fixture-claude', 'name': 'Large', 'also': ['default']},
                   {'id': 'small', 'key': 'fixture-small', 'name': 'Small', 'also': []},
                   {'id': 'extra', 'key': 'fixture-extra', 'name': 'Extra', 'also': []}]
        runtime = dict(ENV, WORKPARTNER_MODEL_CONFIG=json.dumps({'defaults': {}, 'catalog': {'claude': catalog}}))
        personal = b'\n[[projects.agent.providers]]\nname = "mine"\napi_key = "fixture-private-value"\n' \
            b'\n[[projects.agent.providers.models]]\nmodel = "mine-model" # keep comment\n'
        listed = [{'model': entry['key'], 'alias': entry['name']} for entry in catalog]
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, runtime):
            target = Path(directory) / 'config.toml'
            target.write_bytes(self.old_config() + personal)
            self.assertTrue(bridge.refresh(target))
            content = target.read_bytes()
            self.check_agent(content)
            agent = tomllib.loads(content.decode())['projects'][0]['agent']
            self.assertEqual(agent['options']['provider'], 'workpartner')
            self.assertEqual(agent['providers'], [
                {'name': 'mine', 'api_key': 'fixture-private-value', 'models': [{'model': 'mine-model'}]},
                {'name': 'workpartner', 'model': 'fixture-claude', 'models': listed}])
            self.assertIn(personal.strip(), content)
            metadata = target.stat()
            self.assertFalse(bridge.refresh(target))
            self.assertEqual(target.stat(), metadata)

            # The bridge stores /model choices on the active provider; a listed choice survives restarts.
            chosen = content.replace(b'model = "fixture-claude"\nmodels', b'model = "fixture-small"\nmodels')
            self.assertNotEqual(chosen, content)
            target.write_bytes(chosen)
            self.assertFalse(bridge.refresh(target))
            # Removed entries leave the list, and a choice that is no longer listed returns to the default.
            runtime['WORKPARTNER_MODEL_CONFIG'] = json.dumps({'defaults': {}, 'catalog': {'claude': catalog[:1]}})
            with patch.dict(os.environ, runtime):
                self.assertTrue(bridge.refresh(target))
            agent = tomllib.loads(target.read_text())['projects'][0]['agent']
            self.assertEqual(agent['providers'][1], {'name': 'workpartner', 'model': 'fixture-claude', 'models': listed[:1]})
            self.assertEqual(agent['providers'][0]['name'], 'mine')

            # A provider the person activated stays active; a model that only followed the old default moves with it.
            target.write_text(target.read_text().replace('provider = "workpartner"', 'provider = "mine"'))
            with patch.dict(os.environ, dict(runtime, PARTNER_BRIDGE_MODEL='fixture-new')):
                self.assertTrue(bridge.refresh(target))
            agent = tomllib.loads(target.read_text())['projects'][0]['agent']
            self.assertEqual(agent['options']['provider'], 'mine')
            self.assertEqual(agent['providers'][1]['model'], 'fixture-new')

    def test_messaging_list_narrows_to_the_key_and_keeps_a_listed_choice(self):
        claude = [{'id': 'fixture-claude', 'key': 'fixture-claude', 'name': 'Large', 'also': []}]
        feishu = [{'name': 'Large', 'key': 'vendor/large'}, {'name': 'Other', 'key': 'other/model'},
                  {'name': 'Other mini', 'key': 'other/mini'}]
        config = {'defaults': {}, 'catalog': {'claude': claude, 'feishu': feishu}}
        runtime = dict(ENV, WORKPARTNER_MODEL_CONFIG=json.dumps(config))

        def provider(target):
            agent = tomllib.loads(target.read_text())['projects'][0]['agent']
            self.assertEqual(agent['options']['provider'], 'workpartner')
            return agent['providers'][0]

        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, runtime):
            target = Path(directory) / 'config.toml'
            target.write_bytes(self.old_config())
            # A key without the first vendor gets the first entry it may call; listed ids
            # match without their instance prefix.
            with patch.object(bridge, 'key_models', return_value=['mp-q/other/model', 'other/mini', 'vendor/large-2']):
                self.assertTrue(bridge.refresh(target))
                self.assertEqual(provider(target), {'name': 'workpartner', 'model': 'other/model', 'models': [
                    {'model': 'other/model', 'alias': 'Other'}, {'model': 'other/mini', 'alias': 'Other mini'}]})
                self.assertFalse(bridge.refresh(target))
                # A choice made in the bridge survives while listed.
                target.write_text(target.read_text().replace('model = "other/model"\nmodels', 'model = "other/mini"\nmodels'))
                self.assertFalse(bridge.refresh(target))
                self.assertEqual(provider(target)['model'], 'other/mini')
            # Unknown key permissions keep the whole list; a choice no longer listed returns to the first entry.
            config['catalog']['feishu'] = feishu[:2]
            with patch.dict(os.environ, {'WORKPARTNER_MODEL_CONFIG': json.dumps(config)}), \
                    patch.object(bridge, 'key_models', return_value=None):
                self.assertTrue(bridge.refresh(target))
                self.assertEqual(provider(target)['model'], 'vendor/large')
                self.assertEqual(len(provider(target)['models']), 2)
            # A key allowed none of the list leaves the web catalog in place.
            with patch.object(bridge, 'key_models', return_value=['third/*']):
                self.assertTrue(bridge.refresh(target))
                self.assertEqual(provider(target)['models'], [{'model': 'fixture-claude', 'alias': 'Large'}])

    def test_claude_bridge_without_codex_catalog_or_default(self):
        for codex in (None, ''):
            defaults = {'claude': 'fixture-claude', 'effort': 'medium'}
            if codex is not None:
                defaults['codex'] = codex
            runtime = {'defaults': defaults, 'catalog': {'codex': [], 'claude': [
                {'id': 'fixture-claude', 'key': 'fixture-claude', 'name': 'Claude'}]}}
            with self.subTest(codex=codex), tempfile.TemporaryDirectory() as directory:
                target = Path(directory) / 'config.toml'
                target.write_bytes(self.old_config())
                with patch.dict(os.environ, {'WORKPARTNER_MODEL_CONFIG': json.dumps(runtime)}, clear=True), \
                        patch.object(bridge, 'organization', return_value=None):
                    self.assertTrue(bridge.refresh(target))
                    self.assertFalse(bridge.refresh(target))
                agent = tomllib.loads(target.read_text())['projects'][0]['agent']
                self.assertEqual(agent['options']['model'], 'fixture-claude')
                self.assertEqual(agent['providers'][0]['models'], [{'model': 'fixture-claude', 'alias': 'Claude'}])

    def test_failure_never_partially_writes_or_prints_credentials(self):
        for source in (b'[broken fixture-private-value', self.old_config()):
            with self.subTest(source=source[:20]), tempfile.TemporaryDirectory() as directory:
                target = Path(directory) / 'config.toml'
                target.write_bytes(source)
                error = io.StringIO()
                with patch.dict(os.environ, ENV), patch.object(bridge.os, 'replace', side_effect=OSError('fixture-private-value')):
                    with contextlib.redirect_stderr(error):
                        self.assertFalse(bridge.refresh(target))
                self.assertEqual(target.read_bytes(), source)
                self.assertIn('Warning:', error.getvalue())
                self.assertNotIn('fixture-private-value', error.getvalue())
                self.assertEqual(list(Path(directory).glob('.bridge-*')), [])

    def test_existing_onboarding_refreshes_before_early_return(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, ENV):
            base = Path(directory)
            config = base / 'config.toml'
            source = self.old_config()
            config.write_bytes(source)
            with patch.object(onboard, 'CONFIG', config):
                onboard.run('partner-fixture', base=base, command='/does-not-run')
                self.assertEqual(config.read_bytes(), self.expected(source))
                metadata = config.stat()
                onboard.run('partner-fixture', base=base, command='/does-not-run')
                self.assertEqual(config.stat(), metadata)

    def test_new_onboarding_uses_runtime_defaults_even_with_a_legacy_template(self):
        runtime = dict(os.environ, WORKPARTNER_MODEL_CONFIG=json.dumps({'defaults': {'claude': 'fixture-claude', 'effort': 'high'}}))
        runtime.pop('PARTNER_BRIDGE_MODEL', None)
        runtime.pop('PARTNER_DEFAULT_EFFORT', None)
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, runtime, clear=True):
            base = Path(directory)
            config = base / 'config.toml'
            template = base / 'template.toml'
            template.write_bytes(self.old_config())
            command = base / 'fake-bridge'
            command.write_text('''#!/usr/bin/env python3
import sys, tomllib
from pathlib import Path
config = Path(sys.argv[sys.argv.index('--config') + 1])
agent = tomllib.loads(config.read_text())['projects'][0]['agent']
assert agent['type'] == 'claudecode'
assert agent['options']['model'] == 'fixture-claude'
text = config.read_text().replace('__APP_ID__', 'fixture-app').replace('allow_from = ""', 'allow_from = "fixture-person"')
# A bridge CLI may rewrite agent keys while provisioning; reapply after it exits.
config.write_text(text.replace('type = "claudecode"', 'type = "codex"'))
''')
            command.chmod(0o700)
            with patch.object(onboard, 'CONFIG', config), patch.object(onboard, 'BASE', base), \
                    patch.object(onboard, 'STATE', base / 'state.json'):
                onboard.run('partner-fixture', base=base, template=template, command=str(command))
                self.check_agent(config.read_bytes())
                self.assertEqual(tomllib.loads(config.read_text())['projects'][0]['platforms'][0]['options']['allow_from'], 'fixture-person')
                self.assertEqual(onboard.read()['status'], 'needs_restart')
                self.assertEqual(config.stat().st_mode & 0o777, 0o600)

    def test_container_exec_without_runtime_injection_uses_embedded_organization(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            target = root / 'config.toml'
            target.write_bytes(self.old_config())
            (root / 'organization.json').write_text(json.dumps({'model': {'defaults': {'claude': 'fixture-claude', 'effort': 'high'}}}))
            with patch.dict(os.environ, {'WORKPARTNER_ORG_DIR': directory}, clear=True):
                self.assertTrue(bridge.refresh(target))
            self.check_agent(target.read_bytes())

    def test_administrator_tool_previews_applies_and_repeats(self):
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / 'config.toml'
            source = self.old_config()
            config.write_bytes(source)
            command = ['python3', '-I', '-B', str(ROOT.parent / 'tools/migrate-bridge.py'), str(config),
                       '--model', ENV['PARTNER_BRIDGE_MODEL'], '--effort', 'high']
            preview = subprocess.run(command, capture_output=True, text=True, check=True, timeout=10)
            self.assertIn('Would update', preview.stdout)
            self.assertEqual(config.read_bytes(), source)
            subprocess.run(command + ['--apply'], capture_output=True, check=True, timeout=10)
            self.assertEqual(config.read_bytes(), self.expected(source))
            metadata = config.stat()
            subprocess.run(command + ['--apply'], capture_output=True, check=True, timeout=10)
            repeated = config.stat()
            # 读取配置可由 relatime 更新 atime；幂等性要求内容、inode 和写入元数据不变。
            for field in ('st_mode', 'st_ino', 'st_dev', 'st_nlink', 'st_uid', 'st_gid',
                          'st_size', 'st_mtime_ns', 'st_ctime_ns'):
                self.assertEqual(getattr(repeated, field), getattr(metadata, field), field)
            self.assertEqual(config.read_bytes(), self.expected(source))

    def test_startup_failure_warns_and_continues(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, ENV):
            config = Path(directory) / 'config.toml'
            config.write_text('[broken fixture-private-value')
            shell = (ROOT / 'bin/start.sh').read_text()
            shell = shell[shell.index('# Refresh existing bridge'):shell.index('# 首次写整份说明；')]
            shell = shell.replace('/opt/workpartner', str(ROOT)).replace('/data/.cc-connect/config.toml', str(config))
            result = subprocess.run(['bash', '-euc', shell + '\necho services-can-start'], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0)
            self.assertIn('services-can-start', result.stdout)
            self.assertIn('Warning:', result.stderr)
            self.assertNotIn('fixture-private-value', result.stderr)


if __name__ == '__main__':
    unittest.main()
