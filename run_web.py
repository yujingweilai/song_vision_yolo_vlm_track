"""Run the SmartVision workbench on Windows loopback only."""

import logging
from pathlib import Path

import uvicorn
from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.concurrency import run_in_threadpool
from starlette.middleware.trustedhost import TrustedHostMiddleware

from smartvision.settings import Settings, settings
from smartvision.vision import Frame, Session, Start, identify

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
app.add_middleware(TrustedHostMiddleware, allowed_hosts=["localhost", "127.0.0.1"])


@app.middleware("http")
async def local_only(request: Request, call_next):
    """Reject cross-origin writes and oversized images."""
    if request.method == "POST":
        headers = request.headers
        if (
            headers.get("origin", f"http://{request.url.netloc}") != f"http://{request.url.netloc}"
            or headers.get("content-type", "").split(";")[0] != "application/json"
        ):
            return JSONResponse({"detail": "只接受本机同源 JSON 请求。"}, 403)
        if int(headers.get("content-length", "0")) > 13_000_000:
            return JSONResponse({"detail": "图片太大。"}, 413)
    response = await call_next(request)
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Cache-Control"] = "no-store"
    return response


@app.exception_handler(RequestValidationError)
async def invalid(request, exc):
    """Report field names only, never submitted credentials."""
    return JSONResponse({"detail": "参数格式或范围错误：" + ", ".join(str(e["loc"][-1]) for e in exc.errors())}, 422)


@app.get("/api/settings")
def read_settings():
    """Return nonsecret preferences."""
    return settings()


@app.post("/api/settings")
def save_settings(update: Settings):
    """Replace the current preferences."""
    return settings(update)


@app.post("/api/test")
def test_connection():
    """Check the saved chat endpoint without sending images."""
    return identify()


@app.post("/api/identify")
def locate(frame: Frame):
    """Localize objects on a single frozen frame."""
    return identify(frame)


@app.websocket("/ws")
async def track(socket: WebSocket):
    """Keep model and tracking state scoped to one browser connection."""
    if socket.headers.get("origin") != f"http://{socket.url.netloc}":
        await socket.close()
        return
    await socket.accept()
    session = None
    try:
        while True:
            data = await socket.receive_json()
            if data["type"] == "start":
                session = await run_in_threadpool(Session, Start(**data))
                result = {"type": "ready"}
            elif data["type"] == "frame" and session:
                result = await run_in_threadpool(session.infer, Frame(**data))
            else:
                raise ValueError
            await socket.send_json(result)
    except WebSocketDisconnect:
        return
    except Exception as exc:
        logging.getLogger(__name__).warning("Tracking stopped: %s", type(exc).__name__)
        detail = exc.detail if isinstance(exc, HTTPException) else "跟踪失败，请检查参考框、权重和模型依赖。"
        await socket.send_json({"detail": detail})
        await socket.close(code=1011)


app.mount("/", StaticFiles(directory=Path(__file__).parent / "smartvision" / "web", html=True))

if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=8000, proxy_headers=False)
