"""每次启动校正助手：只开目录与钥匙允许的 ChatGPT（Codex）和 Claude，ChatGPT 排第一。
没有可用模型的助手关闭，开通后下次启动自动出现；查询失败时按组织目录保留入口。
第一次运行还把界面设为中文；保留可用的个人选择，否则选第一个可用助手。
容器内运行：python3 -I wp-seed.py http://127.0.0.1:25808 。后端是本地模式，接口不需要登录。
显示名 ChatGPT、Claude 和图标由网页的 wp-overlay.js 换，AionUi 里登记的名字仍是 Codex CLI、Claude Code。
本人钥匙能用的模型清单每次启动写进 AionUi 的客户端设置 wp.models，网页输入框下面的模型选择只列这些；
引擎默认推理强度写进 wp.effort，对话没写推理强度时按钮按它显示。"""
import json, os, sys, time, tomllib, urllib.request

BASE = sys.argv[1] if len(sys.argv) > 1 else 'http://127.0.0.1:25808'
ORDER = ('codex', 'claude')  # 显示顺序；第一个是默认
FIRST_RUN = os.environ.get('WP_SEED_FIRST_RUN', '/data/.wp-seed-v2')


def canonical_effort(value):
    value = 'high' if value in ('xhigh', 'max') else value
    return value if value in ('low', 'medium', 'high') else None


def call(method, path, body=None, base=BASE, headers=None, timeout=None, retries=None, backoff=None):
    import http.client
    import time as _time
    import urllib.error

    if timeout is None:
        timeout = max(0.05, float(os.environ.get('WP_SEED_HTTP_TIMEOUT', '30')))
    if retries is None:
        default_retries = 1 if method.upper() == 'POST' else int(os.environ.get('WP_SEED_HTTP_RETRIES', '3'))
        retries = max(1, default_retries)
    else:
        retries = max(1, int(retries))
    if backoff is None:
        backoff = max(0.0, float(os.environ.get('WP_SEED_HTTP_BACKOFF', '1.0')))

    payload = None if body is None else json.dumps(body).encode()
    req_headers = {
        'Content-Type': 'application/json',
        'User-Agent': 'WorkPartner/1 (+https://github.com/soundworkbench/workpartner)',
        **(headers or {}),
    }

    for attempt in range(1, retries + 1):
        req = urllib.request.Request(base + path, method=method, data=payload, headers=req_headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                text = r.read().decode() or 'null'
            data = json.loads(text)
            return data.get('data', data) if isinstance(data, dict) and 'success' in data else data
        except urllib.error.HTTPError as e:
            if not (500 <= e.code < 600) or attempt >= retries:
                raise
            delay = backoff * attempt
            print(f'请求 {method} {path} 失败（HTTPError {e.code}），{delay:.2f}s 后重试（{attempt}/{retries}）', file=sys.stderr)
            if delay > 0:
                _time.sleep(delay)
        except (TimeoutError, ConnectionError, urllib.error.URLError, http.client.HTTPException) as e:
            if attempt >= retries:
                raise
            delay = backoff * attempt
            print(f'请求 {method} {path} 失败（{type(e).__name__}: {e}），{delay:.2f}s 后重试（{attempt}/{retries}）', file=sys.stderr)
            if delay > 0:
                _time.sleep(delay)


def bare(base=BASE):
    """返回 {后端: 助手}，只含已检测到的 Codex、Claude Code 对应的“裸”助手。"""
    agents = {a['id']: a.get('backend') for a in call('GET', '/api/agents/management', base=base) if a.get('installed')}
    out = {}
    for a in call('GET', '/api/assistants', base=base):
        backend = agents.get(a.get('agent_id'))
        if a.get('source') == 'generated' and backend in ORDER:
            out.setdefault(backend, a)
    return out


def codex_acp_bridge_path():
    return '/opt/workpartner/bin/wp-codex-acp-bridge.mjs'


def codex_acp_spec():
    return {
        'name': 'ChatGPT',
        'command': 'node',
        'args': [codex_acp_bridge_path()],
        'env': [],
        'icon': '/assets/wp-agents/chatgpt.svg',
    }


def is_codex_acp_agent(agent):
    if not isinstance(agent, dict):
        return False
    bridge = codex_acp_bridge_path()
    args = agent.get('args')
    if isinstance(args, list) and any(bridge in str(x) for x in args):
        return True
    if bridge in str(agent.get('command') or ''):
        return True
    for nested_key in ('config', 'custom_config'):
        cfg = agent.get(nested_key)
        if isinstance(cfg, dict):
            nested_args = cfg.get('args')
            if isinstance(nested_args, list) and any(bridge in str(x) for x in nested_args):
                return True
            if bridge in str(cfg.get('command') or ''):
                return True
    return False


def codex_acp_drifted(agent):
    spec = codex_acp_spec()
    if agent.get('name') != spec['name']:
        return True
    if agent.get('command') is not None and agent.get('command') != spec['command']:
        return True
    if agent.get('args') is not None and list(agent.get('args')) != spec['args']:
        return True
    if agent.get('env') is not None and (not isinstance(agent.get('env'), list) or list(agent.get('env')) != spec['env']):
        return True
    icon = agent.get('icon') if 'icon' in agent else agent.get('avatar')
    if icon is not None and icon != spec['icon']:
        return True
    return False


def find_codex_acp_agent(agents):
    for agent in agents or []:
        if is_codex_acp_agent(agent):
            return agent
    return None


def find_assistant_for_agent(assistants, agent_id):
    for item in assistants or []:
        if item.get('agent_id') == agent_id:
            return item
    for item in assistants or []:
        if item.get('id') in (agent_id, f'bare:{agent_id}'):
            return item
    return None


def parse_codex_acp_config():
    raw = os.environ.get('WP_CODEX_ACP_CONFIG') or ''
    if not raw.strip():
        return {}
    try:
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, dict) else {}
    except ValueError:
        return {}


def sync_codex_acp(base=BASE, wait_attempts=15, poll_interval=1.0):
    agents = call('GET', '/api/agents/management', base=base) or []
    existing = find_codex_acp_agent(agents)
    enabled = os.environ.get('WP_CODEX_ACP_ENABLED') == '1'
    if not enabled:
        if existing and existing.get('enabled') is not False:
            call('PATCH', f"/api/agents/{existing['id']}/enabled", {'enabled': False}, base=base)
        return None, None

    spec = codex_acp_spec()
    if existing is None:
        import http.client
        import urllib.error
        try:
            created = call('POST', '/api/agents/custom', spec, base=base)
        except (TimeoutError, ConnectionError, urllib.error.URLError, http.client.HTTPException) as e:
            if isinstance(e, urllib.error.HTTPError) and not (500 <= e.code < 600):
                raise
            print(f'创建 ChatGPT ACP 自定义助手遇到瞬时异常（{type(e).__name__}: {e}），核实后重试', file=sys.stderr)
            refreshed = find_codex_acp_agent(call('GET', '/api/agents/management', base=base) or [])
            created = refreshed if refreshed is not None else call('POST', '/api/agents/custom', spec, base=base)
        agent_id = created.get('id') if isinstance(created, dict) else None
        agent_backend = created.get('backend') if isinstance(created, dict) else None
        if not agent_id:
            refreshed = find_codex_acp_agent(call('GET', '/api/agents/management', base=base) or [])
            agent_id = refreshed.get('id') if refreshed else None
            agent_backend = refreshed.get('backend') if refreshed else None
        if not agent_id:
            raise RuntimeError('POST /api/agents/custom did not return an agent id')
        if not isinstance(created, dict) or created.get('enabled') is not True:
            call('PATCH', f'/api/agents/{agent_id}/enabled', {'enabled': True}, base=base)
    else:
        agent_id = existing['id']
        agent_backend = existing.get('backend')
        if codex_acp_drifted(existing):
            call('PUT', f'/api/agents/custom/{agent_id}', spec, base=base)
        if existing.get('enabled') is not True:
            call('PATCH', f'/api/agents/{agent_id}/enabled', {'enabled': True}, base=base)

    assistant = None
    attempts = max(1, int(wait_attempts))
    for idx in range(attempts):
        assistant = find_assistant_for_agent(call('GET', '/api/assistants', base=base) or [], agent_id)
        if assistant is not None:
            break
        if idx + 1 < attempts:
            time.sleep(poll_interval)
    if assistant is None:
        raise RuntimeError(f'Timed out waiting for generated assistant for {agent_id}')

    cfg = parse_codex_acp_config()
    client_cfg = dict(cfg)
    client_cfg['enabled'] = True
    client_cfg['agentId'] = agent_id
    client_cfg['assistantId'] = assistant['id']
    client_cfg['backend'] = assistant.get('backend') or agent_backend or 'custom'
    return assistant, client_cfg


def model_names(model_id):
    """model 多实例入口的模型名带实例前缀（mp-q/claude/claude-opus-5-5、mp-codex/gpt-6.1-sol），
    路由组和自动路由写成 group/claude-…、auto/claude-…。保留原名，同时补齐公司目录的 claude/…、codex/… 名字和中性目录的裸名。"""
    parts = model_id.split('/')
    scope = None
    if len(parts) > 1 and parts[0].startswith('mp-'):
        scope = parts[0]
        parts = parts[1:]
    base = parts[-1]
    names = {model_id}
    normalized = '/'.join(parts)
    # Only the unscoped wildcard itself grants every model.  A scoped wildcard
    # such as mp-codex/* must not collapse into permission for '*'.
    if normalized != '*' or model_id == '*':
        names.add(normalized)
    elif scope:
        names.add(scope[3:] + '/*')
    # A scoped wildcard such as codex/* must never become permission for *.
    if base != '*':
        names.add(base)
    if base.startswith('claude-'):
        names.add('claude/' + base)
    elif base.startswith('gpt-'):
        names.add('codex/' + base)
    return names


def key_models():
    """模型服务的模型列表按钥匙权限过滤；查不到时返回 None（按组织目录保留入口）。"""
    try:
        models = call('GET', '/v1/models', base=os.environ['ANTHROPIC_BASE_URL'],
                      headers={'x-api-key': os.environ['ANTHROPIC_API_KEY'], 'anthropic-version': '2023-06-01'},
                      timeout=15, retries=1)
        return sorted({n for m in models.get('data', []) for n in model_names(str(m.get('id', '')))})
    except Exception as e:
        print(f'查不到模型权限（{type(e).__name__}），按组织目录保留助手', file=sys.stderr)
        return None


def backend_allowed(backend, models, config):
    """An explicit empty catalog disables an engine even when key discovery fails."""
    permissions = None if models is None else {
        name for model in models for name in model_names(str(model))
    }

    def matches(names):
        return permissions is None or any(
            name in permissions or any(p.endswith('*') and name.startswith(p[:-1]) for p in permissions)
            for name in names
        )

    catalog = config.get('catalog', {})
    if backend in catalog:
        entries = catalog[backend]
        return any(matches(
            (model_names(entry['key']) | {f'{backend}/{entry["key"]}'})
            if '/' not in entry['key'] else {entry['key']}
        ) for entry in entries)
    # Older containers did not inject a catalog. Keep their discovery behavior,
    # symmetrically recognizing normalized Codex and Claude names.
    prefixes = ('codex/', 'gpt-', 'mp-codex/') if backend == 'codex' else (os.environ.get('PARTNER_CLAUDE_MODEL_PREFIX', 'claude'),)
    return permissions is None or any(m.startswith(prefixes) or m == '*' for m in permissions)


def engine_efforts():
    """引擎自己的默认推理强度（对话没写推理强度时实际用的值），网页输入框下面的按钮按它显示。"""
    out = {}
    try:
        value = canonical_effort(json.load(open('/data/.claude/settings.json')).get('effortLevel'))
        if value:
            out['claude'] = value
    except Exception:
        pass
    try:
        for line in open(os.path.join(os.environ.get('CODEX_HOME', '/data/.codex'), 'config.toml')):
            k, _, v = line.partition('=')
            if k.strip() == 'model_reasoning_effort':
                value = canonical_effort(v.strip().strip('"'))
                if value:
                    out['codex'] = value
                break
    except OSError:
        pass
    return {k: v for k, v in out.items() if v}


def engine_models():
    """Read personal engine selections so the picker uses the same implicit defaults."""
    out = {}
    for backend, file, load in [
        ('claude', '/data/.claude/settings.json', lambda f: json.load(f)),
        ('codex', os.path.join(os.environ.get('CODEX_HOME', '/data/.codex'), 'config.toml'), lambda f: tomllib.loads(f.read())),
    ]:
        try:
            with open(file) as source:
                model = load(source).get('model')
                if model:
                    out[backend] = model
        except (OSError, ValueError):
            pass
    return out


# 后端启动时检测 PATH 上的 codex、claude；等两者都出现（最多约 30 秒）。
for _idx in range(max(1, int(os.environ.get('WP_SEED_WAIT_ATTEMPTS', '30')))):
    found = bare(base=BASE)
    if len(found) == len(ORDER):
        break
    if _idx + 1 < max(1, int(os.environ.get('WP_SEED_WAIT_ATTEMPTS', '30'))):
        time.sleep(float(os.environ.get('WP_SEED_POLL_INTERVAL', '1')))

custom_assistant, codex_acp_client = None, None
try:
    custom_assistant, codex_acp_client = sync_codex_acp(
        base=BASE,
        wait_attempts=min(max(1, int(os.environ.get('WP_SEED_WAIT_ATTEMPTS', '30'))), 15),
        poll_interval=float(os.environ.get('WP_SEED_POLL_INTERVAL', '1')),
    )
except Exception as e:
    print(f'同步 ChatGPT ACP 自定义助手失败（{type(e).__name__}: {e}），继续启动', file=sys.stderr)

if not found and not custom_assistant:
    sys.exit('找不到 Codex 和 Claude Code 助手')
models = key_models()
config = json.loads(os.environ.get('WORKPARTNER_MODEL_CONFIG') or '{}')
for backend in ORDER:
    if backend in found and not backend_allowed(backend, models, config):
        found.pop(backend)
        print(f'目录或模型钥匙没有可用 {backend} 模型，助手关闭')
if custom_assistant:
    keep = [custom_assistant['id']] + [found[b]['id'] for b in ORDER if b in found and b != 'codex']
else:
    keep = [found[b]['id'] for b in ORDER if b in found]

for a in call('GET', '/api/assistants', base=BASE):
    want = a['id'] in keep
    state = {'enabled': want}
    if want:
        state['sort_order'] = -10 + keep.index(a['id'])
    if a.get('enabled') != want or (want and a.get('sort_order') != state['sort_order']):
        call('PATCH', f"/api/assistants/{a['id']}/state", state, base=BASE)
client = call('GET', '/api/settings/client', base=BASE) or {}
update = {'assistants.enabledOrder': keep}
if os.environ.get('WORKPARTNER_MODEL_CONFIG'):
    update['wp.modelConfig'] = config
# Clear stale permission data after a failed lookup as well.
update['wp.models'] = models
update['wp.effort'] = engine_efforts()
update['wp.engineModels'] = engine_models()
update['wp.codexAcp'] = codex_acp_client
first = not os.path.exists(FIRST_RUN)
if first or client.get('guid.lastAssistantId') not in keep:
    update['guid.lastAssistantId'] = keep[0] if keep else None
if first:
    call('PATCH', '/api/settings', {'language': os.environ.get('PARTNER_DEFAULT_LANGUAGE', 'zh-CN')}, base=BASE)
call('PUT', '/api/settings/client', update, base=BASE)
if first:
    open(FIRST_RUN, 'w').close()
print('助手：' + '、'.join(keep) + f"；默认 {update.get('guid.lastAssistantId', client.get('guid.lastAssistantId'))}")
