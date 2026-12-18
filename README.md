# Web Stream Deck MVP (Windows 11 + Android 20:9 PWA)

Lightweight, low-latency local Wi-Fi Stream Deck controller for Windows 11 PCs, designed for 20:9 landscape Android smartphones (`2400x1080`) with zero heavy desktop GUI frameworks or frontend build steps.

---

## Features
- **Real-Time WebSocket Engine:** Instant button execution with haptic feedback (`15ms`), visual ACK confirmation, live connection status pill, and exponential-backoff auto-reconnect.
- **Config-Driven 5×3 Grid (`config.json`):** Multi-page landscape deck supporting emojis or inline SVG icons, custom accent colors, and 7 button types (`hotkey`, `app`, `media`, `volume`, `mic_toggle`, `telemetry`, `multi`).
- **Live Windows Mic Sync (`pycaw`):** Toggles the default Windows 11 microphone and pushes real-time mute status back to the phone (`Red = Muted`, `Green = Live`).
- **Live System Telemetry:** Pushes CPU %, RAM %, and NVIDIA GPU Load % / Temp °C every `1.5s` (degrades gracefully to `N/A` if `nvidia-smi` is absent; no Admin privileges needed).
- **Night-Mode Fullscreen PWA:** Deep-charcoal low-glare UI, zero `300ms` tap delay, Fullscreen toggle, Keep-Screen-Awake toggle, and automatic terminal ASCII QR code on startup.

---

## 1. Quick Setup (Windows 11 PC)

### Prerequisites
- **Python 3.10+** installed and added to `PATH`.
- PC and Android phone connected to the **same local Wi-Fi / LAN**.

### Option A — One-Click Launcher
Double-click **`start.bat`**.
- If `.venv` already exists, it activates it and starts the server immediately.
- If `.venv` does not exist yet, it creates `.venv` and installs `requirements.txt` automatically.

### Option B — Manual Setup (PowerShell)
```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
python server.py
```

When the server starts, it prints your PC's LAN URL (e.g. `http://192.168.1.181:8765`) and an **ASCII QR code** directly in the terminal. Scan the QR code with your Android phone to connect.

---

## 2. Allow Port 8765 in Windows Firewall

Run the following command once in **PowerShell (Run as Administrator)** so your phone can reach your PC over local Wi-Fi:

```powershell
New-NetFirewallRule -DisplayName "Web Stream Deck (TCP 8765)" -Direction Inbound -LocalPort 8765 -Protocol TCP -Action Allow -Profile Private
```

*(Note: Make sure your Wi-Fi network profile in Windows 11 Settings → Network & internet → Wi-Fi properties is set to **Private network**).*

To remove the rule later if needed:
```powershell
Remove-NetFirewallRule -DisplayName "Web Stream Deck (TCP 8765)"
```

---

## 3. Android Phone Setup (Fullscreen PWA & Wake Lock)

1. Scan the terminal QR code or open `http://<YOUR_PC_LAN_IP>:8765` in **Chrome for Android**.
2. Rotate your phone to **Landscape** and tap **FULL** in the top bar (or open Chrome's `⋮` menu → **Add to Home screen** for standalone full-screen launch).
3. **Optional — Enable Screen Wake Lock & Full PWA Install over LAN HTTP:**
   Chrome restricts `navigator.wakeLock` on plain `http://` LAN origins by default. To enable native Screen Wake Lock over local Wi-Fi without HTTPS certificates:
   1. Open `chrome://flags/#unsafely-treat-insecure-origin-as-secure` in Chrome on Android.
   2. Add your PC URL (e.g., `http://192.168.1.181:8765`), set the dropdown to **Enabled**, and tap **Relaunch**.

---

## 4. Customizing `config.json`

Edit `config.json` and refresh the phone browser (no server restart required).

| `type` | `payload` Example | Description |
| :--- | :--- | :--- |
| `hotkey` | `{ "keys": "win+shift+s" }` | Sends keyboard shortcuts (`ctrl`, `shift`, `alt`, `win`, `f1`–`f20`, letters, `win+l`). |
| `app` | `{ "target": "wt.exe", "args": [] }` | Launches `.exe`, `.bat`, `.ps1` scripts, URLs (`https://...`), or URIs (`ms-settings:sound`). |
| `media` | `{ "action": "play_pause" }` | Media keys: `play_pause`, `next`, `prev`, `stop`, `vol_up`, `vol_down`, `vol_mute`. |
| `volume` | `{ "action": "vol_up", "steps": 2 }` | Volume control with optional `steps` multiplier. |
| `mic_toggle` | `{}` | Toggles default Windows microphone mute and updates button live state. |
| `telemetry` | `{ "metric": "cpu" }` | Read-only live stats tile (`cpu`, `ram`, `gpu`, `gpu_load`, `gpu_temp`). |
| `multi` | `{ "steps": [ { "type": "...", "payload": {...}, "delay_ms": 150 } ] }` | Runs a sequence of actions with optional delays in milliseconds. |
