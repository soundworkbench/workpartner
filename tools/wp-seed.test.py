"""Exercise seed model discovery against an HTTP endpoint that rejects default clients."""
import ast
from http.server import BaseHTTPRequestHandler, HTTPServer, ThreadingHTTPServer
import json
import copy
import tempfile
import os
from pathlib import Path
import sys
import threading
import time
import unittest
from unittest.mock import patch
import urllib.error
import urllib.request

SOURCE = Path(sys.argv.pop(1))


class ModelDiscovery(unittest.TestCase):
    def test_scoped_wildcards_never_become_global_permission(self):
        tree = ast.parse(SOURCE.read_text())
        node = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'model_names')
        scope = {}
        exec(compile(ast.Module([node], []), str(SOURCE), 'exec'), scope)
        self.assertNotIn('*', scope['model_names']('mp-codex/*'))
        self.assertNotIn('*', scope['model_names']('codex/*'))
        self.assertIn('*', scope['model_names']('*'))

    def test_model_permissions_are_read_with_an_identified_client(self):
        requests = []
        allowed = [{'id': 'codex/gpt-6.1-sol'}]

        class Endpoint(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_GET(self):
                requests.append((self.path, self.headers))
                if self.headers.get('User-Agent') != 'WorkPartner/1 (+https://github.com/soundworkbench/workpartner)':
                    self.send_response(403)
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(json.dumps({'data': allowed}).encode())

        server = HTTPServer(('127.0.0.1', 0), Endpoint)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        base = f'http://127.0.0.1:{server.server_port}'
        tree = ast.parse(SOURCE.read_text())
        definitions = [node for node in tree.body if isinstance(node, ast.FunctionDef)
                       and node.name in ('call', 'model_names', 'key_models')]
        scope = {'BASE': base, 'json': json, 'os': os, 'sys': sys, 'urllib': urllib}
        exec(compile(ast.Module(definitions, []), str(SOURCE), 'exec'), scope)
        with patch.dict(os.environ, {'ANTHROPIC_BASE_URL': base, 'ANTHROPIC_API_KEY': 'fixture-key'}):
            models = scope['key_models']()
            self.assertEqual(models, ['codex/gpt-6.1-sol', 'gpt-6.1-sol'])
            self.assertFalse(any(model.startswith('claude') for model in models))
            allowed.append({'id': 'claude/claude-opus-5-5'})
            self.assertEqual(scope['key_models'](), ['claude-opus-5-5', 'claude/claude-opus-5-5', 'codex/gpt-6.1-sol', 'gpt-6.1-sol'])
        self.assertEqual(len(requests), 2)
        for request_path, headers in requests:
            self.assertEqual(request_path, '/v1/models')
            self.assertEqual(headers['x-api-key'], 'fixture-key')
            self.assertEqual(headers['anthropic-version'], '2023-06-01')
            self.assertEqual(headers['Content-Type'], 'application/json')

    def test_call_retries_transient_timeout_but_not_4xx(self):
        attempts = {'put': 0, 'forbidden': 0}

        class FlakyEndpoint(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_PUT(self):
                attempts['put'] += 1
                if attempts['put'] == 1:
                    time.sleep(0.35)
                try:
                    self.send_response(200)
                    self.send_header('Content-Type', 'application/json')
                    self.end_headers()
                    self.wfile.write(json.dumps({'success': True, 'data': {'ok': True}}).encode())
                except OSError:
                    pass

            def do_GET(self):
                attempts['forbidden'] += 1
                self.send_response(403)
                self.end_headers()

        server = ThreadingHTTPServer(('127.0.0.1', 0), FlakyEndpoint)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        base = f'http://127.0.0.1:{server.server_port}'

        tree = ast.parse(SOURCE.read_text())
        definitions = [node for node in tree.body if isinstance(node, ast.FunctionDef)
                       and node.name in ('call', 'model_names', 'key_models')]
        scope = {'BASE': base, 'json': json, 'os': os, 'sys': sys, 'urllib': urllib}
        exec(compile(ast.Module(definitions, []), str(SOURCE), 'exec'), scope)

        with patch.dict(os.environ, {'WP_SEED_HTTP_TIMEOUT': '0.1', 'WP_SEED_HTTP_RETRIES': '3', 'WP_SEED_HTTP_BACKOFF': '0.01'}):
            result = scope['call']('PUT', '/api/settings/client', {'k': 'v'}, base=base)
            self.assertEqual(result, {'ok': True})
            self.assertEqual(attempts['put'], 2)
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                scope['call']('GET', '/api/forbidden', base=base)
            self.assertEqual(ctx.exception.code, 403)
            self.assertEqual(attempts['forbidden'], 1)


class SeedAssistants(unittest.TestCase):
    def run_seed(self, models, *, catalog=None, last='bare:codex-agent', first=False, injected=True):
        assistants = [dict(id='bare:' + b + '-agent', agent_id=b + '-agent', source='generated',
                           enabled=True, sort_order=0) for b in ('codex', 'claude')]
        assistants.append(dict(id='other', enabled=True))
        config = {'catalog': catalog if catalog is not None else {
            'codex': [{'key': 'codex/gpt-fixture'}], 'claude': [{'key': 'claude/claude-fixture'}]}}
        writes = []
        client = {'guid.lastAssistantId': last, 'wp.models': ['stale']}

        def call(method, path, body=None, **kwargs):
            if path == '/v1/models':
                if models is None:
                    raise OSError('fixture unavailable')
                return {'data': [{'id': model} for model in models]}
            if method == 'GET':
                if path == '/api/agents/management':
                    return [dict(id=b + '-agent', backend=b, installed=True) for b in ('codex', 'claude')]
                if path == '/api/assistants':
                    return copy.deepcopy(assistants)
                if path == '/api/settings/client':
                    return client.copy()
            writes.append((method, path, body))
            if path == '/api/settings/client':
                client.update(body)
            elif path.startswith('/api/assistants/'):
                next(a for a in assistants if a['id'] == path.split('/')[3]).update(body)

        tree = ast.parse(SOURCE.read_text())
        # Execute the real startup statements with only I/O and engine reads replaced.
        definitions = [n for n in tree.body if isinstance(n, (ast.Import, ast.ImportFrom, ast.FunctionDef))]
        scope = {'__name__': 'seed_fixture'}
        scope['BASE'] = ''
        exec(compile(ast.Module(definitions, []), str(SOURCE), 'exec'), scope)
        scope.update(call=call, engine_models=lambda: {}, engine_efforts=lambda: {}, ORDER=('codex', 'claude'))
        startup = next(i for i, n in enumerate(tree.body) if isinstance(n, ast.For))
        with tempfile.TemporaryDirectory() as directory:
            marker = Path(directory) / 'seeded'
            if not first:
                marker.touch()
            scope['FIRST_RUN'] = str(marker)
            env = os.environ.copy()
            env.update({'ANTHROPIC_BASE_URL': 'http://model.example.test', 'ANTHROPIC_API_KEY': 'fixture'})
            if injected:
                env['WORKPARTNER_MODEL_CONFIG'] = json.dumps(config)
            else:
                env.pop('WORKPARTNER_MODEL_CONFIG', None)
            with patch.dict(os.environ, env, clear=True):
                exec(compile(ast.Module(tree.body[startup:], []), str(SOURCE), 'exec'), scope)
            self.assertTrue(marker.exists())
        return assistants, client, writes

    def test_permission_matrix(self):
        for models, expected in [
            (['codex/gpt-fixture', 'claude/claude-fixture'], ['codex', 'claude']),
            (['codex/gpt-fixture'], ['codex']),
            (['claude/claude-fixture'], ['claude']),
            ([], []), (['unrelated-model'], []),
            (None, ['codex', 'claude']),
            (['mp-codex/gpt-fixture', 'mp-provider/claude/claude-fixture'], ['codex', 'claude']),
            (['codex/*', 'claude/*'], ['codex', 'claude']),
            (['codex/*'], ['codex']), (['claude/*'], ['claude']),
        ]:
            with self.subTest(models=models):
                assistants, client, _ = self.run_seed(models)
                ids = ['bare:' + b + '-agent' for b in expected]
                self.assertEqual(client['assistants.enabledOrder'], ids)
                self.assertEqual([a['id'] for a in assistants if a['enabled']], ids)
                self.assertEqual(client['guid.lastAssistantId'], ids[0] if ids else None)
                if models is None:
                    self.assertIsNone(client['wp.models'])

    def test_scoped_wildcard_matrix_covers_neutral_and_provider_catalogs(self):
        catalogs = [
            {'codex': [{'key': 'gpt-fixture'}], 'claude': [{'key': 'claude-fixture'}]},
            {'codex': [{'key': 'codex/gpt-fixture'}], 'claude': [{'key': 'claude/claude-fixture'}]},
        ]
        for catalog in catalogs:
            for models, expected in [
                (['mp-codex/*', 'claude/*'], ['codex', 'claude']),
                (['mp-codex/*'], ['codex']),
                (['*'], ['codex', 'claude']),
                (['claude/*'], ['claude']),
            ]:
                with self.subTest(catalog=catalog, models=models):
                    _, client, _ = self.run_seed(models, catalog=catalog)
                    self.assertEqual(client['assistants.enabledOrder'], ['bare:' + b + '-agent' for b in expected])

    def test_legacy_container_without_injected_catalog_keeps_symmetric_discovery(self):
        for models, expected in [
            (['claude/claude-fixture'], ['claude']),
            (['codex/gpt-fixture'], ['codex']),
            (['codex/gpt-fixture', 'claude/claude-fixture'], ['codex', 'claude']),
            (['mp-codex/*'], ['codex']),
            (None, ['codex', 'claude']),
        ]:
            with self.subTest(models=models):
                _, client, _ = self.run_seed(models, injected=False)
                self.assertEqual(client['assistants.enabledOrder'], ['bare:' + b + '-agent' for b in expected])

    def test_empty_catalog_wins_over_key_permissions_and_lookup_failure(self):
        for models in (['codex/gpt-fixture', 'claude/claude-fixture'], None):
            with self.subTest(models=models):
                _, client, _ = self.run_seed(models, catalog={'codex': [], 'claude': [{'key': 'claude/claude-fixture'}]})
                self.assertEqual(client['assistants.enabledOrder'], ['bare:claude-agent'])
                self.assertEqual(client['guid.lastAssistantId'], 'bare:claude-agent')
        _, client, _ = self.run_seed(None, catalog={'codex': [], 'claude': []})
        self.assertEqual(client['assistants.enabledOrder'], [])
        self.assertIsNone(client['guid.lastAssistantId'])

    def test_last_assistant_and_first_run(self):
        models = ['codex/gpt-fixture', 'claude/claude-fixture']
        for last, first, expected in [('bare:claude-agent', False, 'bare:claude-agent'),
                                      ('removed', False, 'bare:codex-agent'),
                                      ('bare:claude-agent', True, 'bare:codex-agent')]:
            with self.subTest(last=last, first=first):
                _, client, writes = self.run_seed(models, last=last, first=first)
                self.assertEqual(client['guid.lastAssistantId'], expected)
                self.assertEqual(any(path == '/api/settings' for _, path, _ in writes), first)
        _, client, _ = self.run_seed(['claude/claude-fixture'], last='removed', first=True)
        self.assertEqual(client['guid.lastAssistantId'], 'bare:claude-agent')

    def test_explicit_provider_does_not_match_another_provider(self):
        _, client, _ = self.run_seed(['vendor/gpt-fixture', 'claude/claude-fixture'], catalog={
            'codex': [{'key': 'other/gpt-fixture'}], 'claude': [{'key': 'claude/claude-fixture'}]})
        self.assertEqual(client['assistants.enabledOrder'], ['bare:claude-agent'])


if __name__ == '__main__':
    unittest.main()
