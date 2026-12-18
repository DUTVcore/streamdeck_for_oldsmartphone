import asyncio
from contextlib import asynccontextmanager
import io
import json
from pathlib import Path
import socket
import sys
from typing import Any, Dict, Optional, Set

from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
import qrcode
import uvicorn

from actions import execute_action, get_mic_muted_sync
from telemetry import TelemetryPoller

# base paths
BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
CONFIG_PATH = BASE_DIR / "config.json"
HOST = "0.0.0.0"
PORT = 8765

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
        for btn in page.get("buttons", []):
            bid = btn.get("id")
            if bid:
                idx[str(bid)] = btn
    btn_index = idx
    return cfg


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

    qr = qrcode.QRCode(border=1)
    qr.add_data(url)
    qr.make(fit=True)

    print("\n" + "=" * 54)
    print("  WEB STREAM DECK MVP - READY")
    print(f"  Phone URL : {url}")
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


# handle telemetry tick & periodic mic sync
_tick_count = 0


async def on_telemetry_tick(stats: Dict[str, Any]) -> None:
    global latest_stats, latest_mic_muted, _tick_count
    latest_stats = stats
    _tick_count += 1

    if not ws_mgr.clients:
        return

    await ws_mgr.broadcast({"type": "telemetry", "data": stats})

    # sync win mic state every 2 ticks (~3s)
    if _tick_count % 2 == 0:
        cur_mic = await asyncio.to_thread(get_mic_muted_sync)
        if cur_mic is not None and cur_mic != latest_mic_muted:
            latest_mic_muted = cur_mic
            await ws_mgr.broadcast({"type": "mic_state", "muted": cur_mic})


# app lifespan startup & shutdown
@asynccontextmanager
async def lifespan(_app: FastAPI):
    global latest_stats, latest_mic_muted
    load_config()
    latest_stats = await asyncio.to_thread(poller.collect_sync)
    latest_mic_muted = await asyncio.to_thread(get_mic_muted_sync)

    lan_ip = detect_lan_ip()
    print_startup_qr(f"http://{lan_ip}:{PORT}")

    bg_task = asyncio.create_task(poller.run(on_telemetry_tick))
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


# realtime ws endpoint
@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket) -> None:
    global latest_mic_muted
    await ws_mgr.connect(ws)
    try:
        # refresh mic state on new client connect
        cur_mic = await asyncio.to_thread(get_mic_muted_sync)
        if cur_mic is not None:
            latest_mic_muted = cur_mic

        await ws.send_json(
            {
                "type": "init",
                "mic_muted": latest_mic_muted,
                "telemetry": latest_stats,
            }
        )

        while True:
            msg = await ws.receive_json()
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
                )
                await ws.send_json(
                    {
                        "type": "ack",
                        "id": btn_id,
                        "ok": bool(res.get("ok", False)),
                        "msg": res.get("msg", ""),
                        "mic_muted": res.get("mic_muted"),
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
        "server:app",
        host=HOST,
        port=PORT,
        log_level="warning",
        ws_ping_interval=20,
        ws_ping_timeout=20,
    )
