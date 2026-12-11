#!/usr/bin/env python3
"""Read or switch the messaging bridge model of the main agent; prints one JSON line."""
import http.client
import json
import os
from pathlib import Path
import runpy
import socket
import stat
import sys
import tempfile
import tomllib

BASE = Path(os.environ.get('WP_CC_CONNECT_DIR', '/data/.cc-connect'))
EFFORTS = {'low', 'medium', 'high'}
ALIASES = {'xhigh': 'high', 'max': 'high'}


class UnixConnection(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__('localhost', timeout=8)
        self.path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(str(self.path))


def project():
    config = tomllib.loads((BASE / 'config.toml').read_text())
    return config, config['projects'][0]


def current():
    """The model the bridge persisted: the active provider's choice, else the agent option."""
    _, first = project()
    agent = first.get('agent', {})
    options = agent.get('options', {})
    active = options.get('provider')
    for provider in agent.get('providers', []):
        if active and provider.get('name') == active and provider.get('model'):
            return provider['model']
    return options.get('model')


def effort(default=True):
    options = project()[1].get('agent', {}).get('options', {})
    value = ALIASES.get(options.get('reasoning_effort'), options.get('reasoning_effort'))
    return value if value in EFFORTS else ('medium' if default else None)


def choose(model):
    config, first = project()
    data_dir = Path(config.get('data_dir') or BASE / 'data')
    body = json.dumps({'project': first['name'], 'model': model}).encode()
    connection = UnixConnection(data_dir / 'run' / 'api.sock')
    try:
        connection.request('POST', '/model', body, {'content-type': 'application/json'})
        response = connection.getresponse()
        response.read()
        return response.status == 200
    finally:
        connection.close()


def atomic_config(source):
    path = (BASE / 'config.toml').resolve()
    metadata = path.stat()
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix='.bridge-model-', delete=False) as pending:
        name = Path(pending.name)
        try:
            pending.write(source.encode())
            pending.flush()
            if (metadata.st_uid, metadata.st_gid) != (os.geteuid(), os.getegid()):
                os.fchown(pending.fileno(), metadata.st_uid, metadata.st_gid)
            os.fchmod(pending.fileno(), stat.S_IMODE(metadata.st_mode))
            os.replace(name, path)
        finally:
            name.unlink(missing_ok=True)


def mark_user_effort(value):
    path = (BASE / '.wp-organization-effort.json').resolve()
    try:
        marker = json.loads(path.read_text())
        if not isinstance(marker, dict):
            marker = {}
    except (OSError, ValueError):
        marker = {}
    organization = ALIASES.get(marker.get('effort'), marker.get('effort'))
    if organization not in EFFORTS:
        try:
            runtime = json.loads(os.environ.get('WORKPARTNER_MODEL_CONFIG') or '{}')
            organization = runtime.get('defaults', {}).get('effort')
        except (ValueError, TypeError):
            organization = None
    organization = organization if organization in EFFORTS else ALIASES.get(os.environ.get('PARTNER_DEFAULT_EFFORT'), os.environ.get('PARTNER_DEFAULT_EFFORT'))
    organization = organization if organization in EFFORTS else value
    data = {'effort': organization, 'user_effort': value}
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix='.bridge-effort-', delete=False) as pending:
        name = Path(pending.name)
        try:
            pending.write((json.dumps(data, separators=(',', ':')) + '\n').encode())
            pending.flush()
            os.fchmod(pending.fileno(), 0o600)
            os.replace(name, path)
        finally:
            name.unlink(missing_ok=True)


def notify_restart():
    fifo = BASE / 'run' / 'restart.fifo'
    try:
        fd = os.open(fifo, os.O_WRONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
        try:
            if not stat.S_ISFIFO(os.fstat(fd).st_mode):
                return False
            os.write(fd, b'restart\n')
        finally:
            os.close(fd)
        return True
    except OSError:
        return False


def set_effort(value):
    if value not in EFFORTS:
        return False
    source = (BASE / 'config.toml').read_text()
    helper = runpy.run_path(str(Path(__file__).with_name('wp-bridge-defaults.py')))
    updated = helper['replace_key'](source, ('projects', 0, 'agent', 'options'), 'reasoning_effort', value)
    if updated != source:
        atomic_config(updated)
    mark_user_effort(value)
    # New bridge versions can apply this to the live session; older versions use
    # the supervisor FIFO, while the persisted config remains the source of truth.
    config, first = project()
    data_dir = Path(config.get('data_dir') or BASE / 'data')
    connection = UnixConnection(data_dir / 'run' / 'api.sock')
    live = False
    try:
        body = json.dumps({'project': first['name'], 'reasoning_effort': value}).encode()
        connection.request('POST', '/effort', body, {'content-type': 'application/json'})
        response = connection.getresponse()
        response.read()
        live = response.status == 200
    except Exception:
        pass
    finally:
        connection.close()
    if not live:
        notify_restart()
    return True


def main(argv):
    try:
        if argv[1:] == ['get']:
            result = {'ok': True, 'model': current()}
            value = effort(False)
            if value:
                result['effort'] = value
        elif len(argv) == 3 and argv[1] == 'set' and argv[2] and '\n' not in argv[2]:
            result = {'ok': choose(argv[2])}
        elif len(argv) == 3 and argv[1] == 'effort-set' and argv[2] in EFFORTS:
            result = {'ok': set_effort(argv[2]), 'effort': argv[2]}
        elif argv[1:] == ['effort-get']:
            result = {'ok': True, 'effort': effort()}
        else:
            print(json.dumps({'ok': False, 'error': 'usage'}))
            return 2
    except Exception as error:
        # Bridge configuration holds credentials; report the error type only.
        result = {'ok': False, 'error': type(error).__name__}
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result['ok'] else 1


if __name__ == '__main__':
    sys.exit(main(sys.argv))
