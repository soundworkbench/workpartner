#!/usr/bin/env python3
"""Read or persist the web reasoning effort without touching unrelated settings."""
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
import tomllib

EFFORTS = ('low', 'medium', 'high')
ALIASES = {'xhigh': 'high', 'max': 'high'}
CLAUDE = Path(os.environ.get('WP_CLAUDE_SETTINGS', '/data/.claude/settings.json'))
CODEX = Path(os.environ.get('WP_CODEX_CONFIG', '/data/.codex/config.toml'))


def canonical(value):
    value = ALIASES.get(value, value)
    return value if value in EFFORTS else None


def atomic_write(path, content):
    path = path.resolve()
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    mode = stat.S_IMODE(path.stat().st_mode) if path.exists() else 0o600
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix='.wp-effort-', delete=False) as pending:
        temporary = Path(pending.name)
        try:
            pending.write(content)
            pending.flush()
            os.fchmod(pending.fileno(), mode)
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)


def claude_effort():
    try:
        value = canonical(json.loads(CLAUDE.read_text()).get('effortLevel'))
        if value:
            return value
    except (OSError, ValueError, AttributeError, TypeError):
        pass
    return None


def codex_effort():
    try:
        value = canonical(tomllib.loads(CODEX.read_text()).get('model_reasoning_effort'))
        if value:
            return value
    except (OSError, ValueError, TypeError):
        pass
    return None


def current():
    return claude_effort() or codex_effort() or canonical(os.environ.get('PARTNER_DEFAULT_EFFORT')) or 'medium'


def claude_content(effort):
    try:
        config = json.loads(CLAUDE.read_text()) if CLAUDE.exists() else {}
    except (OSError, ValueError):
        raise ValueError('Invalid Claude settings')
    if not isinstance(config, dict):
        raise ValueError('Invalid Claude settings')
    config['effortLevel'] = effort
    return (json.dumps(config, ensure_ascii=False, indent=2) + '\n').encode()


def codex_content(effort):
    if not CODEX.exists():
        return None
    source = CODEX.read_text()
    parsed = tomllib.loads(source)
    expected = dict(parsed, model_reasoning_effort=effort)
    pattern = re.compile(r'''(?m)^[ \t]*(?:model_reasoning_effort|"model_reasoning_effort"|'model_reasoning_effort')[ \t]*=[ \t]*(?:"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|[-+0-9A-Za-z_.:]+)[ \t]*(?:#.*)?$''')
    # A profile may define the same key.  Only the top-level assignment is the
    # managed setting; replacing a profile assignment would silently change a
    # different profile and make the result ambiguous.
    first_table = re.search(r'(?m)^[ \t]*\[', source)
    top = source if first_table is None else source[:first_table.start()]
    matches = list(pattern.finditer(top))
    if len(matches) > 1:
        raise ValueError('Ambiguous Codex effort')
    if matches:
        match = matches[0]
        candidate = source[:match.start()] + 'model_reasoning_effort = ' + json.dumps(effort) + source[match.end():]
    else:
        candidate = 'model_reasoning_effort = ' + json.dumps(effort) + '\n' + source
    if tomllib.loads(candidate) != expected:
        raise ValueError('Cannot update Codex effort')
    return candidate.encode()


def update_claude(effort):
    atomic_write(CLAUDE, claude_content(effort))


def update_codex(effort):
    content = codex_content(effort)
    if content is not None:
        atomic_write(CODEX, content)


def update_both(effort):
    # Parse and validate both candidates before replacing either file.  This is
    # intentionally separate from the writes so a malformed Codex file cannot
    # leave Claude updated while Codex remains stale.
    claude = claude_content(effort)
    codex = codex_content(effort)
    atomic_write(CLAUDE, claude)
    if codex is not None:
        atomic_write(CODEX, codex)


def main(argv):
    try:
        if argv[1:] == ['get']:
            result = {'ok': True, 'effort': current()}
        elif len(argv) == 3 and argv[1] == 'set' and canonical(argv[2]) == argv[2]:
            update_both(argv[2])
            result = {'ok': True, 'effort': argv[2]}
        else:
            print(json.dumps({'ok': False, 'error': 'invalid_effort'}))
            return 2
    except Exception as error:
        result = {'ok': False, 'error': type(error).__name__}
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result['ok'] else 1


if __name__ == '__main__':
    sys.exit(main(sys.argv))
