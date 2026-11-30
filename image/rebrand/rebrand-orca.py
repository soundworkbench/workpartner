#!/usr/bin/env python3 -I
"""Brand the official Orca web package without editing its bundles or license.

Usage: rebrand-orca.py <orca_web_dir> <brand_dir> <overlay_dir> [skin_json]
"""
import hashlib
import html
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile


OWNED = re.compile(r"assets/(?:wp-orca-brand-|wp-brand-)[\w.-]+\.(?:js|css|svg|png)$")
BLOCK = re.compile(r"\s*<!-- wp-orca-brand:start -->.*?<!-- wp-orca-brand:end -->", re.S)


def rebrand(web, brand, overlay, skin_file=None):
    with tempfile.TemporaryDirectory(prefix="workpartner-orca-skin-") as temporary:
        if skin_file is None:
            skin_file = brand / "skin.json"
            if not skin_file.is_file():
                materializer = Path(__file__).resolve().parents[2] / "gateway/organization/materialize-appearance.mjs"
                subprocess.run(["node", str(materializer), temporary], check=True)
                brand = Path(temporary)
                skin_file = brand / "skin.json"
        skin = json.loads(skin_file.read_text(encoding="utf-8"))
        product = skin.get("productName", {})
        name = product.get("zh") or "工作伙伴"
        default_bot = skin.get("orcaDefaultBotName") or "工作伙伴"
        organization = brand / "organization.json"
        if organization.is_file():
            data = json.loads(organization.read_text(encoding="utf-8"))
            default_bot = data.get("features", {}).get("orca", {}).get("defaultBot", {}).get("name") or default_bot

        index = web / "web-index.html"
        source = index.read_text(encoding="utf-8")
        if not re.search(r"<head\b[^>]*>", source, re.I) or not re.search(r"<title>.*?</title>", source, re.S | re.I):
            raise ValueError("Orca web-index.html has no head/title; check the upstream package")
        manifest = web / ".orca-web-client-files.json"
        entries = json.loads(manifest.read_text(encoding="utf-8"))
        if not isinstance(entries, list) or not all(isinstance(entry, str) for entry in entries):
            raise ValueError("Orca web client file manifest must be an array of paths")

        # Render everything before touching the package, so missing inputs fail early.
        output = {}

        def asset(stem, suffix, content):
            digest = hashlib.sha256(content).hexdigest()[:8]
            path = f"assets/{stem}-{digest}.{suffix}"
            output[path] = content
            return path

        icons = {}
        for filename, stem in [("favicon.svg", "wp-brand-favicon"), ("icon-192.png", "wp-brand-icon-192"),
                               ("icon-512.png", "wp-brand-icon-512"), ("apple-touch-icon.png", "wp-brand-apple")]:
            path = brand / filename
            if path.is_file():
                icons[filename] = asset(stem, path.suffix[1:], path.read_bytes())
        logo = icons.get("icon-192.png") or icons.get("icon-512.png") or icons.get("favicon.svg") or icons.get("apple-touch-icon.png")
        if not logo:
            raise ValueError("Brand directory must contain at least one supported icon")
        config = {"name": name, "nameEn": product.get("en", ""), "defaultBot": default_bot, "logo": "./" + logo}
        css = (overlay / "brand.css").read_text(encoding="utf-8").replace("__WP_LOGO_FILE__", Path(logo).name)
        js = (overlay / "brand.js").read_text(encoding="utf-8").replace("/* __WP_CONFIG__ */ {}", json.dumps(config, ensure_ascii=True))
        boot = asset("wp-orca-brand-boot", "js", (overlay / "boot.js").read_bytes())
        stylesheet = asset("wp-orca-brand", "css", css.encode())
        script = asset("wp-orca-brand", "js", js.encode())
        favicon = icons.get("favicon.svg") or logo
        apple = icons.get("apple-touch-icon.png") or icons.get("icon-192.png") or icons.get("icon-512.png")
        tags = ["<!-- wp-orca-brand:start -->",
                f'<script src="./{boot}"></script>',
                f'<link rel="icon" href="./{favicon}">']
        if apple:
            tags.append(f'<link rel="apple-touch-icon" href="./{apple}">')
        tags += [f'<link rel="stylesheet" href="./{stylesheet}">',
                 f'<script src="./{script}" defer></script>', "<!-- wp-orca-brand:end -->"]
        source = BLOCK.sub("", source)
        # Remove original icon declarations; only web-index.html is served by orcad.
        source = re.sub(r'<link\b(?=[^>]*\brel\s*=\s*[\"\'](?:icon|shortcut icon|apple-touch-icon)[\"\'])[^>]*>', "", source, flags=re.I)
        source = re.sub(r"<title>.*?</title>", lambda _: f"<title>{html.escape(name)}</title>", source, count=1, flags=re.S | re.I)
        source = re.sub(r"(<head\b[^>]*>)", lambda m: m[0] + "\n" + "\n".join(tags), source, count=1, flags=re.I)

        (web / "assets").mkdir(exist_ok=True)
        for path, content in output.items():
            (web / path).write_bytes(content)
            (web / path).chmod(0o644)
        index.write_text(source, encoding="utf-8")
        manifest.write_text(json.dumps(sorted({entry for entry in entries if not OWNED.fullmatch(entry)} | output.keys()), indent=2) + "\n", encoding="utf-8")
        for path in (web / "assets").iterdir():
            relative = path.relative_to(web).as_posix()
            if OWNED.fullmatch(relative) and relative not in output and path.is_file():
                path.unlink()
        print(f"Orca web branding: {len(output)} hashed assets registered")


if __name__ == "__main__":
    if len(sys.argv) not in (4, 5):
        sys.exit(__doc__)
    rebrand(*(Path(arg) for arg in sys.argv[1:]))
