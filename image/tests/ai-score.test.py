"""Contract tests for the metadata-only daily AI score collector."""

import datetime as dt
import http.server
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.error import URLError


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("wp_ai_score_test_module", ROOT / "bin" / "wp-ai-score.py")
score = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(score)


DAY = dt.date(2026, 12, 2)


def stamp(day, hour=12, minute=0, second=0):
    return f"{day.isoformat()}T{hour:02d}:{minute:02d}:{second:02d}+08:00"


def user_record(timestamp, text="prompt", sidechain=False, content=None):
    return {
        "type": "user",
        "timestamp": timestamp,
        "isSidechain": sidechain,
        "message": {"role": "user", "content": content if content is not None else [{"type": "text", "text": text}]},
    }


def assistant_record(timestamp, blocks, usage=None):
    message = {"role": "assistant", "content": blocks}
    if usage is not None:
        message["usage"] = usage
    return {"type": "assistant", "timestamp": timestamp, "message": message}


class _Response:
    status = 200

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False


class AIScoreTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="wp-ai-score-test-")
        self.root = Path(self.temp.name)
        self.sessions = self.root / "sessions"
        self.sessions.mkdir()
        self.data = self.root / "data"
        self.data.mkdir()
        self.state = self.data / ".wp-ai-score"
        self.db = self.root / "cron.db"

        score.DATA_ROOT = self.data
        score.STATE_DIR = self.state
        score.HISTORY = self.state / "history.json"
        score.PENDING = self.state / "pending.json"
        score.SNAPSHOTS = self.state / "env-snapshots.json"
        score.SESSION_GLOB = str(self.sessions / "*.jsonl")
        score.CRON_DB = self.db
        score.TZ_NAME = "Asia/Shanghai"

        self.env = patch.dict(os.environ, {
            "WP_AI_SCORE_DATA": str(self.data),
            "WP_AI_SCORE_SESSION_GLOB": score.SESSION_GLOB,
            "WP_AI_SCORE_CRON_DB": str(self.db),
            "WP_AI_SCORE_TZ": "Asia/Shanghai",
        }, clear=False)
        self.env.start()

    def tearDown(self):
        self.env.stop()
        self.temp.cleanup()

    def write_session(self, records, name="session.jsonl"):
        path = self.sessions / name
        path.write_text("\n".join(json.dumps(record, ensure_ascii=False) for record in records) + "\n", encoding="utf-8")
        return path

    def write_cron(self, rows):
        connection = sqlite3.connect(self.db)
        try:
            connection.execute("create table cron_job_runs (started_at text, status text)")
            connection.executemany("insert into cron_job_runs values (?, ?)", rows)
            connection.commit()
        finally:
            connection.close()

    def write_snapshot(self, day, **values):
        snapshot = {
            "date": day.isoformat(),
            "memoryBelow70": True,
            "noOom": True,
            "feishuCliOk": True,
            **values,
        }
        score.save_json(score.SNAPSHOTS, {day.isoformat(): snapshot})
        return snapshot

    def args(self, day, **overrides):
        values = {
            "date": day.isoformat() if day is not None else None,
            "backfill_days": 1,
            "no_upload": True,
            "dry_run": False,
            "strict": False,
        }
        values.update(overrides)
        return type("Args", (), values)()

    def test_perfect_jsonl_and_cron_scores_50_30_20_and_excellent_level(self):
        records = [user_record(stamp(DAY, 1, i), f"prompt-{i}") for i in range(15)]
        records.append(assistant_record(
            stamp(DAY, 20),
            [{"type": "tool_use", "name": "Skill", "input": {"skill": f"skill-{i}"}} for i in range(6)]
            + [{"type": "tool_result", "tool_use_id": "ok", "content": "done"}],
            usage={"input_tokens": 1000},
        ))
        self.write_session(records)
        self.write_cron([
            (stamp(DAY, 9), "success"),
            (stamp(DAY, 14), "completed"),
        ])
        self.write_snapshot(DAY)

        report = score.compute(DAY)

        self.assertEqual(report["usage"]["score"], 50.0)
        self.assertEqual(report["smoothness"]["score"], 30.0)
        self.assertEqual(report["history"]["score"], 20.0)
        self.assertEqual(report["total"], 100)
        self.assertEqual((report["level"], report["levelLabel"]), ("excellent", "极佳"))

    def test_zero_active_prompts_forces_unused_even_when_cron_runs(self):
        self.write_session([assistant_record(
            stamp(DAY, 20),
            [{"type": "tool_use", "name": "Skill", "input": {"skill": "scheduled-skill"}}],
        )])
        self.write_cron([(stamp(DAY, 9), "success")])
        self.write_snapshot(DAY)

        report = score.compute(DAY)

        self.assertEqual(report["usage"]["activePrompts"], 0)
        self.assertEqual(report["total"], 0)
        self.assertEqual(report["usage"]["score"], 0.0)
        self.assertEqual(report["smoothness"]["score"], 0.0)
        self.assertEqual(report["history"]["score"], 0.0)
        self.assertEqual(report["level"], "unused")
        self.assertEqual(report["levelLabel"], "未使用")

    def test_cron_window_covers_both_sides_and_excludes_boundaries(self):
        self.write_session([
            user_record(stamp(DAY, 8, 58, 59), "outside-before"),
            user_record(stamp(DAY, 8, 59, 30), "inside-before"),
            user_record(stamp(DAY, 9, 0, 30), "inside-after"),
            user_record(stamp(DAY, 9, 1, 1), "outside-after"),
        ])
        self.write_cron([(stamp(DAY, 9), "success")])
        metrics = score.parse_sessions(DAY, score.cron_info(DAY)["cronTimes"])
        self.assertEqual(metrics["activePrompts"], 2)

    def test_cron_info_uses_coalesce_date_and_both_times_for_scheduled_detection(self):
        connection = sqlite3.connect(self.db)
        try:
            connection.execute("create table cron_job_runs (started_at text, scheduled_at text, status text)")
            connection.execute("insert into cron_job_runs values (?, ?, ?)", (stamp(DAY, 9, 0, 30), stamp(DAY, 9), "success"))
            connection.commit()
        finally:
            connection.close()
        info = score.cron_info(DAY)
        self.assertEqual(info["cronSuccesses"], 1)
        self.assertCountEqual(info["cronTimes"], [stamp(DAY, 9, 0, 30), stamp(DAY, 9)])

    def test_total_rounds_half_up_at_point_five(self):
        records = [user_record(stamp(DAY, 1, i), f"prompt-{i}") for i in range(4)]
        records.append(assistant_record(stamp(DAY, 20), [
            {"type": "tool_use", "name": "Skill", "input": {"skill": f"skill-{i}"}}
            for i in range(5)
        ]))
        self.write_session(records)
        self.write_cron([(stamp(DAY, 9), "success"), (stamp(DAY, 14), "success")])
        self.write_snapshot(DAY)

        report = score.compute(DAY)

        self.assertEqual(report["usage"]["score"], 28.5)
        self.assertEqual(report["smoothness"]["score"], 30.0)
        self.assertEqual(report["history"]["score"], 20.0)
        self.assertEqual(report["total"], 79)

    def test_cron_window_sidechain_tool_result_and_skill_deduplication(self):
        tool_result = [{"type": "tool_result", "tool_use_id": "scheduled", "content": "result"}]
        records = [
            user_record(stamp(DAY, 9, 0, 30), "inside-before"),
            user_record(stamp(DAY, 9, 1, 0), "inside-after"),
            user_record(stamp(DAY, 11), "sidechain", sidechain=True),
            user_record(stamp(DAY, 12), content=tool_result),
            user_record(stamp(DAY, 13), "counts"),
            assistant_record(stamp(DAY, 13, 1), [
                {"type": "tool_use", "name": "Read", "input": {"file_path": "/skills/foo/SKILL.md"}},
                {"type": "tool_use", "name": "Read", "input": {"file_path": "/skills/foo/SKILL.md"}},
            ]),
        ]
        self.write_session(records)
        self.write_cron([(stamp(DAY, 9), "success")])

        metrics = score.parse_sessions(DAY, [stamp(DAY, 9)])

        self.assertEqual(metrics["activePrompts"], 1)
        self.assertEqual(metrics["skillCalls"], 1)
        self.assertEqual(metrics["toolTotal"], 1)

    def test_broken_lark_symlink_deducts_three_and_stored_snapshot_wins(self):
        broken = self.root / "lark-cli"
        broken.symlink_to(self.root / "missing-lark-cli")
        real_isfile = score.os.path.isfile
        def isolated_isfile(path):
            if path == "/usr/local/bin/lark-cli":
                return False
            return real_isfile(path)
        with patch.object(score.shutil, "which", return_value=str(broken)), \
             patch.object(score.os.path, "isfile", side_effect=isolated_isfile):
            self.assertFalse(score.env_snapshot(DAY)["feishuCliOk"])

        self.write_session([user_record(stamp(DAY, 1), "prompt")])
        self.write_snapshot(DAY, feishuCliOk=False)
        without_cli = score.compute(DAY)

        self.write_snapshot(DAY, feishuCliOk=True)
        with patch.object(score, "env_snapshot", side_effect=AssertionError("live sampling must not replace snapshot")):
            with_snapshot = score.compute(DAY, backfilled=True)

        self.assertEqual(with_snapshot["smoothness"]["envScore"] - without_cli["smoothness"]["envScore"], 3)
        self.assertTrue(with_snapshot["smoothness"]["feishuCliOk"])
        self.assertTrue(with_snapshot["backfilled"])

    def test_snapshot_merges_same_day_and_historical_sampling_date_is_real(self):
        samples = [
            {"memoryBelow70": True, "noOom": True, "feishuCliOk": True, "date": "2026-12-04"},
            {"memoryBelow70": False, "noOom": True, "feishuCliOk": False, "date": "2026-12-04"},
        ]
        with patch.object(score, "env_snapshot", side_effect=samples):
            score.snapshot(DAY)
            merged = score.snapshot(DAY)
        self.assertFalse(merged["memoryBelow70"])
        self.assertTrue(merged["noOom"])
        self.assertFalse(merged["feishuCliOk"])

        historical = DAY - dt.timedelta(days=3)
        score.SNAPSHOTS.unlink(missing_ok=True)
        with patch.object(score, "env_snapshot", return_value={
            "memoryBelow70": True, "noOom": True, "feishuCliOk": True, "date": DAY.isoformat(),
        }):
            report = score.compute(historical)
        self.assertEqual(report["smoothness"]["envSnapshotDate"], DAY.isoformat())

    def test_run_marks_only_older_reports_backfilled(self):
        fake_now = dt.datetime(2026, 12, 3, 12, tzinfo=dt.timezone(dt.timedelta(hours=8)))
        with patch.object(score, "now", return_value=fake_now):
            score.run(self.args(None, backfill_days=2))
        history = json.loads(score.HISTORY.read_text(encoding="utf-8"))
        self.assertFalse(history["2026-12-02"]["backfilled"])
        self.assertTrue(history["2026-12-01"]["backfilled"])

    def test_run_backfill_is_incremental_and_explicit_date_replaces_old_record(self):
        fake_now = dt.datetime(2026, 12, 4, 12, tzinfo=dt.timezone(dt.timedelta(hours=8)))
        days = [dt.date(2026, 12, 1), dt.date(2026, 12, 2), dt.date(2026, 12, 3)]
        snapshots = {}
        for index, day in enumerate(days, 1):
            self.write_session(
                [user_record(stamp(day, 1, minute)) for minute in range(3)]
                + [assistant_record(stamp(day, 2), [
                    {"type": "tool_use", "name": "Skill", "input": {}}
                    for _ in range(index)
                ])],
                name=f"{day}.jsonl",
            )
            snapshots[day.isoformat()] = {
                "date": day.isoformat(),
                "memoryBelow70": True,
                "noOom": True,
                "feishuCliOk": True,
            }
        score.save_json(score.SNAPSHOTS, snapshots)

        with patch.object(score, "now", return_value=fake_now):
            score.run(self.args(None, backfill_days=3))
        history = json.loads(score.HISTORY.read_text(encoding="utf-8"))
        self.assertEqual(history["2026-12-02"]["history"]["usageMedian10d"], 8.1)
        self.assertEqual(history["2026-12-02"]["history"]["activeDays10d"], 2)
        self.assertEqual(history["2026-12-02"]["history"]["workdaysCounted"], 2)
        self.assertEqual(history["2026-12-02"]["history"]["prev7Avg"], 58.0)
        self.assertAlmostEqual(history["2026-12-03"]["history"]["usageMedian10d"], 9.65)
        self.assertEqual(history["2026-12-03"]["history"]["activeDays10d"], 3)
        self.assertEqual(history["2026-12-03"]["history"]["workdaysCounted"], 3)
        self.assertEqual(history["2026-12-03"]["history"]["prev7Avg"], 59.5)
        self.assertFalse(history["2026-12-03"]["backfilled"])

        with patch.object(score, "now", return_value=fake_now), \
             patch.object(score, "compute", side_effect=AssertionError("existing dates must be skipped")):
            score.run(self.args(None, backfill_days=3))
        unchanged = json.loads(score.HISTORY.read_text(encoding="utf-8"))
        self.assertEqual(unchanged, history)
        self.assertFalse(unchanged["2026-12-03"]["backfilled"])

        unchanged["2026-12-02"]["total"] = 999
        score.save_json(score.HISTORY, unchanged)
        with patch.object(score, "now", return_value=fake_now):
            score.run(self.args(dt.date(2026, 12, 2)))
        replaced = json.loads(score.HISTORY.read_text(encoding="utf-8"))
        self.assertEqual(replaced["2026-12-02"]["total"], 61)
        self.assertNotEqual(replaced["2026-12-02"]["total"], 999)

    def test_recompute_excludes_old_same_day_record_and_passes_history_forward(self):
        first = DAY - dt.timedelta(days=2)
        second = DAY - dt.timedelta(days=1)
        for day in (first, second, DAY):
            self.write_session([user_record(stamp(day, 1), "prompt")], name=f"{day}.jsonl")
            self.write_snapshot(day)
        history = {}
        for day in (first, second):
            history[day.isoformat()] = score.compute(day, history=history)
        history[second.isoformat()]["usage"]["activePrompts"] = 0
        current = score.compute(DAY, history=history)
        self.assertEqual(current["history"]["workdaysCounted"], 3)
        self.assertGreaterEqual(current["history"]["usageMedian10d"], 0)

    def test_parse_counts_every_skill_and_subagents_and_long_context(self):
        self.write_session([user_record(stamp(DAY, 1)), assistant_record(
            stamp(DAY, 2), [
                {"type": "tool_use", "name": "Skill", "input": {}},
                {"type": "tool_use", "name": "Skill", "input": {}},
                {"type": "tool_use", "name": "Agent", "input": {}},
                {"type": "tool_use", "name": "Task", "input": {}},
            ], usage={"input_tokens": 150001}),
        ])
        metrics = score.parse_sessions(DAY, [])
        self.assertEqual(metrics["skillCalls"], 2)
        self.assertEqual(metrics["subagentCalls"], 2)
        self.assertEqual(metrics["longContextTurns"], 1)

    def test_tool_and_cron_failure_rates_use_linear_score_ranges(self):
        records = [user_record(stamp(DAY, 1), "prompt")]
        records.append(assistant_record(stamp(DAY, 2), [
            {"type": "tool_result", "is_error": index == 0}
            for index in range(10)
        ]))
        self.write_session(records)
        self.write_cron([
            (stamp(DAY, 9, index), "failed" if index == 0 else "success")
            for index in range(10)
        ])
        self.write_snapshot(DAY)

        report = score.compute(DAY)

        self.assertEqual(report["smoothness"]["toolSuccessRate"], 0.9)
        self.assertEqual(report["smoothness"]["cron7dRate"], 0.9)
        self.assertEqual(6 * score.linear(0.9, 0.8, 1), 3.0)
        expected = round(
            10 * score.linear(0.9, 0.85, 0.98)
            + 6 * score.linear(0.9, 0.8, 1)
            + 6 * (1 - score.linear(0, 0.1, 0.5))
            + 8,
            1,
        )
        self.assertEqual(report["smoothness"]["score"], expected)

    def test_all_tip_categories_are_nonempty_and_do_not_mention_containers(self):
        cases = [
            ("zero prompts", {}, "昨日未发起主动提问"),
            ("feishu failure", {"feishuCliOk": False}, "飞书工具连接异常"),
            ("memory pressure", {"memoryBelow70": False, "noOom": False}, "助手内存负载偏高"),
            ("long context", {}, "过长对话占比"),
            ("few assets", {}, "AI 资产调用"),
            ("tool failures", {}, "工具运行成功率"),
        ]
        for index, (label, snapshot_values, expected_tip) in enumerate(cases):
            for path in self.sessions.glob("*.jsonl"):
                path.unlink()
            score.SNAPSHOTS.unlink(missing_ok=True)
            records = [] if label == "zero prompts" else [user_record(stamp(DAY, 1), label)]
            if label == "long context":
                records.append(assistant_record(stamp(DAY, 2), [], usage={"input_tokens": 150001}))
            elif label == "tool failures":
                records.append(assistant_record(stamp(DAY, 2), [{"type": "tool_result", "is_error": True}]))
            self.write_session(records, name=f"tips-{index}.jsonl")
            self.write_snapshot(DAY, **snapshot_values)
            report = score.compute(DAY)
            self.assertTrue(any(expected_tip in tip for tip in report["tips"]), label)
            self.assertTrue(all(tip.strip() and "容器" not in tip for tip in report["tips"]), label)

    def test_numeric_millisecond_timestamp_and_gateway_origin_policy(self):
        parsed = score.parse_ts("1796169600000")
        self.assertEqual(parsed, dt.datetime.fromtimestamp(1796169600, dt.timezone.utc))
        token = self.root / "token"
        token.write_text("token")
        os.environ["WP_AI_SCORE_TOKEN"] = str(token)
        for origin in (
            "http://partner-gateway:3090",
            "http://partner-gateway.workpartner.svc.cluster.local:3090",
        ):
            with self.subTest(origin=origin), patch.dict(os.environ, {"PARTNER_GATEWAY_ORIGIN": origin}), \
                    patch.object(score, "urlopen", return_value=_Response()):
                self.assertTrue(score.upload([{"date": DAY.isoformat()}]))

        for origin in ("", "http://example.com"):
            with self.subTest(rejected_origin=origin), patch.dict(os.environ, {"PARTNER_GATEWAY_ORIGIN": origin}), \
                    patch.object(score, "urlopen", side_effect=AssertionError("untrusted origin")):
                self.assertFalse(score.upload([{"date": DAY.isoformat()}]))

    def test_holiday_and_makeup_workday_overrides(self):
        with patch.dict(os.environ, {
            "WP_AI_SCORE_HOLIDAYS": "2026-12-02",
            "WP_AI_SCORE_WORKDAYS": "2026-12-06",
        }, clear=False):
            self.assertFalse(score.is_workday(dt.date(2026, 12, 2)))
            self.assertTrue(score.is_workday(dt.date(2026, 12, 6)))

    def test_daemon_windows_stagger_early_and_morning_and_skip_weekends(self):
        host = "fixture-host"
        early_offset = score.hostname_offset(host, 10)
        morning_offset = score.hostname_offset(host, 5)
        day = dt.date(2026, 12, 9)
        early = dt.datetime.combine(day, dt.time(1, early_offset), tzinfo=dt.timezone(dt.timedelta(hours=8)))
        self.assertIn("early", score.daemon_windows(early, host))
        before_early = early - dt.timedelta(minutes=1)
        self.assertNotIn("early", score.daemon_windows(before_early, host))
        morning = dt.datetime.combine(day, dt.time(8, 30 + morning_offset), tzinfo=dt.timezone(dt.timedelta(hours=8)))
        self.assertIn("morning", score.daemon_windows(morning, host))
        weekend = dt.datetime(2026, 12, 12, 1, 5, tzinfo=dt.timezone(dt.timedelta(hours=8)))
        self.assertEqual(score.daemon_windows(weekend, host), ())

    def test_dry_run_and_disabled_mode_do_not_write_state(self):
        score.save_json(score.HISTORY, {"old": {"value": 1}})
        score.save_json(score.PENDING, [{"date": "old"}])
        score.save_json(score.SNAPSHOTS, {"old": {"date": "old"}})
        before = {path: path.read_bytes() for path in (score.HISTORY, score.PENDING, score.SNAPSHOTS)}
        score.run(self.args(DAY, dry_run=True))
        self.assertEqual(before, {path: path.read_bytes() for path in before})
        with patch.dict(os.environ, {"WP_AI_SCORE_ENABLED": "0"}, clear=False), \
             patch.object(score, "env_snapshot", side_effect=AssertionError("disabled")):
            self.assertEqual(score.run(self.args(DAY)), 0)
            self.assertIsNone(score.snapshot(DAY))

    def test_sensitive_prompt_never_reaches_state_or_upload_and_tips_avoid_container(self):
        secret = "SECRET_PROMPT_BODY"
        self.write_session([user_record(stamp(DAY, 1), secret)])
        self.write_snapshot(DAY)
        token = self.root / "token"
        token.write_text("fixture-token\n")
        os.environ.update({"PARTNER_GATEWAY_ORIGIN": "http://127.0.0.1", "WP_AI_SCORE_TOKEN": str(token)})

        with patch.object(score, "urlopen", side_effect=URLError("offline")):
            score.run(self.args(DAY, no_upload=False))

        history_text = score.HISTORY.read_text(encoding="utf-8")
        pending_text = score.PENDING.read_text(encoding="utf-8")
        self.assertNotIn(secret, history_text)
        self.assertNotIn(secret, pending_text)
        report = json.loads(history_text)[DAY.isoformat()]
        self.assertTrue(all("容器" not in tip for tip in report["tips"]))

        captured = {}

        def fake_upload(request, timeout=0):
            captured["body"] = request.data.decode("utf-8")
            return _Response()

        with patch.object(score, "urlopen", fake_upload):
            self.assertTrue(score.upload([report]))
        self.assertNotIn(secret, captured["body"])

    def test_local_http_upload_auth_hash_and_pending_retry(self):
        class Handler(http.server.BaseHTTPRequestHandler):
            requests = []
            fail = True

            def do_POST(self):  # noqa: N802 - BaseHTTPRequestHandler API
                length = int(self.headers.get("Content-Length", "0"))
                body = self.rfile.read(length)
                type(self).requests.append((dict(self.headers), json.loads(body)))
                self.send_response(503 if type(self).fail else 200)
                self.end_headers()

            def log_message(self, *_):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            self.write_session([user_record(stamp(DAY, 1), "one prompt")])
            self.write_snapshot(DAY)
            token = self.root / "token"
            token.write_text("local-token\n")
            os.environ.update({
                "PARTNER_GATEWAY_ORIGIN": f"http://127.0.0.1:{server.server_port}",
                "WP_AI_SCORE_TOKEN": str(token),
            })

            score.run(self.args(DAY, no_upload=False))
            self.assertTrue(json.loads(score.PENDING.read_text(encoding="utf-8")))

            Handler.fail = False
            score.run(self.args(DAY, no_upload=False))

            self.assertEqual(json.loads(score.PENDING.read_text(encoding="utf-8")), [])
            headers, body = Handler.requests[-1]
            self.assertEqual(headers["Authorization"], "Bearer local-token")
            self.assertEqual(body["scriptSha256"], score.script_hash())
            self.assertEqual(len(body["reports"]), 1)
            self.assertEqual(body["reports"][0]["date"], DAY.isoformat())
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)

    def test_local_http_upload_does_not_follow_redirect_with_auth(self):
        class Handler(http.server.BaseHTTPRequestHandler):
            redirected_requests = []

            def do_POST(self):  # noqa: N802 - BaseHTTPRequestHandler API
                if self.path == "/redirected":
                    type(self).redirected_requests.append(dict(self.headers))
                self.send_response(307)
                self.send_header("Location", f"http://127.0.0.1:{self.server.server_port}/redirected")
                self.end_headers()

            def do_GET(self):  # noqa: N802 - BaseHTTPRequestHandler API
                if self.path == "/redirected":
                    type(self).redirected_requests.append(dict(self.headers))
                self.send_response(200)
                self.end_headers()

            def log_message(self, *_):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            token = self.root / "token"
            token.write_text("redirect-token\n")
            os.environ.update({
                "PARTNER_GATEWAY_ORIGIN": f"http://127.0.0.1:{server.server_port}",
                "WP_AI_SCORE_TOKEN": str(token),
            })

            self.assertFalse(score.upload([{"date": DAY.isoformat()}]))
            self.assertEqual(Handler.redirected_requests, [])
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)


if __name__ == "__main__":
    unittest.main()
