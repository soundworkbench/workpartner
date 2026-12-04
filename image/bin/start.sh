#!/bin/bash
# 新版工作伙伴容器入口：AionUi 网页版 + Claude Code 消息桥，两个入口共用 /data/work。
# 钥匙只从只读挂载读进环境变量，不落盘。AionUi 只在容器网络里监听，入口只有网关。
set -u
# Startup milestones go to the container log so slow restarts can be traced to a step.
started=${EPOCHREALTIME//[!0-9]/}
mark() { echo "[startup] $1 +$(( (${EPOCHREALTIME//[!0-9]/} - started) / 1000 ))ms" >&2; }
export HOME=/data
# The image carries only its selected organization and non-secret configuration.
ORG_ENV=$(mktemp) || exit 1
if ! node /opt/workpartner/organization/resolve.mjs next-env > "$ORG_ENV"; then
  rm -f "$ORG_ENV"; exit 1
fi
. "$ORG_ENV"
rm -f "$ORG_ENV"
ANTHROPIC_API_KEY=$(cat "$PARTNER_MODEL_KEY_FILE") || { echo "读不到模型钥匙，请检查只读挂载" >&2; exit 1; }
export ANTHROPIC_API_KEY
export "$PARTNER_MODEL_KEY_ENV=$ANTHROPIC_API_KEY"
export DISABLE_AUTOUPDATER=1 CODEX_HOME=/data/.codex
# Inherit the organization sub-agent default (or a deployment override).
export CLAUDE_CODE_SUBAGENT_MODEL
# A key without the organization's Claude models runs Claude Code on model.fallbackDefaults.
if access_env=$(python3 -I /opt/workpartner/bin/wp-model-access.py); then
  eval "$access_env"
else
  echo "警告：未按钥匙权限调整模型，继续启动" >&2
fi

mkdir -p /data/work /data/.claude/skills "$CODEX_HOME/skills" || exit 1
# AionUi 把上传的附件固定写到 /tmp/aionui：指到工作目录的“上传”文件夹，网页、文件栏和消息桥都看得到，容器重建也不丢。
# 同一容器里旧版留下的真实目录先并进去（不覆盖同名），再换成软链。
mkdir -p /data/work/上传 || exit 1
if [ -d /tmp/aionui ] && [ ! -L /tmp/aionui ]; then
  cp -an /tmp/aionui/. /data/work/上传/ && rm -rf /tmp/aionui || exit 1
fi
ln -sfnT /data/work/上传 /tmp/aionui || exit 1
# Follow organization defaults until the user chooses a different model.
python3 -I /opt/workpartner/bin/wp-model-defaults.py claude \
  /opt/workpartner/home/claude-settings.json /data/.claude/settings.json \
  "$ANTHROPIC_MODEL" "$PARTNER_DEFAULT_EFFORT" || exit 1
bash /opt/workpartner/agent-baseline/install.sh /data/.claude /data/.claude/hooks >/dev/null 2>&1 || echo "警告：防阻塞钩子没装上，继续启动" >&2
# Claude's environment model must agree with an existing personal selection.
ANTHROPIC_MODEL=$(python3 -I -c 'import json, os; print(json.load(open("/data/.claude/settings.json")).get("model") or os.environ["ANTHROPIC_MODEL"])') || exit 1
export ANTHROPIC_MODEL
cp -R /opt/workpartner/skills/. /data/.claude/skills/
# Codex links to the image skills; existing personal directories take priority.
for d in /opt/workpartner/skills/*/; do ln -sfnT "${d%/}" "$CODEX_HOME/skills/$(basename "$d")" 2>/dev/null; done
# Keep dangling company links: withdrawing a skill must not make a future startup adopt personal files.
# Broken skill links remain until explicitly removed; company links are managed by wp-skill.
python3 -I /opt/workpartner/bin/wp-market refresh-preinstalled || echo "警告：预装的共享技能暂不可用" >&2
# 引擎启动前校正早期模型名，再比较组织默认值。
if [ -f "$CODEX_HOME/config.toml" ]; then
  python3 -I /opt/workpartner/bin/wp-normalize-codex-model.py "$CODEX_HOME/config.toml" || echo "警告：未更新 Codex 配置，继续启动" >&2
fi
python3 -I /opt/workpartner/bin/wp-model-defaults.py codex \
  /opt/workpartner/home/codex-config.toml "$CODEX_HOME/config.toml" \
  "$PARTNER_CODEX_MODEL" "$PARTNER_DEFAULT_EFFORT" || exit 1
# Refresh existing bridge settings before it starts; a failed migration only warns.
python3 -I /opt/workpartner/bin/wp-bridge-defaults.py /data/.cc-connect/config.toml \
  || echo "警告：未更新消息桥配置，继续启动" >&2
# 首次写整份说明；原样旧模板整份升级；个人说明只同步统一块，已有 AGENTS.md 不动。
if ! instructions_error=$(python3 -I /opt/workpartner/bin/wp-sync-instructions.py \
  /opt/workpartner/home/CLAUDE.md /data/work "${PARTNER_USER_NAME:-同事}" 2>&1); then
  printf '警告：%s；继续启动，下次启动重试。\n' "$instructions_error" >&2
fi

# Published credential links must exist before MCP clients and AionUi start.
. /opt/workpartner/bin/wp-init-hooks.sh
wp_ensure_srv_directory
wp_init_hooks

# MCP discovery has a three-second total deadline; failures do not block startup.
node /opt/workpartner/bin/wp-mcp-start.mjs || echo "Managed MCP setup unavailable; startup continues." >&2

cd /data/work
bridge_supervisor_pid=''
orca_supervisor_pid=''
orca_provision_pid=''
desktop_mcp_proxy_supervisor_pid=''
oauth_mcp_proxy_supervisor_pid=''
sleep_manager_pid=''
ai_score_run_pid=''
ai_score_daemon_pid=''
. /opt/workpartner/bin/orca-supervisor.sh
cleanup() {
  local -a pids
  mapfile -t pids < <(jobs -p)
  if [ "${#pids[@]}" -gt 0 ]; then kill "${pids[@]}" 2>/dev/null || true; fi
  if [ -n "$bridge_supervisor_pid" ]; then wait "$bridge_supervisor_pid" 2>/dev/null || true; fi
  if [ -n "$orca_supervisor_pid" ]; then wait "$orca_supervisor_pid" 2>/dev/null || true; fi
  if [ -n "$orca_provision_pid" ]; then wait "$orca_provision_pid" 2>/dev/null || true; fi
  if [ -n "$desktop_mcp_proxy_supervisor_pid" ]; then wait "$desktop_mcp_proxy_supervisor_pid" 2>/dev/null || true; fi
  if [ -n "$oauth_mcp_proxy_supervisor_pid" ]; then wait "$oauth_mcp_proxy_supervisor_pid" 2>/dev/null || true; fi
  if [ -n "$sleep_manager_pid" ]; then wait "$sleep_manager_pid" 2>/dev/null || true; fi
  if [ -n "$ai_score_run_pid" ]; then wait "$ai_score_run_pid" 2>/dev/null || true; fi
  if [ -n "$ai_score_daemon_pid" ]; then wait "$ai_score_daemon_pid" 2>/dev/null || true; fi
}
trap cleanup EXIT
trap 'exit 0' TERM INT
# Near the memory limit, end the largest agent tool command instead of losing the whole container.
python3 -I /opt/workpartner/bin/wp-memory-watchdog.py &
AIONUI_PORT=${AIONUI_PORT:-25808}

start_oauth_mcp_proxy || echo "OAuth MCP proxy supervisor unavailable; startup continues." >&2
start_orca_if_enabled
# 上次被杀时还在回复的网页对话各加一行中断提示；飞书对话由消息桥自己续做或提示。
python3 -I /opt/workpartner/bin/wp-interrupted.py /data/aionui-data/aionui-backend.db
mark configured
if [ "${WP_SLEEP_ENABLED:-}" = 1 ]; then
  # 轻休眠管理器独立托管网页和预览；消息桥、OAuth 代理和本脚本继续运行。
  python3 -I /opt/workpartner/bin/wp-sleep-manager.py &
  sleep_manager_pid=$!
  service_pids=("$sleep_manager_pid")
else
  /opt/aionui/aionui-web start --static-dir /opt/aionui/static-wp --remote --port "$AIONUI_PORT" --no-open --data-dir /data/aionui-data &
  service_pids=("$!")
fi
python3 -I /opt/workpartner/bin/wp-agent sync || echo "警告：未同步助手说明，继续启动" >&2
python3 -I /opt/workpartner/bin/wp-sync-instructions.py \
  /opt/workpartner/home/CLAUDE.md /data/work "${PARTNER_USER_NAME:-同事}" --watch &
# Daily score collection is deliberately detached from service startup.  It only
# reads metadata and never participates in the web-process sleep/wake lifecycle.
python3 -I /opt/workpartner/bin/wp-ai-score.py run --backfill-days 10 >/dev/null 2>&1 &
ai_score_run_pid=$!
python3 -I /opt/workpartner/bin/wp-ai-score.py daemon >/dev/null 2>&1 &
ai_score_daemon_pid=$!
# 守护进程等待扫码配置落盘；消息桥退出只触发局部重启。
# 守护进程自己退出时按 5 秒起、最长 60 秒退避重新拉起；连续运行满 5 分钟后退避复位。
supervise_bridge() {
  local delay=5 began status reason child=''
  trap 'kill "$child" 2>/dev/null; wait "$child" 2>/dev/null; exit 0' TERM
  while :; do
    began=$SECONDS
    python3 -I /opt/workpartner/bin/wp-feishu-bot.py supervise --started "${started:0:-6}.${started: -6}" &
    child=$!
    wait "$child"; status=$?
    if [ $((SECONDS - began)) -ge 300 ]; then delay=5; fi
    if [ "$status" -gt 128 ]; then reason="信号 $(kill -l $((status - 128)))"; else reason="退出码 $status"; fi
    echo "消息桥守护进程退出（$reason），${delay} 秒后重启" >&2
    sleep "$delay" & child=$!
    wait "$child"
    delay=$((delay * 2 > 60 ? 60 : delay * 2))
    echo "消息桥守护进程重启" >&2
  done
}
supervise_bridge &
bridge_supervisor_pid=$!

# 每次启动校正助手（只开 ChatGPT 和 Claude，ChatGPT 排第一；没有 Claude 权限就只开 ChatGPT），第一次还写中文和默认助手。
# 失败不影响启动，下次启动重试。
for _ in $(seq 60); do curl -sf -o /dev/null "http://127.0.0.1:$AIONUI_PORT/api/assistants" && break; sleep 1; done
mark web-answered
python3 -I /opt/workpartner/bin/wp-seed.py "http://127.0.0.1:$AIONUI_PORT"

# 网关启用预览时先写入个人 relay key；独立启动且没有 key 时只运行对话入口。
if [ "${WP_SLEEP_ENABLED:-}" != 1 ] && [ -f /data/.zp-preview-relay-key ]; then
  node /opt/workpartner/preview/workspace.mjs "$PARTNER_GATEWAY_ORIGIN" &
  service_pids+=("$!")
fi
# Restart when a service exits, ignoring adopted detached exec processes.
wait -n "${service_pids[@]}"
exit $?
