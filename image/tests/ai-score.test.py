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
        with sqlite3.connect(self.db) as connection:
            connection.execute("create table cron_job_runs (started_at text, status text)")
            connection.executemany("insert into cron_job_runs values (?, ?)", rows)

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
            "date": day.isoformat(),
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
        self.assertEqual(report["level"], "unused")
        self.assertEqual(report["levelLabel"], "未使用")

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
        with patch.object(score.shutil, "which", return_value=str(broken)), \
             patch.object(score.os.path, "isfile", return_value=False):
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

    def test_sensitive_prompt_never_reaches_state_or_upload_and_tips_avoid_container(self):
        secret = "SECRET_PROMPT_BODY"
        self.write_session([user_record(stamp(DAY, 1), secret)])
        self.write_snapshot(DAY)
        token = self.root / "token"
        token.write_text("fixture-token\n")
        os.environ.update({"PARTNER_GATEWAY_ORIGIN": "http://gateway.invalid", "WP_AI_SCORE_TOKEN": str(token)})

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
            self.assertTrue(any(item["date"] == DAY.isoformat() for item in body["reports"]))
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)


if __name__ == "__main__":
    unittest.main()
