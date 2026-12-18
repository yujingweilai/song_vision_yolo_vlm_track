"""Reference-frame localization and session-local YOLOE tracking."""

from __future__ import annotations

import base64
import json
import time
from io import BytesIO
from threading import Lock
from typing import Literal

import cv2
import httpx
import numpy as np
from fastapi import HTTPException
from openai import APIError, OpenAI
from PIL import Image
from pydantic import BaseModel, Field

from smartvision.settings import settings
from ultralytics import LLM, YOLOE
from ultralytics.trackers.utils.matching import linear_assignment
from ultralytics.utils.metrics import bbox_ioa

cloud = Lock()


class Frame(BaseModel):
    """An encoded local image with an optional search query."""

    image: str = Field(max_length=12_000_000)
    query: str = Field("", max_length=1500)

    def decode(self):
        """Check dimensions before allocating the OpenCV frame."""
        try:
            prefix, data = self.image.split(",", 1)
            if prefix not in ("data:image/jpeg;base64", "data:image/png;base64"):
                raise ValueError
            raw = base64.b64decode(data, validate=True)
            with Image.open(BytesIO(raw), formats=["JPEG", "PNG"]) as im:
                if im.width * im.height > 9_000_000:
                    raise ValueError
            frame = cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_COLOR | cv2.IMREAD_IGNORE_ORIENTATION)
            if frame is None:
                raise ValueError
            return frame
        except (ValueError, OSError, Image.DecompressionBombError, cv2.error):
            raise HTTPException(400, "图片无效或超过 900 万像素。") from None


class Target(BaseModel):
    """A named reference box in left, top, right, bottom order."""

    name: str = Field(min_length=1, max_length=100)
    english: str = Field("", max_length=100)
    bbox: tuple[float, float, float, float]


class Start(Frame):
    """Selected objects and their shared reference frame."""

    mode: Literal["text", "visual", "auto"]
    objects: list[Target] = Field(min_length=1, max_length=32)


def targets(items, shape, coord="pixel"):
    """Convert model coordinates to bounded reference pixels."""
    h, w = shape[:2]
    if not isinstance(items, list) or len(items) > 32:
        raise ValueError
    result = []
    for item in items:
        obj = Target.model_validate(item)
        box = np.array(obj.bbox)
        if coord != "pixel":
            box *= np.array([w, h, w, h]) / int(coord)
        if not np.isfinite(box).all() or not obj.name.strip():
            raise ValueError
        x1, y1, x2, y2 = np.clip(box, 0, [w, h, w, h]).round().astype(int).tolist()
        if x2 - x1 < 2 or y2 - y1 < 2:
            raise ValueError
        result.append({"name": obj.name.strip(), "english": obj.english.strip(), "bbox": [x1, y1, x2, y2]})
    return result


def identify(frame: Frame | None = None):
    """Request structured localization or test connectivity without uploading an image."""
    cfg, key = settings(credential=True)
    prompt = "Reply with OK."
    if frame:
        shape = frame.decode().shape
        units = f"原图像素，宽{shape[1]}高{shape[0]}" if cfg.coord == "pixel" else f"横纵轴各归一化到0至{cfg.coord}"
        prompt = (
            f"{cfg.prompt}\n任务：{frame.query or '识别主要物体'}。最多32个。只输出JSON，不要Markdown："
            '{"objects":[{"name":"中文名","english":"short English noun","bbox":[x1,y1,x2,y2]}]}。'
            f"坐标为{units}，依次为左上和右下。没找到返回空数组。"
        )
    if not cloud.acquire(blocking=False):
        raise HTTPException(409, "已有识别请求，请稍后再试。")
    try:
        with OpenAI(
            api_key=key,
            base_url=cfg.base_url,
            max_retries=0,
            http_client=httpx.Client(follow_redirects=False, timeout=cfg.timeout),
        ) as client:
            model = LLM(cfg.model, api="chat.completions")
            model.client = client
            response = model(prompt, image=frame.image if frame else None, timeout=cfg.timeout)
            content = response.choices[0].message.content.strip()
            if not frame:
                return {"ok": True, "message": "接口连接成功"}
            if content.startswith("```"):
                content = content.split("\n", 1)[1].removesuffix("```")
            data = json.loads(content)
            return {"objects": targets(data["objects"] if isinstance(data, dict) else data, shape, cfg.coord)}
    except (APIError, httpx.HTTPError) as exc:
        raise HTTPException(
            502, f"模型请求失败（{getattr(exc, 'status_code', None) or '网络或超时'}），请核对配置。"
        ) from None
    except (AttributeError, IndexError, TypeError, KeyError, ValueError):
        raise HTTPException(502, "返回内容或目标坐标无效，请核对视觉模型和坐标格式。") from None
    finally:
        cloud.release()


class Session:
    """Track the chosen instances rather than every detection of their classes."""

    def __init__(self, start: Start):
        """Initialize from the frozen image with the current local preferences."""
        self.reference = start.decode()
        self.objects = targets([o.model_dump() for o in start.objects], self.reference.shape)
        cfg = settings()
        self.args = {"conf": cfg["conf"], "imgsz": cfg["imgsz"], "device": "cpu", "verbose": False, "save": False}
        self.tracker = cfg["tracker"] + ".yaml"
        self.auto = start.mode == "auto"
        self.lost = None
        self.switch("visual" if self.auto else start.mode)

    def switch(self, mode):
        """Start a fresh tracker when replacing prompt embeddings."""
        self.mode = mode
        self.model = YOLOE("yoloe-26s-seg.pt")
        self.names = [o["name"] for o in self.objects]
        self.classes = list(range(len(self.objects)))
        if mode == "visual":
            prompts = {
                "bboxes": np.array([o["bbox"] for o in self.objects], dtype=np.float32),
                "cls": np.arange(len(self.objects)),
            }
            self.model.predict(self.reference, refer_image=self.reference, visual_prompts=prompts, **self.args)
        else:
            labels = {o["english"] or o["name"]: o["name"] for o in self.objects}
            self.model.set_classes(list(labels))
            self.classes = [list(labels).index(o["english"] or o["name"]) for o in self.objects]
        self.ids = {}
        self.previous = np.array([o["bbox"] for o in self.objects], dtype=float)
        self.select(self.detect(self.reference))

    def detect(self, image):
        """Run one CPU tracking step and return its boxes."""
        return self.model.track(image, persist=True, tracker=self.tracker, **self.args)[0].boxes.cpu().numpy()

    def select(self, boxes):
        """Associate chosen instances by persistent ID and then spatial overlap."""
        # A visual prompt can detect every similar object. Bind each chosen box to one track on the reference frame.
        if boxes.id is None or not len(boxes):
            return []
        overlap = bbox_ioa(self.previous, boxes.xyxy, iou=True)
        cost = 1 - overlap
        for i, cls in enumerate(self.classes):
            cost[i, boxes.cls != cls] = 2
            if i in self.ids:
                cost[i, boxes.id == self.ids[i]] = -1
        pairs, _, _ = linear_assignment(cost, thresh=0.85)
        selected = []
        for i, j in pairs:
            self.ids[i] = int(boxes.id[j])
            self.previous[i] = boxes.xyxy[j]
            selected.append(
                {"bbox": boxes.xyxy[j].tolist(), "id": self.ids[i], "name": self.names[i], "conf": float(boxes.conf[j])}
            )
        return selected

    def infer(self, frame):
        """Track a frame and fall back to text after a sustained loss."""
        begin = time.monotonic()
        image = frame.decode()
        boxes = self.select(self.detect(image))
        now = time.monotonic()
        self.lost = None if boxes else (self.lost or now)
        if (
            self.auto
            and self.lost
            and now - self.lost > 2
            and self.mode == "visual"
            and all(o["english"] for o in self.objects)
        ):
            self.switch("text")
        return {"type": "result", "boxes": boxes, "ms": round((time.monotonic() - begin) * 1000), "mode": self.mode}
