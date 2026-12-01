#!/bin/bash

# Start Orca only when the organization has enabled it.  This file is sourced
# by start.sh so the supervisor can be exercised without starting the whole
# image in the image tests.
start_orca() {
  local data_root=/data/.orca log_dir lock_file bind address port orca_bin orca_path orca_root web_root
  data_root=${ORCA_USER_DATA:-${ORCA_USER_DATA_PATH:-$data_root}}
  log_dir=${ORCA_LOG_DIR:-/data/.orca-logs}
  bind=''
  if command -v ip >/dev/null 2>&1; then
    bind=$(ip -4 -o addr show scope global 2>/dev/null | awk 'NR == 1 { sub(/\/.*/, "", $4); print $4; exit }')
  fi
  if [ -z "$bind" ]; then
    bind=$(hostname -i 2>/dev/null | tr ' ' '\n' | awk '$1 !~ /^127\./ && $1 != "::1" { print; exit }')
  fi
  [ -n "$bind" ] || bind=127.0.0.1
  port=${WP_ORCA_PORT:-6768}
  address=${WP_ORCA_ADDRESS:-$bind}
  orca_bin=${WP_ORCA_BIN:-orca}
  orca_path=$(command -v "$orca_bin" 2>/dev/null || printf '%s' "$orca_bin")
  # `orca` is an image wrapper; discover the packaged app root through the
  # real launcher so serve can still locate the bundled web client.
  if [ "$orca_bin" = orca ] && [ -x "${ORCA_REAL_BIN:-/opt/orca/bin/orca-ide}" ]; then
    orca_path=${ORCA_REAL_BIN:-/opt/orca/bin/orca-ide}
  fi
  orca_root=''
  if command -v readlink >/dev/null 2>&1; then
    orca_root=$(dirname "$(dirname "$(readlink -f -- "$orca_path" 2>/dev/null || printf '%s' "$orca_path")")")
  fi
  web_root=${ORCA_WEB_CLIENT_ROOT:-}
  if [ -z "$web_root" ] && [ -f "$orca_root/out/web/web-index.html" ]; then
    web_root="$orca_root/out/web"
  fi
  mkdir -p "$data_root" "$log_dir" || return 1
  chmod 700 "$data_root" "$log_dir" 2>/dev/null || true
  # Orca writes a JSON lock containing its pid. Only remove it after proving
  # that the recorded pid no longer exists; a live pid is never touched.
  lock_file="$data_root/orcad.lock"
  if [ -f "$lock_file" ]; then
    local lock_pid=''
    lock_pid=$(python3 -I - "$lock_file" <<'PY'
import json, sys
try:
    value = json.load(open(sys.argv[1], encoding='utf-8')).get('pid')
    if isinstance(value, int) and value > 0:
        print(value)
except (OSError, ValueError, TypeError):
    pass
PY
    )
    if [ -n "$lock_pid" ]; then
      if kill -0 "$lock_pid" 2>/dev/null; then
        echo "Orca lock belongs to live pid $lock_pid; leaving it in place" >&2
      else
        # kill -0 returns the same status for ESRCH and EPERM.  A visible
        # /proc entry means the pid still exists and the lock is not stale.
        if [ -e "/proc/$lock_pid" ]; then
          echo "Orca lock pid $lock_pid exists but is not signalable; leaving it in place" >&2
        else
          rm -f -- "$lock_file"
        fi
      fi
    fi
  fi
  # Provisioning needs the address selected from the container's real
  # interface; keep it available only while Orca is enabled.
  export WP_ORCA_LOCAL_HOST="$bind"
  (
    export ORCA_USER_DATA="$data_root" ORCA_SERVE_RUNTIME=orcad
    # The 1.4.281 CLI selects its daemon data root through this variable.
    export ORCA_USER_DATA_PATH="$data_root"
    export DO_NOT_TRACK=1 ORCA_TELEMETRY_DISABLED=1 IS_SANDBOX=1
    if [ -n "$web_root" ]; then
      # The packaged CLI discovers this hidden option from the app root. Keep
      # the public `orca serve` command unchanged while enabling webClientUrl.
      if [ "$web_root" = "$orca_root/out/web" ]; then
        export ORCA_SERVE_SUPERVISOR_APP_ROOT="$orca_root"
      elif [ -f "$web_root/web-index.html" ]; then
        export ORCA_SERVE_SUPERVISOR_APP_ROOT="$(dirname "$(dirname "$web_root")")"
      fi
    fi
    local delay=5 began status child_pid='' stopping=0
    stop_orcad() {
      stopping=1
      if [ -n "$child_pid" ]; then
        # setsid makes the daemon the process-group leader; the fallback also
        # handles minimal test environments without setsid.
        kill -TERM -- "-$child_pid" 2>/dev/null || kill -TERM "$child_pid" 2>/dev/null || true
        local deadline=$((SECONDS + 10))
        while kill -0 "$child_pid" 2>/dev/null && [ "$SECONDS" -lt "$deadline" ]; do
          sleep 0.1
        done
        if kill -0 "$child_pid" 2>/dev/null; then
          kill -KILL -- "-$child_pid" 2>/dev/null || kill -KILL "$child_pid" 2>/dev/null || true
        fi
      fi
    }
    trap stop_orcad TERM INT
    while :; do
      began=$SECONDS
      if command -v setsid >/dev/null 2>&1; then
        setsid "$orca_bin" serve --bind "$bind" --port "$port" --pairing-address "$address" --refuse-public \
          > >(sed -u -E '/[Pp]airing[[:space:]_-]*[Uu][Rr][Ll]|[Ww]eb client [Uu][Rr][Ll]:|pairing=/d' >> "$log_dir/serve.log") 2>&1 &
      else
        "$orca_bin" serve --bind "$bind" --port "$port" --pairing-address "$address" --refuse-public \
          > >(sed -u -E '/[Pp]airing[[:space:]_-]*[Uu][Rr][Ll]|[Ww]eb client [Uu][Rr][Ll]:|pairing=/d' >> "$log_dir/serve.log") 2>&1 &
      fi
      child_pid=$!
      wait "$child_pid"; status=$?
      child_pid=''
      [ "$stopping" -eq 1 ] && exit 0
      if [ $((SECONDS - began)) -ge 300 ]; then delay=5; fi
      echo "$(date '+%F %T') orcad exited (status $status), retrying in ${delay}s" >> "$log_dir/serve.log"
      sleep "$delay"
      delay=$((delay * 2 > 60 ? 60 : delay * 2))
    done
  ) &
  orca_supervisor_pid=$!
}

start_desktop_mcp_proxy() {
  [ "${WP_ORCA:-}" = 1 ] && [ -n "${PARTNER_INTERNAL_ORIGIN:-}" ] || return 0
  local proxy="$(dirname "${BASH_SOURCE[0]}")/wp-desktop-mcp-proxy.mjs"
  local log_dir=${ORCA_LOG_DIR:-/data/.orca-logs} proxy_url
  proxy_url=$(node "$proxy" --check 2>/dev/null) || return 0
  export WP_DESKTOP_MCP_PROXY_URL="$proxy_url"
  mkdir -p "$log_dir" || return 1
  chmod 700 "$log_dir" 2>/dev/null || true
  (
    local child='' delay=2 began status
    stop_desktop_proxy() {
      if [ -n "$child" ]; then
        kill -TERM "$child" 2>/dev/null || true
        wait "$child" 2>/dev/null || true
      fi
      exit 0
    }
    trap stop_desktop_proxy TERM INT
    while :; do
      began=$SECONDS
      node "$proxy" >> "$log_dir/desktop-mcp-proxy.log" 2>&1 &
      child=$!
      wait "$child"; status=$?
      child=''
      if [ $((SECONDS - began)) -ge 300 ]; then delay=2; fi
      echo "Desktop MCP proxy exited (status $status), retrying in ${delay}s" >> "$log_dir/desktop-mcp-proxy.log"
      sleep "$delay" & child=$!
      wait "$child"
      child=''
      delay=$((delay * 2 > 30 ? 30 : delay * 2))
    done
  ) &
  desktop_mcp_proxy_supervisor_pid=$!
}

start_oauth_mcp_proxy() {
  [ -z "${oauth_mcp_proxy_supervisor_pid:-}" ] || return 0
  [ -n "${WP_OAUTH_MCP_SERVERS:-}" ] && [ -n "${PARTNER_INTERNAL_ORIGIN:-}" ] || return 0
  local proxy="$(dirname "${BASH_SOURCE[0]}")/wp-oauth-mcp-proxy.mjs"
  local log_dir=${ORCA_LOG_DIR:-/data/.orca-logs}
  node "$proxy" --check >/dev/null 2>&1 || return 0
  mkdir -p "$log_dir" || return 1
  chmod 700 "$log_dir" 2>/dev/null || true
  (
    local child='' delay=2 began status
    stop_oauth_proxy() {
      if [ -n "$child" ]; then
        kill -TERM "$child" 2>/dev/null || true
        wait "$child" 2>/dev/null || true
      fi
      exit 0
    }
    trap stop_oauth_proxy TERM INT
    while :; do
      began=$SECONDS
      node "$proxy" >> "$log_dir/oauth-mcp-proxy.log" 2>&1 &
      child=$!
      wait "$child"; status=$?
      child=''
      if [ $((SECONDS - began)) -ge 300 ]; then delay=2; fi
      echo "OAuth MCP proxy exited (status $status), retrying in ${delay}s" >> "$log_dir/oauth-mcp-proxy.log"
      sleep "$delay" & child=$!
      wait "$child"
      child=''
      delay=$((delay * 2 > 30 ? 30 : delay * 2))
    done
  ) &
  oauth_mcp_proxy_supervisor_pid=$!
}

start_orca_if_enabled() {
  if [ "${WP_ORCA:-}" = 1 ]; then
    start_desktop_mcp_proxy || echo "Desktop MCP proxy supervisor unavailable; startup continues." >&2
    start_oauth_mcp_proxy || echo "OAuth MCP proxy supervisor unavailable; startup continues." >&2
    start_orca || echo "警告：Orca 未能启动监督器，继续启动其他服务" >&2
    # Provisioning is deliberately independent of the daemon supervisor: a
    # failed browser or pairing attempt must never take Orca down. Keep trying
    # while this container is alive, with a bounded exponential backoff.
    if [ -x "${WP_ORCA_PROVISION_BIN:-/opt/workpartner/bin/wp-orca-provision}" ]; then
      supervise_orca_provision() {
        local delay=${WP_ORCA_PROVISION_RETRY_INITIAL:-10}
        local max_delay=${WP_ORCA_PROVISION_RETRY_MAX:-300}
        local child='' status
        trap 'if [ -n "$child" ]; then kill "$child" 2>/dev/null || true; wait "$child" 2>/dev/null || true; fi; exit 0' TERM INT
        while :; do
          "${WP_ORCA_PROVISION_BIN:-/opt/workpartner/bin/wp-orca-provision}" >/dev/null 2>&1 &
          child=$!
          wait "$child"; status=$?
          child=''
          [ "$status" -eq 0 ] && return 0
          sleep "$delay" & child=$!
          wait "$child" || return 0
          child=''
          if [ "$delay" -lt "$max_delay" ]; then
            delay=$((delay * 2 > max_delay ? max_delay : delay * 2))
          fi
        done
      }
      supervise_orca_provision &
      orca_provision_pid=$!
    fi
  fi
}
