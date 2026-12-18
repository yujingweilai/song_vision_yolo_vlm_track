"""Single-user Windows settings; credentials never enter the web response."""

from __future__ import annotations

import json
import os
import sqlite3
from contextlib import closing
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

import win32crypt
from fastapi import HTTPException
from pydantic import BaseModel, Field

DB = Path(os.environ["LOCALAPPDATA"]) / "SmartVision" / "settings.db"


class Settings(BaseModel):
    """Validate workbench preferences and exclude write-only fields from serialization."""

    base_url: str = Field("", max_length=512)
    model: str = Field("qwen3-vl-plus", max_length=128)
    coord: Literal["1000", "pixel", "1"] = "1000"
    prompt: str = Field("", max_length=2000)
    timeout: int = Field(30, ge=1, le=120)
    conf: float = Field(0.15, gt=0, le=1)
    imgsz: Literal[416, 512, 640] = 512
    tracker: Literal["bytetrack", "botsort"] = "bytetrack"
    camera: str = Field("", max_length=512)
    resolution: Literal["640x480", "1280x720", "1920x1080"] = "1280x720"
    auto_recover: bool = False
    key: str = Field("", exclude=True, repr=False, max_length=4096)
    clear_key: bool = Field(False, exclude=True)


def settings(update: Settings | None = None, *, credential=False):
    """Read or atomically replace the current Windows user configuration."""
    DB.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(DB)) as db, db:
        db.execute("CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY, config TEXT, secret BLOB)")
        if update:
            db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT config, secret FROM settings WHERE id=1").fetchone()
        cfg, secret = (Settings(**json.loads(row[0])), row[1]) if row else (Settings(), b"")
        if update:
            update.base_url = update.base_url.strip().rstrip("/")
            try:
                url = urlsplit(update.base_url)
                if update.base_url and (
                    url.scheme != "https" or not url.hostname or url.username is not None or url.query or url.fragment
                ):
                    raise ValueError
                _ = url.port
            except ValueError:
                raise HTTPException(400, "请填写有效的 HTTPS 接口根地址，不要包含密钥或查询参数。") from None
            if update.clear_key:
                secret = b""
            elif update.key.strip():
                secret = win32crypt.CryptProtectData(update.key.strip().encode(), "SmartVision", None, None, None, 1)
            elif secret and cfg.base_url != update.base_url:
                raise HTTPException(400, "切换服务地址时请重新输入密钥或清除旧密钥。")
            cfg = update
            db.execute("INSERT OR REPLACE INTO settings VALUES (1, ?, ?)", (cfg.model_dump_json(), secret))
        if credential:
            if not secret or not cfg.base_url or not cfg.model.strip():
                raise HTTPException(400, "请先保存服务地址、模型和密钥。")
            return cfg, win32crypt.CryptUnprotectData(secret, None, None, None, 1)[1].decode()
        return {**cfg.model_dump(), "has_key": bool(secret)}
