"""End the largest agent tool process before the container reaches its memory limit.

The kernel OOM killer would otherwise kill the whole container. Only descendants of a
Claude Code or Codex main process are candidates at the primary threshold, so the startup
script, web service, messaging bridge, engines and this watchdog keep running and the tool
call fails alone.

When memory approaches OOM with no killable tool subprocesses left and the managed web
backend itself dominates container memory under WP_SLEEP_ENABLED=1, a secondary fallback
recycles the web backend so wp-sleep-manager relaunches a clean instance while keeping the
container and messaging bridge alive.
"""

import os
from pathlib import Path
import signal
import sys
import time

THRESHOLD = 0.85
INTERVAL = 0.2
# Leave time for the killed process to release its memory before measuring again.
SETTLE = 2
# Claude Code also starts its bundled search tools from its own binary, under argv[0] such as rg.
ENGINES = {'claude', 'codex', 'codex.real'}
WEB_SERVICES = {'aionui-web', 'aioncore'}
PROTECTED = {'cc-connect', 'start.sh', 'wp-memory-watchdog.py', 'wp-sleep-manager.py'}
WEB_RECYCLE_THRESHOLD = 0.92
WEB_RECYCLE_SAMPLES = 3
WEB_RECYCLE_COOLDOWN_SECONDS = 120.0
WEB_RSS_MIN_RATIO = 0.30
WEB_RSS_MIN_MIB = 1024.0
WEB_TERM_WAIT_SECONDS = 2.0
PAGE = os.sysconf('SC_PAGE_SIZE')
MIB = 2 ** 20
GIB = 2 ** 30


def _env_float(name, default, minimum, maximum):
    raw = os.environ.get(name)
    if raw is None or raw == '':
        return default
    try:
        value = float(raw)
    except ValueError:
        return default
    return value if minimum <= value <= maximum else default


def _env_int(name, default, minimum, maximum):
    raw = os.environ.get(name)
    if raw is None or raw == '':
        return default
    try:
        value = int(raw)
    except ValueError:
        return default
    return value if minimum <= value <= maximum else default


class WatchdogState:
    def __init__(self):
        self.web_pressure_streak = 0
        self.last_web_recycle_at = None


def memory(cgroup):
    """Return (used, limit) in bytes, or None without a limit; reclaimable page cache is not used."""
    limit = (cgroup / 'memory.max').read_text().strip()
    if limit == 'max':
        return None
    stat = dict(line.split() for line in (cgroup / 'memory.stat').read_text().splitlines())
    used = int((cgroup / 'memory.current').read_text()) - int(stat['file']) + int(stat['shmem'])
    return used, int(limit)


def processes(proc):
    table = {}
    for entry in proc.iterdir():
        if not entry.name.isdigit():
            continue
        try:
            stat = (entry / 'stat').read_text()
            argv0 = (entry / 'cmdline').read_bytes().split(b'\0', 1)[0].decode(errors='replace')
            rss = int((entry / 'statm').read_text().split()[1]) * PAGE
        except (OSError, IndexError, ValueError):
            continue
        close = stat.rindex(')')
        fields = stat[close + 2:].split()
        table[int(entry.name)] = {
            'pid': int(entry.name), 'comm': stat[stat.index('(') + 1:close],
            'ppid': int(fields[1]), 'state': fields[0], 'argv0': os.path.basename(argv0), 'rss': rss,
            'starttime': int(fields[19]) if len(fields) > 19 else None}
    return table


def engine(process):
    # The Codex wrapper is a Python script, so its command name, not argv[0], names it.
    return process['argv0'] in ENGINES or process['comm'] == 'codex'


def _is_cc_connect(process):
    return process['argv0'].lower() == 'cc-connect' or process['comm'].lower() == 'cc-connect'


def web_service(process):
    return process['argv0'].lower() in WEB_SERVICES or process['comm'].lower() in WEB_SERVICES


def _ancestry(pid, table):
    chain, seen = [], set()
    while pid in table and pid not in seen:
        seen.add(pid)
        item = table[pid]
        chain.append(item)
        pid = item['ppid']
    return chain


def web_backend_processes(table):
    """Return live web backend body processes (aionui-web / aioncore), excluding engines and bridges."""
    result = []
    for process in table.values():
        if process.get('state') == 'Z':
            continue
        if process['argv0'].lower() in PROTECTED or process['comm'].lower() in PROTECTED:
            continue
        if not web_service(process):
            continue
        chain = _ancestry(process['pid'], table)
        if any(_is_cc_connect(node) or engine(node) for node in chain):
            continue
        result.append(process)
    return result


def largest_tool(table):
    best = None
    for process in table.values():
        if engine(process):
            continue
        parent, seen = process['ppid'], set()
        while parent in table and parent not in seen and not engine(table[parent]):
            seen.add(parent)
            parent = table[parent]['ppid']
        if parent in table and engine(table[parent]) and (best is None or process['rss'] > best['rss']):
            best = process
    return best


def _terminate_web_backend(web_procs, table, proc, wait=WEB_TERM_WAIT_SECONDS):
    """Send SIGTERM (escalating to SIGKILL if needed) to the managed web backend."""
    web_pids = {p['pid'] for p in web_procs}
    expected_starts = {p['pid']: p.get('starttime') for p in web_procs}
    roots = []
    for process in web_procs:
        ancestors = _ancestry(process['pid'], table)[1:]
        if not any(node['pid'] in web_pids for node in ancestors):
            roots.append(process['pid'])

    my_pgrp = os.getpgrp()
    group_targets = []
    group_members = {}
    covered_pids = set()
    for root_pid in roots:
        try:
            pgid = os.getpgid(root_pid)
        except (ProcessLookupError, PermissionError, OSError):
            pgid = None
        if pgid == root_pid and pgid != my_pgrp:
            group_targets.append(root_pid)
            members = {root_pid}
            covered_pids.add(root_pid)
            for process in web_procs:
                pid = process['pid']
                if pid == root_pid:
                    continue
                if not any(node['pid'] == root_pid for node in _ancestry(pid, table)):
                    continue
                try:
                    proc_pgid = os.getpgid(pid)
                except (ProcessLookupError, PermissionError, OSError):
                    proc_pgid = None
                if proc_pgid == pgid:
                    covered_pids.add(pid)
                    members.add(pid)
            group_members[root_pid] = members

    # Processes outside any root's process group (e.g. aioncore in its own pgrp) are signaled directly.
    direct_targets = [
        p['pid'] for p in sorted(web_procs, key=lambda item: item['pid'] in roots)
        if p['pid'] not in covered_pids
    ]

    def send_all(sig, only_pids=None):
        sent = False
        for pid in direct_targets:
            if only_pids is not None and pid not in only_pids:
                continue
            try:
                os.kill(pid, sig)
                sent = True
            except (ProcessLookupError, PermissionError, OSError):
                pass
        for pgid in group_targets:
            if only_pids is not None and not (group_members.get(pgid, set()) & only_pids):
                continue
            try:
                os.killpg(pgid, sig)
                sent = True
            except (ProcessLookupError, PermissionError, OSError):
                pass
        return sent

    def alive_web_pids():
        current = processes(proc)
        still = []
        for pid in web_pids:
            item = current.get(pid)
            if item is None or item.get('state') == 'Z' or not web_service(item):
                continue
            expected_start = expected_starts.get(pid)
            if expected_start is not None and item.get('starttime') != expected_start:
                continue
            still.append(pid)
        return still

    if not send_all(signal.SIGTERM):
        return None

    deadline = time.monotonic() + max(0.0, wait)
    while True:
        alive = alive_web_pids()
        if not alive:
            return 'SIGTERM'
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        time.sleep(min(0.1, remaining))

    send_all(signal.SIGKILL, only_pids=set(alive))
    return 'SIGTERM->SIGKILL'


def check(cgroup, proc, state=None, now=None):
    """Kill one tool process at 85%+, or recycle runaway web backend at 92%+ as OOM fallback."""
    if state is None:
        state = WatchdogState()
    now = time.monotonic() if now is None else now
    reading = memory(cgroup)
    if reading is None or reading[1] <= 0 or reading[0] < reading[1] * THRESHOLD:
        state.web_pressure_streak = 0
        return None
    table = processes(proc)
    victim = largest_tool(table)
    if victim is not None:
        state.web_pressure_streak = 0
        try:
            os.kill(victim['pid'], signal.SIGKILL)
        except ProcessLookupError:
            return None
        name = victim['comm'] if victim['argv0'] in (victim['comm'], '') else f"{victim['comm']}（{victim['argv0']}）"
        return (f"内存看护：容器内存 {reading[0] / GIB:.1f}/{reading[1] / GIB:.1f} GiB，"
                f"已结束 {name}，pid {victim['pid']}，占用 {victim['rss'] / GIB:.1f} GiB")

    # Layer 2 OOM fallback: protect the container and messaging bridge when no tool process can be killed.
    web_threshold = _env_float('WP_WATCHDOG_WEB_RECYCLE_THRESHOLD', WEB_RECYCLE_THRESHOLD, THRESHOLD, 0.99)
    if reading[0] < reading[1] * web_threshold:
        state.web_pressure_streak = 0
        return None
    if os.environ.get('WP_SLEEP_ENABLED') != '1':
        state.web_pressure_streak = 0
        return None
    web_procs = web_backend_processes(table)
    web_rss = sum(p['rss'] for p in web_procs)
    min_ratio = _env_float('WP_WATCHDOG_WEB_RSS_RATIO', WEB_RSS_MIN_RATIO, 0.05, 1.0)
    min_bytes = _env_float('WP_WATCHDOG_WEB_RSS_MIN_MIB', WEB_RSS_MIN_MIB, 1.0, 1024 * 1024) * MIB
    if not web_procs or (web_rss < reading[1] * min_ratio and web_rss < min_bytes):
        state.web_pressure_streak = 0
        return None

    state.web_pressure_streak += 1
    required_samples = _env_int('WP_WATCHDOG_WEB_RECYCLE_SAMPLES', WEB_RECYCLE_SAMPLES, 1, 50)
    if state.web_pressure_streak < required_samples:
        return None

    cooldown = _env_float('WP_WATCHDOG_WEB_RECYCLE_COOLDOWN_SECONDS', WEB_RECYCLE_COOLDOWN_SECONDS, 0.0, 24 * 3600)
    if state.last_web_recycle_at is not None and (now - state.last_web_recycle_at) < cooldown:
        return None

    term_wait = _env_float('WP_WATCHDOG_WEB_TERM_WAIT_SECONDS', WEB_TERM_WAIT_SECONDS, 0.0, 10.0)
    sig_used = _terminate_web_backend(web_procs, table, proc, wait=term_wait)
    state.web_pressure_streak = 0
    if sig_used is None:
        return None
    state.last_web_recycle_at = now
    names = '+'.join(sorted({p['comm'] or p['argv0'] for p in web_procs}))
    pids = ','.join(str(p['pid']) for p in sorted(web_procs, key=lambda item: item['pid']))
    pct = reading[0] / reading[1] * 100
    return (f"内存看护[OOM兜底]：容器内存 {reading[0] / GIB:.1f}/{reading[1] / GIB:.1f} GiB"
            f"（{pct:.0f}%，无工具子进程可杀），已回收网页后台 {names}（pid {pids}，"
            f"占用 {web_rss / GIB:.2f} GiB，信号 {sig_used}），等待轻休眠管理器自动拉起，飞书桥保持运行")


def main(cgroup=Path('/sys/fs/cgroup'), proc=Path('/proc')):
    try:
        if memory(cgroup) is None:
            print('内存看护：容器没有内存上限，不启动', file=sys.stderr)
            return
    except (OSError, ValueError, KeyError):
        print('内存看护：读不到容器内存用量，不启动', file=sys.stderr)
        return
    state = WatchdogState()
    while True:
        time.sleep(INTERVAL)
        line = check(cgroup, proc, state=state)
        if line:
            print(line, file=sys.stderr, flush=True)
            time.sleep(SETTLE)


if __name__ == '__main__':
    main()
