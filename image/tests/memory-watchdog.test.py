"""The memory watchdog ends only the largest agent tool process under memory pressure."""
import importlib.util
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('watchdog', ROOT / 'bin/wp-memory-watchdog.py')
watchdog = importlib.util.module_from_spec(spec)
spec.loader.exec_module(watchdog)

MIB = 2 ** 20
# Holds MiB and prints its pid; argv[0] decides sys.executable, so the interpreter comes from HOLD_PYTHON. "tool" starts a child the way Claude Code starts its bundled
# search (a shell execs the engine binary as rg), then reports how that child ended.
HOLD = '''import os, subprocess, sys, time
block = bytearray(int(sys.argv[1]) * 2 ** 20)
for i in range(0, len(block), 4096): block[i] = 1
if sys.argv[2:3] == ['claude']: open('/proc/self/comm', 'w').write('claude')
print(os.getpid(), flush=True)
if sys.argv[2:3] == ['tool']:
    tool = subprocess.Popen(['bash', '-c', 'exec -a rg "$0" "$1" "$2" claude', os.environ['HOLD_PYTHON'], __file__, sys.argv[3]])
    print(tool.pid, tool.wait(), flush=True)
time.sleep(60)
'''


class MemoryWatchdogTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.cgroup = self.root / 'cgroup'
        self.proc = self.root / 'proc'
        self.cgroup.mkdir()
        self.proc.mkdir()
        self.script = self.root / 'hold.py'
        self.script.write_text(HOLD)

    def usage(self, current, limit=1000 * MIB, file=0, shmem=0):
        (self.cgroup / 'memory.max').write_text(f'{limit}\n')
        (self.cgroup / 'memory.current').write_text(f'{current}\n')
        (self.cgroup / 'memory.stat').write_text(f'anon {current - file}\nfile {file}\nshmem {shmem}\n')

    def fake(self, pid, comm, ppid, argv0, mib):
        entry = self.proc / str(pid)
        entry.mkdir()
        (entry / 'stat').write_text(f'{pid} ({comm}) S {ppid} {pid} {pid} 0 -1\n')
        (entry / 'cmdline').write_bytes(argv0.encode() + b'\0--flag\0')
        (entry / 'statm').write_text(f'1 {mib * MIB // watchdog.PAGE} 0\n')

    def hold(self, mib, argv0, *extra):
        """Start a real process; only processes started here are visible to the watchdog."""
        child = subprocess.Popen([argv0, self.script, str(mib), *extra], executable=sys.executable,
                                 env={**os.environ, 'HOLD_PYTHON': sys.executable}, stdout=subprocess.PIPE, text=True)
        self.addCleanup(lambda: (child.kill(), child.wait(), child.stdout.close()))
        self.assertEqual(int(child.stdout.readline()), child.pid)
        os.symlink(f'/proc/{child.pid}', self.proc / str(child.pid))
        return child

    def test_kills_only_the_runaway_tool_of_a_live_engine(self):
        engine = self.hold(96, 'claude', 'tool', '64')
        tool = int(engine.stdout.readline())
        os.symlink(f'/proc/{tool}', self.proc / str(tool))
        outsider = self.hold(128, 'aioncore')

        self.usage(900 * MIB)
        line = watchdog.check(self.cgroup, self.proc)

        self.assertEqual(engine.stdout.readline().split(), [str(tool), '-9'])
        self.assertIsNone(engine.poll())
        self.assertIsNone(outsider.poll())
        self.assertIsNotNone(re.fullmatch(rf'内存看护：容器内存 0\.9/1\.0 GiB，已结束 claude（rg），pid {tool}，占用 0\.\d GiB', line), line)

    def test_engines_and_services_are_never_chosen(self):
        self.fake(1, 'start.sh', 0, '/bin/bash', 50)
        self.fake(10, 'aioncore', 1, 'aioncore', 3000)
        self.fake(11, 'cc-connect', 1, 'cc-connect', 3000)
        self.fake(20, 'codex', 10, '/usr/bin/python3', 40)
        self.fake(21, 'codex.real', 20, '/opt/bin/codex.real', 2000)
        self.fake(22, 'bash', 21, '/bin/bash', 5)
        self.fake(23, 'python3 (x)', 22, 'python3', 300)
        self.fake(30, 'claude', 11, '/opt/claude/bin/claude', 2500)
        self.fake(31, 'claude', 30, 'rg', 200)
        self.assertEqual(watchdog.largest_tool(watchdog.processes(self.proc))['pid'], 23)
        (self.proc / '23').rename(self.root / 'gone')
        self.assertEqual(watchdog.largest_tool(watchdog.processes(self.proc))['pid'], 31)

    def test_reclaimable_cache_and_low_usage_do_not_kill(self):
        self.fake(30, 'claude', 1, 'claude', 100)
        self.fake(31, 'claude', 30, 'rg', 100)
        for current, file in ((800 * MIB, 0), (990 * MIB, 600 * MIB)):
            self.usage(current, file=file)
            self.assertIsNone(watchdog.check(self.cgroup, self.proc))
        self.usage(990 * MIB, file=600 * MIB, shmem=500 * MIB)
        self.assertEqual(watchdog.memory(self.cgroup), (890 * MIB, 1000 * MIB))

    def test_container_without_limit_does_not_start(self):
        (self.cgroup / 'memory.max').write_text('max\n')
        result = subprocess.run([sys.executable, '-I', '-c',
                                 'import runpy, sys; from pathlib import Path; '
                                 'runpy.run_path(sys.argv[1])["main"](Path(sys.argv[2]))',
                                 ROOT / 'bin/wp-memory-watchdog.py', self.cgroup],
                                capture_output=True, text=True, timeout=5)
        self.assertEqual(result.returncode, 0)
        self.assertIn('没有内存上限', result.stderr)

    def test_tool_process_always_preferred_over_web_recycle(self):
        engine = self.hold(32, 'claude', 'tool', '32')
        tool = int(engine.stdout.readline())
        os.symlink(f'/proc/{tool}', self.proc / str(tool))
        web = self.hold(96, 'aioncore')
        state = watchdog.WatchdogState()
        state.web_pressure_streak = 2
        # Even at 95% with WP_SLEEP_ENABLED=1 and large aioncore, Tier 1 kills the tool first.
        self.usage(190 * MIB, limit=200 * MIB)
        with patch.dict(os.environ, {'WP_SLEEP_ENABLED': '1'}, clear=False):
            line = watchdog.check(self.cgroup, self.proc, state=state, now=100.0)
        self.assertEqual(engine.stdout.readline().split(), [str(tool), '-9'])
        self.assertIsNone(engine.poll())
        self.assertIsNone(web.poll())
        self.assertEqual(state.web_pressure_streak, 0)
        self.assertIn(f'pid {tool}', line)

    def test_oom_fallback_recycles_web_backend_after_three_samples_and_keeps_bridge(self):
        web = self.hold(64, 'aioncore')
        bridge = self.hold(16, 'cc-connect')
        engine = self.hold(16, 'claude')
        state = watchdog.WatchdogState()
        # 64 MiB >= 30% of 180 MiB (54 MiB), total usage 93%.
        self.usage(168 * MIB, limit=180 * MIB)
        with patch.dict(os.environ, {'WP_SLEEP_ENABLED': '1'}, clear=False):
            # Sample 1 & 2 do not kill yet.
            self.assertIsNone(watchdog.check(self.cgroup, self.proc, state=state, now=10.0))
            self.assertEqual(state.web_pressure_streak, 1)
            self.assertIsNone(watchdog.check(self.cgroup, self.proc, state=state, now=10.2))
            self.assertEqual(state.web_pressure_streak, 2)
            # A dip below 92% resets the streak.
            self.usage(160 * MIB, limit=180 * MIB)
            self.assertIsNone(watchdog.check(self.cgroup, self.proc, state=state, now=10.4))
            self.assertEqual(state.web_pressure_streak, 0)
            # Three consecutive >=92% samples trigger OOM fallback recycle.
            self.usage(168 * MIB, limit=180 * MIB)
            self.assertIsNone(watchdog.check(self.cgroup, self.proc, state=state, now=10.6))
            self.assertIsNone(watchdog.check(self.cgroup, self.proc, state=state, now=10.8))
            line = watchdog.check(self.cgroup, self.proc, state=state, now=11.0)
        self.assertEqual(web.wait(timeout=3), -signal.SIGTERM)
        self.assertIsNone(bridge.poll())
        self.assertIsNone(engine.poll())
        self.assertIsNotNone(line)
        self.assertIn('OOM兜底', line)
        self.assertIn('SIGTERM', line)
        self.assertIn('飞书桥保持运行', line)
        self.assertEqual(state.last_web_recycle_at, 11.0)

    def test_oom_fallback_escalates_to_sigkill_when_sigterm_ignored(self):
        ignore_script = self.root / 'ignore_term.py'
        ignore_script.write_text(
            'import os, signal, time\n'
            'signal.signal(signal.SIGTERM, signal.SIG_IGN)\n'
            'block = bytearray(64 * 2 ** 20)\n'
            'for i in range(0, len(block), 4096): block[i] = 1\n'
            'print(os.getpid(), flush=True)\n'
            'time.sleep(60)\n'
        )
        web = subprocess.Popen(['aioncore', str(ignore_script)], executable=sys.executable,
                               stdout=subprocess.PIPE, text=True)
        self.addCleanup(lambda: (web.kill(), web.wait(), web.stdout.close()))
        self.assertEqual(int(web.stdout.readline()), web.pid)
        os.symlink(f'/proc/{web.pid}', self.proc / str(web.pid))

        state = watchdog.WatchdogState()
        self.usage(170 * MIB, limit=180 * MIB)
        env = {'WP_SLEEP_ENABLED': '1', 'WP_WATCHDOG_WEB_TERM_WAIT_SECONDS': '0.2'}
        with patch.dict(os.environ, env, clear=False):
            self.assertIsNone(watchdog.check(self.cgroup, self.proc, state=state, now=1.0))
            self.assertIsNone(watchdog.check(self.cgroup, self.proc, state=state, now=1.2))
            line = watchdog.check(self.cgroup, self.proc, state=state, now=1.4)
        self.assertEqual(web.wait(timeout=3), -signal.SIGKILL)
        self.assertIsNotNone(line)
        self.assertIn('SIGTERM->SIGKILL', line)

    def test_oom_fallback_uses_killpg_for_web_session_leader(self):
        wrapper = self.root / 'web_group.py'
        wrapper.write_text(
            'import os, subprocess, sys, time\n'
            'py = os.environ["HOLD_PYTHON"]\n'
            'child = subprocess.Popen(["aioncore", sys.argv[1], "64"], executable=py,\n'
            '                         env=os.environ, stdout=subprocess.PIPE, text=True)\n'
            'child_pid = int(child.stdout.readline())\n'
            'print(os.getpid(), child_pid, flush=True)\n'
            'time.sleep(60)\n'
        )
        web_root = subprocess.Popen(['aionui-web', str(wrapper), str(self.script)], executable=sys.executable,
                                    env={**os.environ, 'HOLD_PYTHON': sys.executable},
                                    stdout=subprocess.PIPE, text=True, start_new_session=True)
        self.addCleanup(lambda: (os.killpg(web_root.pid, signal.SIGKILL) if web_root.poll() is None else None,
                                 web_root.wait(), web_root.stdout.close()))
        root_pid, child_pid = map(int, web_root.stdout.readline().split())
        os.symlink(f'/proc/{root_pid}', self.proc / str(root_pid))
        os.symlink(f'/proc/{child_pid}', self.proc / str(child_pid))
        bridge = self.hold(16, 'cc-connect')

        state = watchdog.WatchdogState()
        self.usage(170 * MIB, limit=180 * MIB)
        with patch.dict(os.environ, {'WP_SLEEP_ENABLED': '1'}, clear=False):
            self.assertIsNone(watchdog.check(self.cgroup, self.proc, state=state, now=1.0))
            self.assertIsNone(watchdog.check(self.cgroup, self.proc, state=state, now=1.2))
            line = watchdog.check(self.cgroup, self.proc, state=state, now=1.4)
        self.assertEqual(web_root.wait(timeout=3), -signal.SIGTERM)
        # Child aioncore in the same process group must also exit cleanly.
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline:
            try:
                os.kill(child_pid, 0)
            except ProcessLookupError:
                break
            time.sleep(0.05)
        with self.assertRaises(ProcessLookupError):
            os.kill(child_pid, 0)
        self.assertIsNone(bridge.poll())
        self.assertIsNotNone(line)
        self.assertIn('OOM兜底', line)

    def test_oom_fallback_kills_aioncore_in_separate_process_group(self):
        # Mirror production layout: aionui-web and its child aioncore each own a distinct pgrp,
        # and a stuck aioncore ignores SIGTERM so killpg(aionui-web) alone would leave an orphan.
        child_script = self.root / 'stuck_aioncore.py'
        child_script.write_text(
            'import os, signal, time\n'
            'signal.signal(signal.SIGTERM, signal.SIG_IGN)\n'
            'block = bytearray(64 * 2 ** 20)\n'
            'for i in range(0, len(block), 4096): block[i] = 1\n'
            'print(os.getpid(), flush=True)\n'
            'time.sleep(60)\n'
        )
        wrapper = self.root / 'web_split_pgrp.py'
        wrapper.write_text(
            'import os, subprocess, sys, time\n'
            'py = os.environ["HOLD_PYTHON"]\n'
            'child = subprocess.Popen(["aioncore", sys.argv[1]], executable=py,\n'
            '                         env=os.environ, stdout=subprocess.PIPE, text=True,\n'
            '                         start_new_session=True)\n'
            'child_pid = int(child.stdout.readline())\n'
            'print(os.getpid(), child_pid, flush=True)\n'
            'time.sleep(60)\n'
        )
        web_root = subprocess.Popen(['aionui-web', str(wrapper), str(child_script)], executable=sys.executable,
                                    env={**os.environ, 'HOLD_PYTHON': sys.executable},
                                    stdout=subprocess.PIPE, text=True, start_new_session=True)
        root_pid, child_pid = map(int, web_root.stdout.readline().split())

        def cleanup():
            for pid in (child_pid, root_pid):
                try:
                    os.kill(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            if web_root.poll() is None:
                web_root.wait(timeout=3)
            web_root.stdout.close()

        self.addCleanup(cleanup)
        self.assertEqual(os.getpgid(root_pid), root_pid)
        self.assertEqual(os.getpgid(child_pid), child_pid)
        self.assertNotEqual(os.getpgid(child_pid), root_pid)
        os.symlink(f'/proc/{root_pid}', self.proc / str(root_pid))
        os.symlink(f'/proc/{child_pid}', self.proc / str(child_pid))
        bridge = self.hold(16, 'cc-connect')

        state = watchdog.WatchdogState()
        self.usage(170 * MIB, limit=180 * MIB)
        env = {'WP_SLEEP_ENABLED': '1', 'WP_WATCHDOG_WEB_TERM_WAIT_SECONDS': '0.2'}
        with patch.dict(os.environ, env, clear=False):
            self.assertIsNone(watchdog.check(self.cgroup, self.proc, state=state, now=1.0))
            self.assertIsNone(watchdog.check(self.cgroup, self.proc, state=state, now=1.2))
            line = watchdog.check(self.cgroup, self.proc, state=state, now=1.4)
        self.assertEqual(web_root.wait(timeout=3), -signal.SIGTERM)
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline:
            try:
                os.kill(child_pid, 0)
            except ProcessLookupError:
                break
            time.sleep(0.05)
        with self.assertRaises(ProcessLookupError):
            os.kill(child_pid, 0)
        self.assertIsNone(bridge.poll())
        self.assertIsNotNone(line)
        self.assertIn('SIGTERM->SIGKILL', line)

    def test_oom_fallback_guardrails(self):
        # 1. Disabled when WP_SLEEP_ENABLED != '1'.
        self.fake(10, 'aionui-web', 1, 'aionui-web', 100)
        self.fake(11, 'aioncore', 10, 'aioncore', 1500)
        self.usage(3800 * MIB, limit=4000 * MIB)
        state = watchdog.WatchdogState()
        with patch.dict(os.environ, {'WP_SLEEP_ENABLED': '0'}, clear=False), \
                patch.object(watchdog, '_terminate_web_backend') as term:
            for t in (1.0, 1.2, 1.4, 1.6):
                self.assertIsNone(watchdog.check(self.cgroup, self.proc, state=state, now=t))
            term.assert_not_called()

        # 2. Skipped when web RSS < 30% of limit AND < 1 GiB.
        (self.proc / '11' / 'statm').write_text(f'1 {200 * MIB // watchdog.PAGE} 0\n')
        state = watchdog.WatchdogState()
        with patch.dict(os.environ, {'WP_SLEEP_ENABLED': '1'}, clear=False), \
                patch.object(watchdog, '_terminate_web_backend') as term:
            for t in (1.0, 1.2, 1.4, 1.6):
                self.assertIsNone(watchdog.check(self.cgroup, self.proc, state=state, now=t))
            term.assert_not_called()

        # 3. Qualifies when web RSS >= 1 GiB even if < 30% of a 6 GiB container.
        (self.proc / '11' / 'statm').write_text(f'1 {1100 * MIB // watchdog.PAGE} 0\n')
        self.usage(5700 * MIB, limit=6144 * MIB)
        state = watchdog.WatchdogState()
        with patch.dict(os.environ, {'WP_SLEEP_ENABLED': '1', 'WP_WATCHDOG_WEB_RECYCLE_COOLDOWN_SECONDS': '120'}, clear=False), \
                patch.object(watchdog, '_terminate_web_backend', return_value='SIGTERM') as term:
            self.assertIsNone(watchdog.check(self.cgroup, self.proc, state=state, now=100.0))
            self.assertIsNone(watchdog.check(self.cgroup, self.proc, state=state, now=100.2))
            line = watchdog.check(self.cgroup, self.proc, state=state, now=100.4)
            self.assertIsNotNone(line)
            self.assertEqual(term.call_count, 1)
            # 4. Cooldown blocks repeat kills within 120s.
            for t in (150.0, 150.2, 150.4, 220.0):
                self.assertIsNone(watchdog.check(self.cgroup, self.proc, state=state, now=t))
            self.assertEqual(term.call_count, 1)
            # After cooldown expires (t >= 220.4), triggers again.
            line2 = watchdog.check(self.cgroup, self.proc, state=state, now=221.0)
            self.assertIsNotNone(line2)
            self.assertEqual(term.call_count, 2)

        # 5. Threshold env override works (93% does not trigger when threshold=0.95).
        self.usage(5714 * MIB, limit=6144 * MIB)  # ~93.0%
        state = watchdog.WatchdogState()
        with patch.dict(os.environ, {'WP_SLEEP_ENABLED': '1', 'WP_WATCHDOG_WEB_RECYCLE_THRESHOLD': '0.95'}, clear=False), \
                patch.object(watchdog, '_terminate_web_backend', return_value='SIGTERM') as term:
            for t in (1.0, 1.2, 1.4):
                self.assertIsNone(watchdog.check(self.cgroup, self.proc, state=state, now=t))
            term.assert_not_called()
            self.usage(5860 * MIB, limit=6144 * MIB)  # ~95.4%
            self.assertIsNone(watchdog.check(self.cgroup, self.proc, state=state, now=2.0))
            self.assertIsNone(watchdog.check(self.cgroup, self.proc, state=state, now=2.2))
            self.assertIsNotNone(watchdog.check(self.cgroup, self.proc, state=state, now=2.4))
            self.assertEqual(term.call_count, 1)


if __name__ == '__main__':
    unittest.main()
