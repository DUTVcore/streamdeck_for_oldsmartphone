import asyncio
from contextlib import asynccontextmanager
import io
import json
import os
from pathlib import Path
import socket
import sys
from typing import Any, Dict, List, Optional, Set
from urllib.parse import urlparse

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
import qrcode
import uvicorn

from actions import (
    execute_action,
    get_app_mutes_sync,
    get_audio_out_sync,
    get_mic_muted_sync,
    list_audio_outputs_sync,
)
from telemetry import TelemetryPoller

# base paths
BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
CONFIG_PATH = BASE_DIR / "config.json"
HOST = "0.0.0.0"
PORT = int(os.environ.get("STREAMDECK_PORT", "8766"))

# inline svg icon for pwa
APP_ICON_SVG = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192">
  <rect width="192" height="192" rx="38" fill="#0b0d10"/>
  <rect x="14" y="14" width="164" height="164" rx="28" fill="#141820" stroke="#38bdf8" stroke-width="6"/>
  <rect x="36" y="42" width="34" height="34" rx="8" fill="#38bdf8"/>
  <rect x="79" y="42" width="34" height="34" rx="8" fill="#818cf8"/>
  <rect x="122" y="42" width="34" height="34" rx="8" fill="#22c55e"/>
  <rect x="36" y="85" width="34" height="34" rx="8" fill="#f59e0b"/>
  <rect x="79" y="85" width="34" height="34" rx="8" fill="#ec4899"/>
  <rect x="122" y="85" width="34" height="34" rx="8" fill="#10b981"/>
  <rect x="36" y="128" width="120" height="22" rx="7" fill="#1e293b"/>
</svg>"""


class ConnectionManager:
    # init ws mgr
    def __init__(self) -> None:
        self.clients: Set[WebSocket] = set()

    # accept & track ws client
    async def connect(self, ws: WebSocket) -> None:
        await ws.accept()
        self.clients.add(ws)

    # drop ws client
    def disconnect(self, ws: WebSocket) -> None:
        self.clients.discard(ws)

    # broadcast json msg to all clients
    async def broadcast(self, message: Dict[str, Any]) -> None:
        if not self.clients:
            return
        dead: Set[WebSocket] = set()
        for ws in list(self.clients):
            try:
                await ws.send_json(message)
            except Exception:
                dead.add(ws)
        for ws in dead:
            self.clients.discard(ws)


ws_mgr = ConnectionManager()
poller = TelemetryPoller(interval=1.5)
btn_index: Dict[str, Dict[str, Any]] = {}
latest_stats: Dict[str, Any] = {}
latest_mic_muted: Optional[bool] = None
latest_audio_out: Optional[str] = None
latest_app_mutes: Dict[str, Optional[bool]] = {}


# load config & rebuild btn index
def load_config() -> Dict[str, Any]:
    global btn_index
    try:
        raw = CONFIG_PATH.read_text(encoding="utf-8")
        cfg = json.loads(raw)
    except Exception as exc:
        cfg = {"grid": {"cols": 5, "rows": 3}, "pages": [], "error": str(exc)}

    idx: Dict[str, Dict[str, Any]] = {}
    for page in cfg.get("pages", []):
        if not isinstance(page, dict):
            continue
        for btn in page.get("buttons", []):
            if not isinstance(btn, dict):
                continue
            bid = btn.get("id")
            if bid:
                idx[str(bid)] = btn
    btn_index = idx
    return cfg


# atomic write config.json & rebuild index
def save_config(cfg: Dict[str, Any]) -> Dict[str, Any]:
    if not isinstance(cfg, dict) or not isinstance(cfg.get("pages"), list):
        raise ValueError("Invalid config structure: missing 'pages' list")

    grid = cfg.get("grid") or {}
    cols = max(2, min(8, int(grid.get("cols", 5))))
    rows = max(2, min(6, int(grid.get("rows", 3))))
    cfg["grid"] = {"cols": cols, "rows": rows}

    tmp_path = CONFIG_PATH.with_suffix(".json.tmp")
    tmp_path.write_text(
        json.dumps(cfg, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    os.replace(tmp_path, CONFIG_PATH)
    return load_config()


# enforce localhost-only access & block cross-origin csrf for pc editor
def _require_localhost(request: Request) -> None:
    host = request.client.host if request.client else ""
    if host not in ("127.0.0.1", "::1", "localhost"):
        raise HTTPException(
            status_code=403,
            detail="Editor is restricted to localhost (PC only)",
        )
    origin = request.headers.get("origin")
    if origin:
        try:
            if urlparse(origin).hostname not in ("127.0.0.1", "localhost", "::1"):
                raise HTTPException(status_code=403, detail="Cross-origin blocked")
        except HTTPException:
            raise
        except Exception:
            raise HTTPException(status_code=403, detail="Invalid origin")


# detect local lan ipv4
def detect_lan_ip() -> str:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("10.255.255.255", 1))
            ip = s.getsockname()[0]
            if ip and not ip.startswith("127."):
                return ip
    except Exception:
        pass

    try:
        _, _, ips = socket.gethostbyname_ex(socket.gethostname())
        for ip in ips:
            if ip and not ip.startswith("127."):
                return ip
    except Exception:
        pass
    return "127.0.0.1"


# print url & ascii qr in terminal
def print_startup_qr(url: str) -> None:
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

    qr = qrcode.QRCode(border=2)
    qr.add_data(url)
    qr.make(fit=True)

    print("\n" + "=" * 54)
    print("  WEB STREAM DECK MVP - READY")
    print(f"  Phone URL  : {url}")
    print(f"  PC Editor  : http://127.0.0.1:{PORT}/editor")
    print("=" * 54)
    try:
        buf = io.StringIO()
        qr.print_ascii(out=buf, invert=True)
        print(buf.getvalue())
    except Exception:
        # pure ascii fallback
        for row in qr.get_matrix():
            print("  " + "".join("##" if cell else "  " for cell in row))
    print("=" * 54 + "\n")


# broadcast mic mute state change
async def broadcast_mic_state(muted: bool) -> None:
    global latest_mic_muted
    latest_mic_muted = muted
    await ws_mgr.broadcast({"type": "mic_state", "muted": muted})


# collect configured app_mute process names
def _tracked_app_procs() -> List[str]:
    procs: List[str] = []
    seen = set()
    for btn in btn_index.values():
        if str(btn.get("type", "")).lower() == "app_mute":
            p = str((btn.get("payload") or {}).get("process", "")).strip()
            if p and p.lower() not in seen:
                seen.add(p.lower())
                procs.append(p)
    return procs


# broadcast audio output device change
async def broadcast_audio_out(name: str) -> None:
    global latest_audio_out
    latest_audio_out = name
    await ws_mgr.broadcast({"type": "audio_out", "name": name})


# broadcast per-app mute state change
async def broadcast_app_mute(process: str, muted: bool) -> None:
    latest_app_mutes[process] = muted
    await ws_mgr.broadcast(
        {"type": "app_mute", "process": process, "muted": muted}
    )


# handle telemetry tick & periodic mic sync
_tick_count = 0


async def on_telemetry_tick(stats: Dict[str, Any]) -> None:
    global latest_stats, latest_mic_muted, latest_audio_out, latest_app_mutes, _tick_count
    latest_stats = stats
    _tick_count += 1

    if not ws_mgr.clients:
        return

    await ws_mgr.broadcast({"type": "telemetry", "data": stats})

    # sync win mic, audio output & app mutes every 2 ticks (~3s)
    if _tick_count % 2 == 0:
        cur_mic = await asyncio.to_thread(get_mic_muted_sync)
        if cur_mic is not None and cur_mic != latest_mic_muted:
            latest_mic_muted = cur_mic
            await ws_mgr.broadcast({"type": "mic_state", "muted": cur_mic})
        cur_out = await asyncio.to_thread(get_audio_out_sync)
        if cur_out and cur_out != latest_audio_out:
            latest_audio_out = cur_out
            await ws_mgr.broadcast({"type": "audio_out", "name": cur_out})
        procs = _tracked_app_procs()
        if procs:
            cur_am = await asyncio.to_thread(get_app_mutes_sync, procs)
            if cur_am != latest_app_mutes:
                latest_app_mutes = cur_am
                await ws_mgr.broadcast({"type": "app_mutes", "states": cur_am})


# app lifespan startup & shutdown
@asynccontextmanager
async def lifespan(_app: FastAPI):
    global latest_stats, latest_mic_muted, latest_audio_out
    load_config()
    latest_stats = await asyncio.to_thread(poller.collect_sync)
    latest_mic_muted = await asyncio.to_thread(get_mic_muted_sync)
    latest_audio_out = await asyncio.to_thread(get_audio_out_sync)

    lan_ip = detect_lan_ip()
    print_startup_qr(f"http://{lan_ip}:{PORT}")

    bg_task = asyncio.create_task(
        poller.run(on_telemetry_tick, is_active=lambda: bool(ws_mgr.clients))
    )
    try:
        yield
    finally:
        poller.stop()
        bg_task.cancel()
        try:
            await bg_task
        except asyncio.CancelledError:
            pass


app = FastAPI(title="Web Stream Deck MVP", lifespan=lifespan)


# serve main pwa html
@app.get("/")
async def index() -> FileResponse:
    return FileResponse(
        STATIC_DIR / "index.html",
        headers={"Cache-Control": "no-cache"},
    )


# serve pwa manifest at root
@app.get("/manifest.json")
async def manifest() -> FileResponse:
    return FileResponse(
        STATIC_DIR / "manifest.json",
        media_type="application/manifest+json",
        headers={"Cache-Control": "no-cache"},
    )


# serve svg app icon
@app.get("/icon.svg")
async def app_icon() -> Response:
    return Response(content=APP_ICON_SVG, media_type="image/svg+xml")


# serve layout config json
@app.get("/api/config")
async def api_config() -> JSONResponse:
    cfg = load_config()
    return JSONResponse(content=cfg, headers={"Cache-Control": "no-cache"})


# serve pc web editor (localhost only)
@app.get("/editor")
async def editor_page(request: Request) -> FileResponse:
    _require_localhost(request)
    return FileResponse(
        STATIC_DIR / "editor.html",
        headers={"Cache-Control": "no-cache"},
    )


# save config & push live update to phones (localhost only)
@app.post("/api/config")
async def api_save_config(request: Request) -> JSONResponse:
    _require_localhost(request)
    try:
        payload = await request.json()
        saved = save_config(payload)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Save failed: {exc}")

    await ws_mgr.broadcast({"type": "config_updated"})
    return JSONResponse(content={"ok": True, "config": saved})


# list active win audio output devices (localhost only)
@app.get("/api/audio-devices")
async def api_audio_devices(request: Request) -> JSONResponse:
    _require_localhost(request)
    devs = await asyncio.to_thread(list_audio_outputs_sync)
    return JSONResponse(content={"devices": devs})


# test-fire a button action from pc editor (localhost only)
@app.post("/api/test-action")
async def api_test_action(request: Request) -> JSONResponse:
    _require_localhost(request)
    try:
        body = await request.json()
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid JSON")
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Invalid payload")

    res = await execute_action(
        str(body.get("type", "")),
        body.get("payload", {}),
        on_mic_change=broadcast_mic_state,
        on_audio_change=broadcast_audio_out,
        on_app_mute_change=broadcast_app_mute,
    )
    return JSONResponse(content=res)


# realtime ws endpoint
# block cross-site ws (origin host must match)
def _origin_ok(ws: WebSocket) -> bool:
    origin = ws.headers.get("origin")
    if not origin:
        return True
    try:
        return urlparse(origin).netloc.lower() == ws.headers.get("host", "").lower()
    except Exception:
        return False


@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket) -> None:
    global latest_mic_muted, latest_audio_out, latest_app_mutes, latest_stats
    if not _origin_ok(ws):
        await ws.close(code=1008)
        return
    await ws_mgr.connect(ws)
    try:
        # refresh mic, audio out, app mutes & stats on new client connect
        cur_mic = await asyncio.to_thread(get_mic_muted_sync)
        if cur_mic is not None:
            latest_mic_muted = cur_mic
        cur_out = await asyncio.to_thread(get_audio_out_sync)
        if cur_out:
            latest_audio_out = cur_out
        procs = _tracked_app_procs()
        if procs:
            latest_app_mutes = await asyncio.to_thread(get_app_mutes_sync, procs)
        try:
            latest_stats = await asyncio.to_thread(poller.collect_sync)
        except Exception:
            pass

        await ws.send_json(
            {
                "type": "init",
                "mic_muted": latest_mic_muted,
                "audio_out": latest_audio_out,
                "app_mutes": latest_app_mutes,
                "telemetry": latest_stats,
            }
        )

        while True:
            # skip bad json, keep conn alive
            raw = await ws.receive_text()
            try:
                msg = json.loads(raw)
            except (ValueError, TypeError):
                continue
            if not isinstance(msg, dict):
                continue

            mtype = msg.get("type")
            if mtype == "ping":
                await ws.send_json({"type": "pong", "ts": msg.get("ts")})
                continue

            if mtype == "action":
                btn_id = str(msg.get("id", "")).strip()
                btn = btn_index.get(btn_id)
                if not btn:
                    load_config()
                    btn = btn_index.get(btn_id)

                if not btn:
                    await ws.send_json(
                        {
                            "type": "ack",
                            "id": btn_id,
                            "ok": False,
                            "msg": f"Unknown button: {btn_id}",
                        }
                    )
                    continue

                res = await execute_action(
                    btn.get("type", ""),
                    btn.get("payload", {}),
                    on_mic_change=broadcast_mic_state,
                    on_audio_change=broadcast_audio_out,
                    on_app_mute_change=broadcast_app_mute,
                )
                await ws.send_json(
                    {
                        "type": "ack",
                        "id": btn_id,
                        "ok": bool(res.get("ok", False)),
                        "msg": res.get("msg", ""),
                        "mic_muted": res.get("mic_muted"),
                        "audio_out": res.get("audio_out"),
                        "app_mute": res.get("app_mute"),
                    }
                )
    except WebSocketDisconnect:
        ws_mgr.disconnect(ws)
    except Exception:
        ws_mgr.disconnect(ws)


# mount static assets
STATIC_DIR.mkdir(parents=True, exist_ok=True)
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


if __name__ == "__main__":
    uvicorn.run(
        app,
        host=HOST,
        port=PORT,
        log_level="warning",
        ws_ping_interval=20,
        ws_ping_timeout=20,
    )
