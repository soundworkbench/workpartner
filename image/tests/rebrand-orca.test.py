#!/usr/bin/env python3
"""Package/manifest and pre-start language regression tests (no dependencies)."""
import base64
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "image/rebrand/rebrand-orca.py"
OVERLAY = SCRIPT.parent / "orca-overlay"
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1qkAAAAASUVORK5CYII=")


class RebrandTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.web = Path(self.temporary.name) / "web"
        self.brand = Path(self.temporary.name) / "brand"
        self.web.mkdir()
        self.brand.mkdir()
        (self.web / "assets").mkdir()
        (self.web / "assets/original.js").write_text("window.original = true;")
        (self.web / "web-index.html").write_text('<html><head><title>Orca Web</title><link rel="icon" href="old.svg"><script type="module" src="./assets/original.js"></script></head><body><div id="root"></div></body></html>')
        (self.web / "index.html").write_text("<html><head><title>Desktop only</title></head></html>")
        (self.web / "LICENSE").write_bytes(b"Original license\r\nCopyright upstream\x00\xff")
        (self.web / ".orca-web-client-files.json").write_text(json.dumps(["assets/original.js", "web-index.html", "LICENSE"]))
        (self.brand / "skin.json").write_text(json.dumps({"productName": {"zh": "测试品牌", "en": "Example"}, "orcaDefaultBotName": "测试助手"}))
        (self.brand / "favicon.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="5"/></svg>')
        for filename in ["icon-192.png", "icon-512.png", "apple-touch-icon.png"]:
            (self.brand / filename).write_bytes(PNG)

    def run_brand(self, explicit=False):
        args = ["python3", "-I", str(SCRIPT), str(self.web), str(self.brand), str(OVERLAY)]
        if explicit:
            args.append(str(self.brand / "skin.json"))
        subprocess.run(args, check=True, capture_output=True, text=True)

    def snapshot(self):
        return {p.relative_to(self.web).as_posix(): p.read_bytes() for p in self.web.rglob("*") if p.is_file()}

    def test_assets_manifest_title_license_and_idempotence(self):
        before = self.snapshot()
        self.run_brand(explicit=True)
        first = self.snapshot()
        source = (self.web / "web-index.html").read_text()
        self.assertIn("<title>测试品牌</title>", source)
        self.assertEqual(source.count('rel="icon"'), 1)
        self.assertEqual(source.count('rel="apple-touch-icon"'), 1)
        self.assertEqual(source.count('rel="stylesheet"'), 1)
        self.assertEqual(source.count(" defer>"), 1)
        self.assertLess(source.index("wp-orca-brand-boot-"), source.index('type="module"'))
        entries = json.loads(first[".orca-web-client-files.json"])
        self.assertEqual(entries, sorted(set(entries)))
        added = set(first) - set(before)
        self.assertEqual(len(added), 7)
        for filename in added:
            self.assertRegex(filename, r"^assets/wp-[\w-]+-[a-f0-9]{8}\.(js|css|svg|png)$")
            self.assertIn(filename, entries)
            self.assertIn(hashlib.sha256(first[filename]).hexdigest()[:8], filename)
        for filename in before:
            if filename not in {"web-index.html", ".orca-web-client-files.json"}:
                self.assertEqual(first[filename], before[filename])
        self.run_brand()
        self.assertEqual(first, self.snapshot())

    def test_rebranding_removes_old_hashes_and_preserves_unrelated_assets(self):
        self.run_brand()
        old = set(self.snapshot())
        (self.brand / "skin.json").write_text(json.dumps({"productName": {"zh": "另一个品牌"}}))
        (self.brand / "favicon.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg"/>')
        (self.web / "assets/wp-unrelated.js").write_text("preserved")
        self.run_brand()
        new = self.snapshot()
        removed = old - new.keys()
        self.assertTrue(removed)
        entries = json.loads(new[".orca-web-client-files.json"])
        self.assertTrue(removed.isdisjoint(entries))
        self.assertEqual(new["assets/wp-unrelated.js"], b"preserved")
        self.assertIn("<title>另一个品牌</title>", new["web-index.html"].decode())
        self.assertEqual(new["web-index.html"].count(b"wp-orca-brand:start"), 1)

    def test_optional_icons_and_safe_names_and_organization_bot(self):
        for filename in ["icon-192.png", "icon-512.png", "apple-touch-icon.png"]:
            (self.brand / filename).unlink()
        name = "品牌 <tag> & </script>"
        (self.brand / "skin.json").write_text(json.dumps({"productName": {"zh": name}}))
        (self.brand / "organization.json").write_text(json.dumps({"features": {"orca": {"defaultBot": {"name": "另一个助手"}}}}))
        self.run_brand()
        source = (self.web / "web-index.html").read_text()
        self.assertIn("品牌 &lt;tag&gt; &amp; &lt;/script&gt;", source)
        self.assertNotIn('rel="apple-touch-icon"', source)
        js = next(p for p in (self.web / "assets").glob("wp-orca-brand-*.js") if "boot" not in p.name).read_text()
        self.assertIn(json.dumps("另一个助手"), js)

    def test_invalid_manifest_does_not_mutate_package(self):
        (self.web / ".orca-web-client-files.json").write_text("{}")
        before = self.snapshot()
        with self.assertRaises(subprocess.CalledProcessError):
            self.run_brand()
        self.assertEqual(before, self.snapshot())

    def test_language_seed_preserves_preferences_and_other_settings(self):
        if not shutil.which("node"):
            self.skipTest("node unavailable")
        runner = r'''
const vm = require('node:vm'), fs = require('node:fs'), assert = require('node:assert/strict');
const code = fs.readFileSync(process.argv[1], 'utf8');
for (const [input, expected] of [[null,{uiLanguage:'zh'}], [{theme:'dark'},{theme:'dark',uiLanguage:'zh'}],
  [{uiLanguage:'en'},{uiLanguage:'en'}], [{uiLanguage:'system'},{uiLanguage:'system'}],
  [{uiLanguage:'zh-Hant'},{uiLanguage:'zh-Hant'}]]) {
  let value = input === null ? null : JSON.stringify(input);
  const context = {window:{}, document:{addEventListener(){}}, AbortController,
    localStorage:{getItem(){return value},setItem(k,v){value=v}}};
  vm.runInNewContext(code,context);
  assert.deepEqual(JSON.parse(value),expected);
}
for (const bad of ['{invalid','null','[]']) {
  let value=bad;
  vm.runInNewContext(code,{window:{},document:{addEventListener(){}},AbortController,
    localStorage:{getItem(){return value},setItem(k,v){value=v}}});
  assert.equal(value,bad);
}
vm.runInNewContext(code,{window:{},document:{addEventListener(){}},AbortController,
  localStorage:{getItem(){throw Error('blocked')}}});
'''
        subprocess.run(["node", "-e", runner, str(OVERLAY / "boot.js")], check=True)

    @unittest.skipUnless(Path("/opt/orca/out/web/web-index.html").exists(), "official Orca web package unavailable")
    def test_official_package_copy(self):
        self.web = Path(self.temporary.name) / "official-web"
        shutil.copytree("/opt/orca/out/web", self.web)
        before = self.snapshot()
        license_path = Path("/opt/orca/LICENSE")
        license_bytes = license_path.read_bytes() if license_path.exists() else None
        self.run_brand()
        after = self.snapshot()
        for path, content in before.items():
            if path not in {"web-index.html", ".orca-web-client-files.json"}:
                self.assertEqual(content, after[path], path)
        if license_bytes is not None:
            self.assertEqual(license_bytes, license_path.read_bytes())


if __name__ == "__main__":
    unittest.main()
