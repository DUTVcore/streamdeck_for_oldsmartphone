import asyncio
import ctypes
import os
import subprocess
import sys
import time
import warnings
from typing import Any, Callable, Coroutine, Dict, List, Optional

from pynput.keyboard import Controller as KbController
from pynput.keyboard import Key, KeyCode

# win no-console flag
NO_WIN = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0

# shared kb ctrl
_kb = KbController()

# map str token to pynput key
KEY_MAP: Dict[str, Any] = {
    "ctrl": Key.ctrl,
    "control": Key.ctrl,
    "lctrl": Key.ctrl_l,
    "rctrl": Key.ctrl_r,
    "shift": Key.shift,
    "lshift": Key.shift_l,
    "rshift": Key.shift_r,
    "alt": Key.alt,
    "lalt": Key.alt_l,
    "ralt": Key.alt_r,
    "win": Key.cmd,
    "cmd": Key.cmd,
    "super": Key.cmd,
    "tab": Key.tab,
    "esc": Key.esc,
    "escape": Key.esc,
    "enter": Key.enter,
    "return": Key.enter,
    "space": Key.space,
    "backspace": Key.backspace,
    "delete": Key.delete,
    "del": Key.delete,
    "insert": Key.insert,
    "home": Key.home,
    "end": Key.end,
    "pageup": Key.page_up,
    "pgup": Key.page_up,
    "pagedown": Key.page_down,
    "pgdn": Key.page_down,
    "up": Key.up,
    "down": Key.down,
    "left": Key.left,
    "right": Key.right,
    "capslock": Key.caps_lock,
    "printscreen": Key.print_screen,
    "prtsc": Key.print_screen,
}

# add f1..f20 keys
for _i in range(1, 21):
    _fk = getattr(Key, f"f{_i}", None)
    if _fk is not None:
        KEY_MAP[f"f{_i}"] = _fk

# media & vol key map
MEDIA_MAP: Dict[str, Any] = {
    "play_pause": Key.media_play_pause,
    "next": Key.media_next,
    "prev": Key.media_previous,
    "previous": Key.media_previous,
    "vol_up": Key.media_volume_up,
    "vol_down": Key.media_volume_down,
    "vol_mute": Key.media_volume_mute,
    # VK_MEDIA_STOP = 0xB2
    "stop": KeyCode.from_vk(0xB2),
}


# parse single key token
def _resolve_key(token: str) -> Any:
    t = token.strip().lower()
    if t in KEY_MAP:
        return KEY_MAP[t]
    if len(t) == 1:
        return KeyCode.from_char(t)
    raise ValueError(f"Unknown key: {token}")


# send kb shortcut sync
def _exec_hotkey_sync(payload: Dict[str, Any]) -> Dict[str, Any]:
    raw = str(payload.get("keys", "")).strip()
    if not raw:
        return {"ok": False, "msg": "Missing hotkey"}

    # handle win+l via win32 lock api
    norm = "+".join(p.strip().lower() for p in raw.split("+") if p.strip())
    if sys.platform == "win32" and norm in ("win+l", "cmd+l"):
        ctypes.windll.user32.LockWorkStation()
        return {"ok": True, "msg": "PC locked"}

    tokens = [p.strip() for p in raw.split("+") if p.strip()]
    keys = [_resolve_key(tok) for tok in tokens]
    pressed: List[Any] = []
    try:
        for k in keys:
            _kb.press(k)
            pressed.append(k)
        time.sleep(0.02)
    finally:
        for k in reversed(pressed):
            try:
                _kb.release(k)
            except Exception:
                pass
    return {"ok": True, "msg": f"Hotkey {raw}"}


# launch app, url, or script sync
def _exec_app_sync(payload: Dict[str, Any]) -> Dict[str, Any]:
    target = str(payload.get("target", "")).strip()
    if not target:
        return {"ok": False, "msg": "Missing target"}

    args = payload.get("args", [])
    if not isinstance(args, list):
        args = [str(args)]
    cwd = payload.get("cwd") or None

    low = target.lower()
    is_uri = "://" in low or low.startswith("ms-") or low.startswith("mailto:")

    # open uri via cmd start
    if is_uri:
        subprocess.Popen(
            ["cmd", "/c", "start", "", target],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=NO_WIN,
        )
        return {"ok": True, "msg": f"Opened {target}"}

    exp_target = os.path.expandvars(os.path.expanduser(target))

    # run ps1 script
    if low.endswith(".ps1"):
        subprocess.Popen(
            [
                "powershell.exe",
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                exp_target,
                *[str(a) for a in args],
            ],
            cwd=cwd,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=NO_WIN,
        )
        return {"ok": True, "msg": f"Ran {target}"}

    # run bat or cmd script
    if low.endswith((".bat", ".cmd")):
        subprocess.Popen(
            ["cmd", "/c", exp_target, *[str(a) for a in args]],
            cwd=cwd,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=NO_WIN,
        )
        return {"ok": True, "msg": f"Ran {target}"}

    # spawn exe directly, fallback to cmd start for win app aliases
    try:
        subprocess.Popen(
            [exp_target, *[str(a) for a in args]],
            cwd=cwd,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    except OSError:
        subprocess.Popen(
            ["cmd", "/c", "start", "", exp_target, *[str(a) for a in args]],
            cwd=cwd,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=NO_WIN,
        )
    return {"ok": True, "msg": f"Launched {target}"}


# send media or vol key sync
def _exec_media_sync(payload: Dict[str, Any]) -> Dict[str, Any]:
    act = str(payload.get("action", "")).strip().lower()
    key = MEDIA_MAP.get(act)
    if key is None:
        return {"ok": False, "msg": f"Unknown media action: {act}"}

    steps = int(payload.get("steps", 1) or 1)
    steps = max(1, min(steps, 25))
    for _ in range(steps):
        _kb.press(key)
        _kb.release(key)
        if steps > 1:
            time.sleep(0.015)
    return {"ok": True, "msg": f"Media {act}"}


# resolve pycaw mic volume endpoints
def _get_mic_endpoints() -> List[Any]:
    from comtypes import CLSCTX_ALL
    from pycaw.pycaw import AudioUtilities, EDataFlow, ERole, IAudioEndpointVolume

    endpoints: List[Any] = []
    enum = AudioUtilities.GetDeviceEnumerator()
    seen_ids = set()

    # cover console & comms default mics
    for role in (ERole.eConsole.value, ERole.eCommunications.value):
        try:
            dev = enum.GetDefaultAudioEndpoint(EDataFlow.eCapture.value, role)
            if not dev:
                continue
            dev_id = dev.GetId()
            if dev_id in seen_ids:
                continue
            seen_ids.add(dev_id)
            iface = dev.Activate(IAudioEndpointVolume._iid_, CLSCTX_ALL, None)
            vol = iface.QueryInterface(IAudioEndpointVolume)
            endpoints.append(vol)
        except Exception:
            continue

    # fallback for newer pycaw wrapper if enumerator empty
    if not endpoints and hasattr(AudioUtilities, "GetMicrophone"):
        mic = AudioUtilities.GetMicrophone()
        if mic is not None:
            if hasattr(mic, "EndpointVolume"):
                endpoints.append(mic.EndpointVolume)
            elif hasattr(mic, "Activate"):
                iface = mic.Activate(IAudioEndpointVolume._iid_, CLSCTX_ALL, None)
                endpoints.append(iface.QueryInterface(IAudioEndpointVolume))
    return endpoints


# read current win mic mute state
def get_mic_muted_sync() -> Optional[bool]:
    if sys.platform != "win32":
        return None
    import comtypes

    comtypes.CoInitialize()
    eps: List[Any] = []
    try:
        eps = _get_mic_endpoints()
        if not eps:
            return None
        return bool(eps[0].GetMute())
    except Exception:
        return None
    finally:
        # free com refs before uninit
        eps.clear()
        try:
            comtypes.CoUninitialize()
        except Exception:
            pass


# toggle win default mic mute state
def _exec_mic_toggle_sync() -> Dict[str, Any]:
    if sys.platform != "win32":
        return {"ok": False, "msg": "Mic toggle requires Windows"}
    import comtypes

    comtypes.CoInitialize()
    eps: List[Any] = []
    try:
        eps = _get_mic_endpoints()
        if not eps:
            return {"ok": False, "msg": "No active microphone found"}
        cur_muted = bool(eps[0].GetMute())
        new_muted = not cur_muted
        for i in range(len(eps)):
            try:
                eps[i].SetMute(1 if new_muted else 0, None)
            except Exception:
                pass
        return {
            "ok": True,
            "mic_muted": new_muted,
            "msg": "Mic muted" if new_muted else "Mic live",
        }
    except Exception as exc:
        return {"ok": False, "msg": f"Mic error: {exc}"}
    finally:
        # free com refs before uninit
        eps.clear()
        try:
            comtypes.CoUninitialize()
        except Exception:
            pass


# list active win audio render devices
def list_audio_outputs_sync() -> List[Dict[str, str]]:
    if sys.platform != "win32":
        return []
    import comtypes
    from pycaw.pycaw import AudioUtilities, EDataFlow

    comtypes.CoInitialize()
    all_devs: List[Any] = []
    cur_sp = None
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            all_devs = AudioUtilities.GetAllDevices(
                data_flow=EDataFlow.eRender.value, device_state=1
            )
            cur_sp = AudioUtilities.GetSpeakers()

        cur_id = getattr(cur_sp, "id", None) if cur_sp else None
        out: List[Dict[str, str]] = []
        for dev in all_devs:
            fname = str(getattr(dev, "FriendlyName", "") or "").strip()
            if not fname:
                continue
            out.append(
                {
                    "id": str(getattr(dev, "id", "")),
                    "name": fname,
                    "is_default": getattr(dev, "id", None) == cur_id,
                }
            )
        return out
    except Exception:
        return []
    finally:
        all_devs.clear()
        cur_sp = None
        try:
            comtypes.CoUninitialize()
        except Exception:
            pass


# read current default win audio output name
def get_audio_out_sync() -> Optional[str]:
    if sys.platform != "win32":
        return None
    import comtypes
    from pycaw.pycaw import AudioUtilities

    comtypes.CoInitialize()
    sp = None
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            sp = AudioUtilities.GetSpeakers()
        if not sp:
            return None
        return str(sp.FriendlyName or "")
    except Exception:
        return None
    finally:
        sp = None
        try:
            comtypes.CoUninitialize()
        except Exception:
            pass


# swap default win audio output among configured devices
def _exec_audio_swap_sync(payload: Dict[str, Any]) -> Dict[str, Any]:
    if sys.platform != "win32":
        return {"ok": False, "msg": "Audio swap requires Windows"}
    import comtypes
    from pycaw.pycaw import AudioUtilities, EDataFlow, ERole

    raw_devs = payload.get("devices", [])
    if not isinstance(raw_devs, list) or len(raw_devs) < 2:
        return {"ok": False, "msg": "Need at least 2 audio devices"}

    patterns: List[str] = []
    for item in raw_devs:
        if isinstance(item, dict):
            m = str(item.get("match", "")).strip()
        else:
            m = str(item).strip()
        if m:
            patterns.append(m)

    if len(patterns) < 2:
        return {"ok": False, "msg": "Invalid device match list"}

    comtypes.CoInitialize()
    all_devs: List[Any] = []
    cur_sp = None
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            all_devs = AudioUtilities.GetAllDevices(
                data_flow=EDataFlow.eRender.value, device_state=1
            )
            cur_sp = AudioUtilities.GetSpeakers()

        cur_id = getattr(cur_sp, "id", None) if cur_sp else None

        # resolve configured match patterns to active render endpoints
        matched = []
        for pat in patterns:
            low = pat.lower()
            for dev in all_devs:
                fname = str(getattr(dev, "FriendlyName", "") or "")
                if low in fname.lower():
                    matched.append((dev.id, fname))
                    break

        if not matched:
            return {"ok": False, "msg": "No configured audio devices active"}

        # pick next device after current default
        cur_idx = -1
        for i, (did, _) in enumerate(matched):
            if did == cur_id:
                cur_idx = i
                break

        next_idx = (cur_idx + 1) % len(matched)
        target_id, target_name = matched[next_idx]

        AudioUtilities.SetDefaultDevice(
            target_id,
            roles=[ERole.eConsole, ERole.eMultimedia, ERole.eCommunications],
        )
        return {
            "ok": True,
            "audio_out": target_name,
            "msg": f"Audio: {target_name}",
        }
    except Exception as exc:
        return {"ok": False, "msg": f"Audio swap error: {exc}"}
    finally:
        # free com refs before uninit
        all_devs.clear()
        cur_sp = None
        try:
            comtypes.CoUninitialize()
        except Exception:
            pass


# read mute states for configured app processes
def get_app_mutes_sync(processes: List[str]) -> Dict[str, Optional[bool]]:
    if sys.platform != "win32" or not processes:
        return {}
    import comtypes
    from pycaw.pycaw import AudioUtilities

    result: Dict[str, Optional[bool]] = {p: None for p in processes}
    comtypes.CoInitialize()
    sessions: List[Any] = []
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            sessions = AudioUtilities.GetAllSessions()

        for proc_key in processes:
            low = proc_key.lower()
            matched_mutes: List[bool] = []
            for s in sessions:
                try:
                    p = s.Process
                    if not p:
                        continue
                    if low in str(p.name() or "").lower():
                        matched_mutes.append(bool(s.SimpleAudioVolume.GetMute()))
                except Exception:
                    continue
            if matched_mutes:
                result[proc_key] = all(matched_mutes)
        return result
    except Exception:
        return result
    finally:
        # free com refs before uninit
        sessions.clear()
        try:
            comtypes.CoUninitialize()
        except Exception:
            pass


# toggle mute for specific win app in volume mixer
def _exec_app_mute_sync(payload: Dict[str, Any]) -> Dict[str, Any]:
    if sys.platform != "win32":
        return {"ok": False, "msg": "App mute requires Windows"}
    import comtypes
    from pycaw.pycaw import AudioUtilities

    proc = str(payload.get("process", "")).strip()
    if not proc:
        return {"ok": False, "msg": "Missing process name"}

    comtypes.CoInitialize()
    sessions: List[Any] = []
    matched: List[Any] = []
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            sessions = AudioUtilities.GetAllSessions()

        low = proc.lower()
        for s in sessions:
            try:
                p = s.Process
                if p and low in str(p.name() or "").lower():
                    matched.append(s)
            except Exception:
                continue

        if not matched:
            return {"ok": False, "msg": f"{proc} not active in audio mixer"}

        cur_muted = all(bool(s.SimpleAudioVolume.GetMute()) for s in matched)
        new_muted = not cur_muted
        for s in matched:
            try:
                s.SimpleAudioVolume.SetMute(1 if new_muted else 0, None)
            except Exception:
                pass
        return {
            "ok": True,
            "app_mute": {"process": proc, "muted": new_muted},
            "msg": f"{proc} muted" if new_muted else f"{proc} unmuted",
        }
    except Exception as exc:
        return {"ok": False, "msg": f"App mute error: {exc}"}
    finally:
        # free com refs before uninit
        matched.clear()
        sessions.clear()
        try:
            comtypes.CoUninitialize()
        except Exception:
            pass


# dispatch action async
async def execute_action(
    btn_type: str,
    payload: Dict[str, Any],
    on_mic_change: Optional[Callable[[bool], Coroutine[Any, Any, None]]] = None,
    on_audio_change: Optional[Callable[[str], Coroutine[Any, Any, None]]] = None,
    on_app_mute_change: Optional[
        Callable[[str, bool], Coroutine[Any, Any, None]]
    ] = None,
) -> Dict[str, Any]:
    btype = (btn_type or "").strip().lower()
    data = payload if isinstance(payload, dict) else {}

    try:
        if btype == "hotkey":
            return await asyncio.to_thread(_exec_hotkey_sync, data)

        if btype == "app":
            return await asyncio.to_thread(_exec_app_sync, data)

        if btype in ("media", "volume"):
            return await asyncio.to_thread(_exec_media_sync, data)

        if btype == "mic_toggle":
            res = await asyncio.to_thread(_exec_mic_toggle_sync)
            if res.get("ok") and "mic_muted" in res and on_mic_change:
                await on_mic_change(bool(res["mic_muted"]))
            return res

        if btype == "audio_swap":
            res = await asyncio.to_thread(_exec_audio_swap_sync, data)
            if res.get("ok") and "audio_out" in res and on_audio_change:
                await on_audio_change(str(res["audio_out"]))
            return res

        if btype == "app_mute":
            res = await asyncio.to_thread(_exec_app_mute_sync, data)
            am = res.get("app_mute")
            if res.get("ok") and isinstance(am, dict) and on_app_mute_change:
                await on_app_mute_change(str(am["process"]), bool(am["muted"]))
            return res

        if btype == "multi":
            steps = data.get("steps", [])
            if not isinstance(steps, list) or not steps:
                return {"ok": False, "msg": "Empty multi steps"}
            for step in steps:
                if not isinstance(step, dict):
                    continue
                st_type = str(step.get("type", "")).strip().lower()
                if not st_type or st_type == "multi":
                    continue
                st_payload = step.get("payload", {})
                await execute_action(
                    st_type,
                    st_payload,
                    on_mic_change,
                    on_audio_change,
                    on_app_mute_change,
                )
                delay_ms = float(step.get("delay_ms", 0) or 0)
                if delay_ms > 0:
                    await asyncio.sleep(min(delay_ms, 5000.0) / 1000.0)
            return {"ok": True, "msg": f"Ran {len(steps)} steps"}

        if btype == "telemetry":
            return {"ok": True, "msg": "Read-only tile"}

        return {"ok": False, "msg": f"Unsupported action: {btype}"}
    except Exception as exc:
        return {"ok": False, "msg": str(exc)}
