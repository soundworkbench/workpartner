"""Tests for the container feedback helper using a local HTTP gateway."""
import http.server
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import unittest


ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "bin/wp-feedback"
TOKEN = "fixture-token-that-must-never-appear"
PNG = b"\x89PNG\r\n\x1a\nfixture"
JPEG = b"\xff\xd8\xfffixture"


class Gateway(http.server.ThreadingHTTPServer):
    def __init__(self):
        super().__init__(("127.0.0.1", 0), Handler)
        self.requests = []
        self.create_status = 201
        self.upload_statuses = []
        self.item_number = 17
        self.create_url = "https://public.example.test/?wp-feedback=feedback-id"
        self.redirect_create = False


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        size = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(size)
        self.server.requests.append((self.path, dict(self.headers), body))
        if self.path == "/_wp/api/feedback":
            if self.server.redirect_create:
                self.send_response(302)
                self.send_header("Location", "https://redirect.example.test/feedback")
                self.end_headers()
                return
            status = self.server.create_status
            payload = {"error": TOKEN} if status != 201 else {"item": {"id": "feedback-id", "no": self.server.item_number}}
            if status == 201 and self.server.create_url is not None:
                payload["item"]["url"] = self.server.create_url
        elif self.path.startswith("/_wp/api/feedback/items/"):
            index = sum(path.startswith("/_wp/api/feedback/items/") for path, _, _ in self.server.requests) - 1
            status = self.server.upload_statuses[index] if index < len(self.server.upload_statuses) else 201
            payload = {"item": {"files": [{"id": "file-id"}]}}
        else:
            status, payload = 404, {"error": "missing"}
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(payload).encode())


class FeedbackCliTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="wp-feedback-test-")
        self.root = Path(self.temp.name)
        self.token_file = self.root / "token"
        self.token_file.write_text(TOKEN + "\n")
        self.server = Gateway()
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.server.shutdown)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.temp.cleanup)

    def run_cli(self, *args, input_data=None, token=True, origin=None):
        env = {"PARTNER_GATEWAY_ORIGIN": origin or f"http://127.0.0.1:{self.server.server_port}"}
        env["WP_MARKET_TOKEN_FILE"] = str(self.token_file if token else self.root / "missing-token")
        result = subprocess.run(["python3", str(SCRIPT), *args], input=input_data, text=True,
                                capture_output=True, env={**os.environ, **env}, timeout=10)
        self.assertNotIn(TOKEN, result.stdout + result.stderr)
        return result, json.loads(result.stdout)

    def test_bug_and_feature_with_png_and_jpeg_uploads(self):
        png, jpeg = self.root / "screen.png", self.root / "screen.jpeg"
        png.write_bytes(PNG); jpeg.write_bytes(JPEG)
        result, data = self.run_cli("--type", "bug", "--title", "  页面报错  ", "--body", "  重现步骤  ",
                                    "--file", str(png), "--file", str(jpeg))
        self.assertEqual(result.returncode, 0)
        self.assertEqual((data["ok"], data["no"], data["title"]), (True, 17, "页面报错"))
        self.assertEqual(data["url"], self.server.create_url)
        self.assertEqual(data["path"], "/?wp-feedback=feedback-id")
        self.assertEqual([row["ok"] for row in data["files"]], [True, True])
        self.assertEqual(json.loads(self.server.requests[0][2])["type"], "bug")
        self.assertEqual(self.server.requests[0][1]["Authorization"], "Bearer " + TOKEN)
        self.assertEqual(self.server.requests[1][1]["Content-Type"], "application/octet-stream")
        self.assertEqual(self.server.requests[1][0], "/_wp/api/feedback/items/feedback-id/files?filename=screen.png")

        body_file = self.root / "body.txt"; body_file.write_text("建议内容")
        result, data = self.run_cli("submit", "--type", "feature", "--title", "新建议", "--body-file", str(body_file))
        self.assertEqual(result.returncode, 0)
        self.assertEqual((data["type"], data["files"]), ("feature", []))

    def test_create_error_statuses_and_missing_token(self):
        for status in (401, 404, 429, 500):
            with self.subTest(status=status):
                self.server.create_status = status
                result, data = self.run_cli("--type", "bug", "--title", "标题", "--body", "正文")
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual((data["ok"], data["status"]), (False, status))
                if status == 401:
                    self.assertIn("令牌", data["error"])
                if status == 404:
                    self.assertIn("反馈功能", data["error"])
        self.server.requests.clear()
        result, data = self.run_cli("--type", "bug", "--title", "标题", "--body", "正文", token=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(data["ok"])
        self.assertNotIn("status", data)
        self.assertEqual(len(self.server.requests), 0)

    def test_limits_formats_and_partial_upload_failure(self):
        result, data = self.run_cli("--type", "bug", "--title", "x" * 121, "--body", "正文")
        self.assertNotEqual(result.returncode, 0); self.assertFalse(data["ok"])
        result, data = self.run_cli("--type", "bug", "--title", "标题", "--body", "x" * 8001)
        self.assertNotEqual(result.returncode, 0); self.assertFalse(data["ok"])
        bad = self.root / "bad.txt"; bad.write_bytes(b"plain text")
        result, data = self.run_cli("--type", "bug", "--title", "标题", "--body", "正文", "--file", str(bad))
        self.assertNotEqual(result.returncode, 0); self.assertFalse(data["ok"])
        renamed = self.root / "renamed.png"; renamed.write_bytes(b"plain text")
        result, data = self.run_cli("--type", "bug", "--title", "标题", "--body", "正文", "--file", str(renamed))
        self.assertNotEqual(result.returncode, 0); self.assertFalse(data["ok"])
        first, second = self.root / "one.png", self.root / "two.png"
        first.write_bytes(PNG); second.write_bytes(PNG)
        self.server.upload_statuses = [201, 500]
        result, data = self.run_cli("--type", "bug", "--title", "标题", "--body", "正文", "--file", str(first), "--file", str(second))
        self.assertEqual(result.returncode, 0)
        self.assertEqual([row["ok"] for row in data["files"]], [True, False])
        self.assertEqual(data["files"][1]["status"], 500)

    def test_body_file_boundaries_stdin_and_legacy_url(self):
        body_file = self.root / "leading-newline.txt"
        body_file.write_bytes(("\n" + "字" * 8000).encode())
        result, data = self.run_cli("--type", "bug", "--title", "标题", "--body-file", str(body_file))
        self.assertEqual(result.returncode, 0)
        self.assertEqual(json.loads(self.server.requests[0][2])["body"], "字" * 8000)

        self.server.requests.clear()
        too_long = self.root / "too-long.txt"
        too_long.write_bytes(("字" * 8000 + "\n" + "字" * 100).encode())
        result, data = self.run_cli("--type", "bug", "--title", "标题", "--body-file", str(too_long))
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(data["ok"])
        self.assertEqual(self.server.requests, [])

        self.server.requests.clear()
        result, data = self.run_cli("--type", "feature", "--title", "标题", input_data="来自 stdin")
        self.assertEqual(result.returncode, 0)
        self.assertEqual(json.loads(self.server.requests[0][2])["body"], "来自 stdin")

        self.server.requests.clear()
        self.server.create_url = None
        result, data = self.run_cli("--type", "bug", "--title", "标题", "--body", "正文")
        self.assertEqual(result.returncode, 0)
        self.assertNotIn("url", data)
        self.assertEqual(data["path"], "/?wp-feedback=feedback-id")

    def test_strict_limits_magic_webp_and_preflight(self):
        webp = self.root / "renamed.jpg"
        webp.write_bytes(b"RIFF" + b"\x00" * 4 + b"WEBPVP8 " + b"fixture")
        result, data = self.run_cli("--type", "bug", "--title", "标题", "--body", "正文", "--file", str(webp))
        self.assertEqual(result.returncode, 0)
        self.assertTrue(data["files"][0]["ok"])

        self.server.requests.clear()
        files = []
        for index in range(7):
            item = self.root / f"{index}.png"
            item.write_bytes(PNG)
            files.append(str(item))
        result, data = self.run_cli("--type", "bug", "--title", "标题", "--body", "正文", *sum((["--file", f] for f in files), []))
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.server.requests, [])

        huge = self.root / "huge.png"
        huge.write_bytes(PNG + b"x" * (5 * 1024 * 1024))
        result, data = self.run_cli("--type", "bug", "--title", "标题", "--body", "正文", "--file", str(huge))
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(len(self.server.requests), 0)

    def test_origin_validation_and_redirects(self):
        for value in ("http://example.test/path", "http://user:pass@example.test", "http://[bad"):
            with self.subTest(value=value):
                result, data = self.run_cli("--type", "bug", "--title", "标题", "--body", "正文", origin=value)
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse(data["ok"])
                self.assertEqual(self.server.requests, [])
        self.server.redirect_create = True
        result, data = self.run_cli("--type", "bug", "--title", "标题", "--body", "正文")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(data["status"], 302)


if __name__ == "__main__":
    unittest.main()
