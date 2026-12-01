#!/usr/bin/env python3
"""输出工作伙伴轻休眠巡检所需的无敏感信息 JSON。"""

from __future__ import annotations

import json
import os
from pathlib import Path
import sqlite3
import sys
import tomllib


DATA = Path("/data/.cc-connect/data")
CONFIG = Path("/data/.cc-connect/config.toml")
AIONUI = Path("/data/aionui-data")
STATE = Path("/tmp/wp-light-sleep.state")


def has_feishu_bridge() -> bool:
    try:
        config = tomllib.loads(CONFIG.read_text())
        projects = config.get("projects", [])
        return any(isinstance(project, dict) and any(
            isinstance(platform, dict) and str(platform.get("type", "")).lower() == "feishu"
            for platform in project.get("platforms", [])
        ) for project in projects)
    except (OSError, ValueError, tomllib.TOMLDecodeError):
        return False


def _enabled(value) -> bool:
    if isinstance(value, bool): return value
    if isinstance(value, (int, float)): return value != 0
    if value is None: return True
    return str(value).lower() not in {"0", "false", "disabled", "inactive", "paused", "deleted"}


def _object_has_enabled(value) -> bool:
    if isinstance(value, dict):
        marker = next((value[k] for k in ("enabled", "is_enabled", "active", "isActive", "status") if k in value), None)
        if marker is not None and not _enabled(marker):
            return False
        if any(k in value for k in ("cron", "cron_expr", "schedule", "job", "task", "expression")):
            return True
        return any(_object_has_enabled(v) for v in value.values())
    if isinstance(value, list):
        return any(_object_has_enabled(v) for v in value)
    return False


def _has_active_marker(value) -> bool:
    """Cron 存储有时只保存 enabled/task 列，不重复保存 schedule 字段。"""
    if isinstance(value, dict):
        marker = next((value[k] for k in ("enabled", "is_enabled", "active", "isActive") if k in value), None)
        task_fields = {"id", "name", "title", "expression", "schedule", "cron", "task", "job"}
        if marker is not None and _enabled(marker) and any(key in value for key in task_fields):
            return True
        return any(_has_active_marker(v) for v in value.values())
    if isinstance(value, list):
        return any(_has_active_marker(v) for v in value)
    return False


def _sqlite_active(path: Path) -> bool:
    try:
        uri = f"file:{path}?mode=ro"
        with sqlite3.connect(uri, uri=True, timeout=0.2) as db:
            tables = [row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")]
            for table in tables:
                if not any(word in table.lower() for word in ("cron", "job", "schedule", "automation")):
                    continue
                cols = [row[1] for row in db.execute(f'PRAGMA table_info("{table.replace(chr(34), chr(34) * 2)}")')]
                rows = db.execute(f'SELECT * FROM "{table.replace(chr(34), chr(34) * 2)}" LIMIT 100').fetchall()
                for row in rows:
                    record = dict(zip(cols, row))
                    marker = next((record[k] for k in ("enabled", "is_enabled", "active", "isActive", "status") if k in record), True)
                    if _enabled(marker):
                        return True
    except (OSError, sqlite3.Error):
        return False
    return False


def has_active_cron() -> bool:
    if not DATA.exists():
        return False
    try:
        paths = list(DATA.rglob("*"))
    except OSError:
        return False
    for path in paths:
        if not path.is_file(): continue
        lower = path.name.lower()
        if path.suffix in {".db", ".sqlite", ".sqlite3"} and _sqlite_active(path):
            return True
        try:
            small = path.stat().st_size < 10 * 1024 * 1024
        except OSError:
            continue
        location = "/".join(part.lower() for part in path.parts)
        if any(word in location for word in ("cron", "schedule", "job", "automation")) and small:
            try:
                with path.open("rb") as stream:
                    value = json.load(stream)
                if _object_has_enabled(value) or _has_active_marker(value): return True
            except (OSError, ValueError, UnicodeDecodeError):
                try:
                    value = tomllib.loads(path.read_text())
                    if _object_has_enabled(value) or _has_active_marker(value): return True
                except (OSError, ValueError, tomllib.TOMLDecodeError):
                    pass
    return False


def last_activity() -> int | None:
    newest = None
    roots = [AIONUI, DATA]
    for root in roots:
        if not root.exists(): continue
        try:
            paths = root.rglob("*")
            for path in paths:
                if not path.is_file(): continue
                name = path.name.lower()
                if root == AIONUI:
                    include = name.startswith("aionui-backend.db")
                else:
                    include = any(word in name for word in ("session", "conversation", "log", "event", "message"))
                if include:
                    try:
                        stamp = int(path.stat().st_mtime)
                    except OSError:
                        continue
                    newest = stamp if newest is None else max(newest, stamp)
        except OSError:
            continue
    return newest


def main() -> int:
    result = {
        "hasFeishuBridge": has_feishu_bridge(),
        "hasActiveCron": has_active_cron(),
        "lastActivityTs": last_activity(),
        "sleeping": STATE.exists(),
    }
    sys.stdout.write(json.dumps(result, ensure_ascii=False, separators=(",", ":")) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
