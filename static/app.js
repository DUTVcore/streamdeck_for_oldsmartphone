(() => {
  "use strict";

  // app state
  let config = { grid: { cols: 5, rows: 3 }, pages: [] };
  let activePageId = null;
  let ws = null;
  let backoffMs = 500;
  const MAX_BACKOFF_MS = 10000;
  let reconnectTimer = null;
  let pingTimer = null;
  let micMuted = null;
  let currentAudioOut = null;
  let appMuteStates = {};
  let latestTelemetry = null;
  let wakeLock = null;
  let wakeEnabled = false;
  let toastTimer = null;
  let hadConnected = false;

  // dom refs
  const connPill = document.getElementById("conn-pill");
  const connText = document.getElementById("conn-text");
  const pageTabs = document.getElementById("page-tabs");
  const deckGrid = document.getElementById("deck-grid");
  const btnWake = document.getElementById("btn-wake");
  const btnFs = document.getElementById("btn-fs");
  const toastEl = document.getElementById("toast");

  // block context menu on long touch
  window.addEventListener("contextmenu", (e) => e.preventDefault());

  // show brief toast msg
  function showToast(msg, durationMs = 3200) {
    toastEl.textContent = msg;
    toastEl.classList.add("is-visible");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.classList.remove("is-visible");
    }, durationMs);
  }

  // update topbar conn indicator
  function setConnState(online, label) {
    connPill.classList.toggle("is-online", online);
    connPill.classList.toggle("is-offline", !online);
    connText.textContent = label || (online ? "LIVE" : "OFFLINE");
  }

  // short haptic pulse
  function vibrateTap(ms = 15) {
    try {
      if (navigator.vibrate) navigator.vibrate(ms);
    } catch (_) {
      // ignore unsupported vibrate
    }
  }

  // fetch config json from backend
  async function fetchConfig() {
    try {
      const res = await fetch("/api/config", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      config = await res.json();
      if (config.error) showToast(`config.json error: ${config.error}`, 6000);
      const cols = Number(config?.grid?.cols) || 5;
      const rows = Number(config?.grid?.rows) || 3;
      document.documentElement.style.setProperty("--cols", String(cols));
      document.documentElement.style.setProperty("--rows", String(rows));

      if (!activePageId && config.pages?.length) {
        activePageId = config.pages[0].id;
      }
      // reset if page removed from cfg
      if (config.pages?.length && !config.pages.some((p) => p.id === activePageId)) {
        activePageId = config.pages[0].id;
      }
      renderTabs();
      renderActivePage();
    } catch (err) {
      showToast(`Config load failed: ${err.message}`);
    }
  }

  // render top page tabs
  function renderTabs() {
    pageTabs.innerHTML = "";
    const pages = config.pages || [];
    pages.forEach((p) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tab-btn" + (p.id === activePageId ? " is-active" : "");
      btn.textContent = p.title || p.id;
      btn.addEventListener("pointerdown", (e) => {
        if (e.button && e.button !== 0) return;
        if (activePageId === p.id) return;
        vibrateTap(10);
        activePageId = p.id;
        renderTabs();
        renderActivePage();
      });
      pageTabs.appendChild(btn);
    });
  }

  // set icon emoji or inline svg
  function setIconContent(el, iconStr) {
    const raw = (iconStr || "").trim();
    if (raw.startsWith("<svg") && raw.endsWith("</svg>")) {
      el.innerHTML = raw;
    } else {
      el.textContent = raw || "⬜";
    }
  }

  // render current page button grid
  function renderActivePage() {
    deckGrid.innerHTML = "";
    const pages = config.pages || [];
    const page = pages.find((p) => p.id === activePageId) || pages[0];
    if (!page) return;

    const cols = Number(config?.grid?.cols) || 5;
    const rows = Number(config?.grid?.rows) || 3;
    const totalSlots = cols * rows;
    const buttons = page.buttons || [];

    for (let i = 0; i < totalSlots; i++) {
      const btnCfg = buttons[i];
      if (!btnCfg) {
        const empty = document.createElement("div");
        empty.className = "tile-empty";
        deckGrid.appendChild(empty);
        continue;
      }

      if (btnCfg.type === "telemetry") {
        deckGrid.appendChild(createTelemetryTile(btnCfg));
      } else {
        deckGrid.appendChild(createActionTile(btnCfg));
      }
    }

    if (micMuted !== null) applyMicStateToDom(micMuted);
    if (currentAudioOut !== null) applyAudioOutToDom(currentAudioOut);
    applyAppMutesToDom(appMuteStates);
    if (latestTelemetry) applyTelemetryToDom(latestTelemetry);
  }

  // build read-only telemetry tile
  function createTelemetryTile(btnCfg) {
    const metric = (btnCfg?.payload?.metric || "cpu").toLowerCase();
    const tile = document.createElement("div");
    tile.className = "tile is-telemetry";
    tile.dataset.id = btnCfg.id;
    tile.dataset.metric = metric;
    if (btnCfg.color) tile.style.setProperty("--accent", btnCfg.color);

    const head = document.createElement("div");
    head.className = "tel-head";

    const title = document.createElement("span");
    title.className = "tel-title";
    title.textContent = btnCfg.label || metric.toUpperCase();

    const icon = document.createElement("span");
    icon.className = "tel-icon";
    setIconContent(icon, btnCfg.icon);

    head.appendChild(title);
    head.appendChild(icon);

    const val = document.createElement("div");
    val.className = "tel-val";
    val.textContent = "--";

    const sub = document.createElement("div");
    sub.className = "tel-sub";
    sub.textContent = "";

    const bar = document.createElement("div");
    bar.className = "tel-bar";
    const fill = document.createElement("div");
    fill.className = "tel-fill";
    bar.appendChild(fill);

    tile.appendChild(head);
    tile.appendChild(val);
    tile.appendChild(sub);
    tile.appendChild(bar);
    return tile;
  }

  // build interactive action tile
  function createActionTile(btnCfg) {
    const tile = document.createElement("button");
    tile.type = "button";
    tile.className = "tile";
    tile.dataset.id = btnCfg.id;
    tile.dataset.type = btnCfg.type || "";
    tile._cfg = btnCfg;
    if (btnCfg.color) tile.style.setProperty("--accent", btnCfg.color);

    if (btnCfg.type === "mic_toggle" || btnCfg.type === "audio_swap" || btnCfg.type === "app_mute") {
      const badge = document.createElement("span");
      badge.className = "tile-badge";
      badge.textContent = "...";
      tile.appendChild(badge);
    }

    const icon = document.createElement("div");
    icon.className = "tile-icon";
    setIconContent(icon, btnCfg.icon);

    const label = document.createElement("div");
    label.className = "tile-label";
    label.textContent = btnCfg.label || btnCfg.id;

    tile.appendChild(icon);
    tile.appendChild(label);

    // fire action immediately on pointerdown
    tile.addEventListener("pointerdown", (e) => {
      if (e.button && e.button !== 0) return;
      e.preventDefault();
      tile.classList.add("is-pressing");
      sendButtonAction(btnCfg.id, tile);
    });

    const clearPress = () => tile.classList.remove("is-pressing");
    tile.addEventListener("pointerup", clearPress);
    tile.addEventListener("pointercancel", clearPress);
    tile.addEventListener("pointerleave", clearPress);

    return tile;
  }

  // send btn act via ws
  function sendButtonAction(btnId, tileEl) {
    vibrateTap(15);
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      flashTileAck(tileEl, false);
      showToast("Disconnected from PC");
      return;
    }
    try {
      ws.send(JSON.stringify({ type: "action", id: btnId }));
    } catch (_) {
      flashTileAck(tileEl, false);
    }
  }

  // flash visual ack on tile
  function flashTileAck(tileEl, ok) {
    if (!tileEl) return;
    const cls = ok ? "ack-ok" : "ack-err";
    tileEl.classList.remove("ack-ok", "ack-err");
    void tileEl.offsetWidth;
    tileEl.classList.add(cls);
    setTimeout(() => tileEl.classList.remove(cls), 260);
  }

  // update mic_toggle tiles (red=muted, green=live)
  function applyMicStateToDom(muted) {
    micMuted = muted;
    const tiles = deckGrid.querySelectorAll('.tile[data-type="mic_toggle"]');
    tiles.forEach((tile) => {
      tile.classList.toggle("mic-muted", Boolean(muted));
      tile.classList.toggle("mic-live", !muted);
      const badge = tile.querySelector(".tile-badge");
      if (badge) badge.textContent = muted ? "MUTED" : "LIVE";
      const lbl = tile.querySelector(".tile-label");
      if (lbl) lbl.textContent = muted ? "Mic Muted" : "Mic Live";
    });
  }

  // update audio_swap tiles with active device
  function applyAudioOutToDom(name) {
    currentAudioOut = name;
    const low = String(name || "").toLowerCase();
    const tiles = deckGrid.querySelectorAll('.tile[data-type="audio_swap"]');
    tiles.forEach((tile) => {
      const cfg = tile._cfg || {};
      const devs = Array.isArray(cfg?.payload?.devices) ? cfg.payload.devices : [];
      const matched = devs.find((d) => {
        const m = typeof d === "string" ? d : d?.match;
        return m && low.includes(String(m).toLowerCase());
      });

      const iconEl = tile.querySelector(".tile-icon");
      const lblEl = tile.querySelector(".tile-label");
      const badgeEl = tile.querySelector(".tile-badge");

      if (matched && typeof matched === "object") {
        if (iconEl && matched.icon) setIconContent(iconEl, matched.icon);
        if (lblEl) lblEl.textContent = matched.label || matched.match;
        if (badgeEl) badgeEl.textContent = matched.badge || "ACTIVE";
        if (matched.color) tile.style.setProperty("--accent", matched.color);
      } else {
        if (iconEl && cfg.icon) setIconContent(iconEl, cfg.icon);
        if (lblEl) lblEl.textContent = name || cfg.label || "Audio Out";
        if (badgeEl) badgeEl.textContent = "OTHER";
        if (cfg.color) tile.style.setProperty("--accent", cfg.color);
      }
    });
  }

  // update app_mute tiles (red=muted, live/idle)
  function applyAppMutesToDom(states) {
    if (!states || typeof states !== "object") return;
    Object.assign(appMuteStates, states);
    const tiles = deckGrid.querySelectorAll('.tile[data-type="app_mute"]');
    tiles.forEach((tile) => {
      const proc = String(tile._cfg?.payload?.process || "").trim();
      if (!proc) return;
      const key = Object.keys(appMuteStates).find(
        (k) => k.toLowerCase() === proc.toLowerCase()
      );
      const val = key !== undefined ? appMuteStates[key] : undefined;
      const badge = tile.querySelector(".tile-badge");
      tile.classList.toggle("mic-muted", val === true);
      tile.classList.toggle("mic-live", val === false);
      if (badge) {
        badge.textContent = val === true ? "MUTED" : val === false ? "LIVE" : "IDLE";
      }
    });
  }

  // update read-only telemetry tiles
  function applyTelemetryToDom(data) {
    latestTelemetry = data;
    const tiles = deckGrid.querySelectorAll(".tile.is-telemetry");
    tiles.forEach((tile) => {
      const metric = tile.dataset.metric;
      const valEl = tile.querySelector(".tel-val");
      const subEl = tile.querySelector(".tel-sub");
      const fillEl = tile.querySelector(".tel-fill");
      let text = "N/A";
      let sub = "";
      let pct = 0;

      if (metric === "cpu") {
        const v = Number(data.cpu ?? 0);
        text = `${v.toFixed(0)}%`;
        sub = "Processor";
        pct = v;
      } else if (metric === "ram") {
        const v = Number(data.ram ?? 0);
        text = `${v.toFixed(0)}%`;
        sub = data.ram_detail || "Memory";
        pct = v;
      } else if (metric === "gpu") {
        if (data.gpu_load === "N/A" || data.gpu_load == null) {
          text = "N/A";
          sub = "Temp: N/A";
          pct = 0;
        } else {
          const load = Number(data.gpu_load);
          const temp = data.gpu_temp !== "N/A" ? `${data.gpu_temp}°C` : "N/A";
          text = `${load}%`;
          sub = `Temp: ${temp}`;
          pct = load;
        }
      } else if (metric === "gpu_load") {
        if (data.gpu_load === "N/A" || data.gpu_load == null) {
          text = "N/A";
          sub = "No NVIDIA GPU";
          pct = 0;
        } else {
          const load = Number(data.gpu_load);
          text = `${load}%`;
          sub = "Core Util";
          pct = load;
        }
      } else if (metric === "gpu_temp") {
        if (data.gpu_temp === "N/A" || data.gpu_temp == null) {
          text = "N/A";
          sub = "No Sensor";
          pct = 0;
        } else {
          const temp = Number(data.gpu_temp);
          text = `${temp}°C`;
          sub = temp >= 80 ? "High Temp" : "Thermal OK";
          pct = Math.min(100, Math.max(0, temp));
        }
      }

      if (valEl) valEl.textContent = text;
      if (subEl) subEl.textContent = sub;
      if (fillEl) {
        const clamped = Math.min(100, Math.max(0, pct));
        fillEl.style.width = `${clamped}%`;
        if (clamped >= 88) {
          fillEl.style.backgroundColor = "#ef4444";
        } else if (clamped >= 72) {
          fillEl.style.backgroundColor = "#f59e0b";
        } else {
          fillEl.style.backgroundColor = "";
        }
      }
    });
  }

  // init ws with exp backoff
  function connectWs() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${proto}//${location.host}/ws`;

    try {
      ws = new WebSocket(url);
    } catch (_) {
      scheduleReconnect();
      return;
    }

    ws.onopen = () => {
      const wasRetry = hadConnected;
      hadConnected = true;
      backoffMs = 500;
      setConnState(true, "LIVE");
      startPing();
      // reload cfg after server restart
      if (wasRetry) fetchConfig();
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        handleWsMessage(msg);
      } catch (_) {
        // ignore malformed frame
      }
    };

    ws.onerror = () => {
      // handled in onclose
    };

    ws.onclose = () => {
      stopPing();
      scheduleReconnect();
    };
  }

  // schedule exp backoff retry
  function scheduleReconnect() {
    if (reconnectTimer) return;
    const waitSec = (backoffMs / 1000).toFixed(backoffMs < 1000 ? 1 : 0);
    setConnState(false, `RETRY ${waitSec}s`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectWs();
    }, backoffMs);
    backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2);
  }

  // periodic ws keepalive
  function startPing() {
    stopPing();
    pingTimer = setInterval(() => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
        } catch (_) {}
      }
    }, 15000);
  }

  function stopPing() {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  }

  // route incoming ws msg
  function handleWsMessage(msg) {
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "init") {
      if (typeof msg.mic_muted === "boolean") applyMicStateToDom(msg.mic_muted);
      if (typeof msg.audio_out === "string") applyAudioOutToDom(msg.audio_out);
      if (msg.app_mutes) applyAppMutesToDom(msg.app_mutes);
      if (msg.telemetry) applyTelemetryToDom(msg.telemetry);
      return;
    }

    if (msg.type === "telemetry" && msg.data) {
      applyTelemetryToDom(msg.data);
      return;
    }

    if (msg.type === "mic_state" && typeof msg.muted === "boolean") {
      applyMicStateToDom(msg.muted);
      return;
    }

    if (msg.type === "audio_out" && typeof msg.name === "string") {
      applyAudioOutToDom(msg.name);
      return;
    }

    if (msg.type === "app_mutes" && msg.states) {
      applyAppMutesToDom(msg.states);
      return;
    }

    if (msg.type === "app_mute" && msg.process) {
      applyAppMutesToDom({ [msg.process]: Boolean(msg.muted) });
      return;
    }

    if (msg.type === "config_updated") {
      fetchConfig();
      showToast("Layout updated", 1800);
      return;
    }

    if (msg.type === "ack") {
      const tile = deckGrid.querySelector(`.tile[data-id="${CSS.escape(String(msg.id))}"]`);
      flashTileAck(tile, Boolean(msg.ok));
      if (typeof msg.mic_muted === "boolean") {
        applyMicStateToDom(msg.mic_muted);
      }
      if (typeof msg.audio_out === "string") {
        applyAudioOutToDom(msg.audio_out);
      }
      if (msg.app_mute && msg.app_mute.process) {
        applyAppMutesToDom({ [msg.app_mute.process]: Boolean(msg.app_mute.muted) });
      }
      if (!msg.ok && msg.msg) {
        showToast(msg.msg);
      }
    }
  }

  // toggle fullscreen mode
  async function toggleFullscreen() {
    vibrateTap(12);
    try {
      if (!document.fullscreenElement) {
        const root = document.documentElement;
        if (root.requestFullscreen) {
          await root.requestFullscreen();
        } else if (root.webkitRequestFullscreen) {
          root.webkitRequestFullscreen();
        }
        if (screen.orientation && screen.orientation.lock) {
          screen.orientation.lock("landscape").catch(() => {});
        }
      } else if (document.exitFullscreen) {
        await document.exitFullscreen();
      }
    } catch (err) {
      showToast(`Fullscreen unavailable: ${err.message}`);
    }
  }

  document.addEventListener("fullscreenchange", () => {
    btnFs.classList.toggle("is-active", Boolean(document.fullscreenElement));
  });

  // request screen wake lock with http fallback warning
  async function acquireWakeLock(silent = false) {
    if (!("wakeLock" in navigator) || !window.isSecureContext) {
      wakeEnabled = false;
      btnWake.classList.remove("is-active");
      if (!silent) {
        showToast(
          "Wake Lock blocked on LAN HTTP by browser. Use Android screen timeout or Chrome insecure-origin flag.",
          4800
        );
      }
      return;
    }

    try {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeEnabled = true;
      btnWake.classList.add("is-active");
      wakeLock.addEventListener("release", () => {
        if (!wakeEnabled) btnWake.classList.remove("is-active");
      });
      if (!silent) showToast("Keep-Screen-Awake ON", 1800);
    } catch (err) {
      wakeEnabled = false;
      btnWake.classList.remove("is-active");
      if (!silent) showToast(`Wake Lock failed: ${err.message}`);
    }
  }

  async function releaseWakeLock() {
    wakeEnabled = false;
    btnWake.classList.remove("is-active");
    if (wakeLock) {
      try {
        await wakeLock.release();
      } catch (_) {}
      wakeLock = null;
    }
    showToast("Keep-Screen-Awake OFF", 1600);
  }

  // use click: touch pointerdown gives no user activation
  btnWake.addEventListener("click", () => {
    vibrateTap(12);
    if (wakeEnabled) {
      releaseWakeLock();
    } else {
      acquireWakeLock(false);
    }
  });

  btnFs.addEventListener("click", () => {
    toggleFullscreen();
  });

  // re-acquire wake lock & reconnect ws on tab resume
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      if (wakeEnabled && (!wakeLock || wakeLock.released)) {
        acquireWakeLock(true);
      }
      if (!ws || ws.readyState === WebSocket.CLOSED) {
        backoffMs = 500;
        connectWs();
      }
    }
  });

  // boot app
  fetchConfig();
  connectWs();
})();
