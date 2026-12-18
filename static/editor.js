(() => {
  "use strict";

  // presets for colors, emojis & win hotkeys
  const COLOR_SWATCHES = [
    "#38bdf8", "#818cf8", "#a855f7", "#ec4899", "#ef4444",
    "#f97316", "#f59e0b", "#22c55e", "#14b8a6", "#64748b",
  ];

  const EMOJI_PRESETS = [
    "🎙️", "🎧", "🔊", "🔉", "🔇", "⏯️", "⏮️", "⏭️", "✂️",
    "🖥️", "📊", "📁", "⌨️", "🌐", "🧮", "📋", "📥", "↩️",
    "🚀", "⚡", "🧠", "🎮", "🌡️", "🔒", "😎", "🗂️", "⚙️",
  ];

  const HOTKEY_PRESETS = [
    "win+shift+s", "win+d", "win+e", "win+l",
    "win+tab", "win+.", "ctrl+shift+esc", "alt+f4",
  ];

  // editor state
  let config = { grid: { cols: 5, rows: 3 }, pages: [] };
  let activePageIdx = 0;
  let selectedSlot = null;
  let isDirty = false;
  let dragSlot = null;
  let recordingHotkey = false;
  let winAudioDevices = [];
  let toastTimer = null;

  // dom refs
  const saveStateEl = document.getElementById("save-state");
  const inpCols = document.getElementById("inp-cols");
  const inpRows = document.getElementById("inp-rows");
  const btnImport = document.getElementById("btn-import");
  const btnExport = document.getElementById("btn-export");
  const fileImport = document.getElementById("file-import");
  const btnSave = document.getElementById("btn-save");
  const pageTabsEl = document.getElementById("page-tabs");
  const previewPageName = document.getElementById("preview-page-name");
  const deckGrid = document.getElementById("deck-grid");
  const inspEmpty = document.getElementById("insp-empty");
  const inspForm = document.getElementById("insp-form");
  const fLabel = document.getElementById("f-label");
  const fColor = document.getElementById("f-color");
  const fIcon = document.getElementById("f-icon");
  const fType = document.getElementById("f-type");
  const payloadBox = document.getElementById("payload-box");
  const toastEl = document.getElementById("toast");

  // toast helper
  function showToast(msg, ms = 2600) {
    toastEl.textContent = msg;
    toastEl.classList.add("is-visible");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("is-visible"), ms);
  }

  // mark unsaved state
  function setDirty(dirty) {
    isDirty = dirty;
    saveStateEl.textContent = dirty ? "● Unsaved changes" : "✓ Saved";
    saveStateEl.classList.toggle("is-dirty", dirty);
    saveStateEl.classList.toggle("is-saved", !dirty);
  }

  // gen unique btn id
  function genId(prefix = "btn") {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  }

  // get active page safely
  function getActivePage() {
    if (!config.pages.length) {
      config.pages.push({ id: "main", title: "Main", buttons: [] });
      activePageIdx = 0;
    }
    if (activePageIdx >= config.pages.length) activePageIdx = config.pages.length - 1;
    if (activePageIdx < 0) activePageIdx = 0;
    return config.pages[activePageIdx];
  }

  // ensure buttons array covers grid slots
  function padSlots(page) {
    const total = (config.grid.cols || 5) * (config.grid.rows || 3);
    if (!Array.isArray(page.buttons)) page.buttons = [];
    while (page.buttons.length < total) page.buttons.push(null);
  }

  // set emoji or inline svg safely
  function setIconContent(el, iconStr) {
    const raw = (iconStr || "").trim();
    if (raw.startsWith("<svg") && raw.endsWith("</svg>")) {
      el.innerHTML = raw;
    } else {
      el.textContent = raw || "⬜";
    }
  }

  // default payload for each action type
  function defaultPayloadFor(type) {
    if (type === "hotkey") return { keys: "ctrl+c" };
    if (type === "app") return { target: "notepad.exe" };
    if (type === "media") return { action: "play_pause" };
    if (type === "volume") return { action: "vol_up", steps: 2 };
    if (type === "mic_toggle") return {};
    if (type === "app_mute") return { process: "Discord.exe" };
    if (type === "audio_swap") return { devices: [] };
    if (type === "telemetry") return { metric: "cpu" };
    if (type === "multi") return { steps: [{ type: "hotkey", payload: { keys: "win+d" }, delay_ms: 150 }] };
    return {};
  }

  // fetch initial config & win audio devices
  async function loadAll() {
    try {
      const res = await fetch("/api/config", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      config = await res.json();
      if (!config.grid) config.grid = { cols: 5, rows: 3 };
      if (!Array.isArray(config.pages)) config.pages = [];
      inpCols.value = String(config.grid.cols || 5);
      inpRows.value = String(config.grid.rows || 3);
      setDirty(false);
      renderAll();
    } catch (err) {
      showToast(`Load failed: ${err.message}`, 4000);
    }
    loadWinAudioDevices();
  }

  async function loadWinAudioDevices() {
    try {
      const res = await fetch("/api/audio-devices", { cache: "no-store" });
      if (res.ok) {
        const data = await res.json();
        winAudioDevices = Array.isArray(data.devices) ? data.devices : [];
      }
    } catch (_) {}
  }

  // save config to pc & push live update to phones
  async function saveConfig() {
    // trim trailing nulls per page for clean json
    const clean = JSON.parse(JSON.stringify(config));
    const total = (clean.grid.cols || 5) * (clean.grid.rows || 3);
    clean.pages.forEach((p) => {
      if (!Array.isArray(p.buttons)) p.buttons = [];
      p.buttons = p.buttons.slice(0, total);
      while (p.buttons.length && p.buttons[p.buttons.length - 1] === null) {
        p.buttons.pop();
      }
    });

    try {
      const res = await fetch("/api/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(clean),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || `HTTP ${res.status}`);
      }
      setDirty(false);
      showToast("Saved & synced to connected phones!");
    } catch (err) {
      showToast(`Save failed: ${err.message}`, 4000);
    }
  }

  // render tabs, grid & inspector
  function renderAll() {
    const cols = Math.max(2, Math.min(8, Number(config.grid.cols) || 5));
    const rows = Math.max(2, Math.min(6, Number(config.grid.rows) || 3));
    document.documentElement.style.setProperty("--cols", String(cols));
    document.documentElement.style.setProperty("--rows", String(rows));
    renderPageTabs();
    renderGrid();
    renderInspector();
  }

  function renderPageTabs() {
    pageTabsEl.innerHTML = "";
    const active = getActivePage();
    previewPageName.textContent = active.title || active.id;

    config.pages.forEach((p, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tab-btn" + (idx === activePageIdx ? " is-active" : "");
      btn.textContent = p.title || p.id;
      btn.addEventListener("click", () => {
        activePageIdx = idx;
        selectedSlot = null;
        renderAll();
      });
      btn.addEventListener("dblclick", () => renameCurrentPage());
      pageTabsEl.appendChild(btn);
    });
  }

  // render wysiwyg deck grid with drag-and-drop
  function renderGrid() {
    deckGrid.innerHTML = "";
    const page = getActivePage();
    padSlots(page);
    const total = (config.grid.cols || 5) * (config.grid.rows || 3);

    for (let i = 0; i < total; i++) {
      const btnCfg = page.buttons[i];
      if (!btnCfg) {
        const empty = document.createElement("button");
        empty.type = "button";
        empty.className = "tile-empty";
        empty.textContent = "+";
        empty.title = "Add button here";
        empty.addEventListener("click", () => addButtonAt(i));
        wireDropZone(empty, i);
        deckGrid.appendChild(empty);
        continue;
      }

      const tile = document.createElement("div");
      tile.className = "tile" + (selectedSlot === i ? " is-selected" : "");
      tile.draggable = true;
      if (btnCfg.color) tile.style.setProperty("--accent", btnCfg.color);

      const tpill = document.createElement("span");
      tpill.className = "tile-type";
      tpill.textContent = (btnCfg.type || "").replace("_", " ");

      const icon = document.createElement("div");
      icon.className = "tile-icon";
      setIconContent(icon, btnCfg.icon);

      const lbl = document.createElement("div");
      lbl.className = "tile-label";
      lbl.textContent = btnCfg.label || btnCfg.id;

      tile.appendChild(tpill);
      tile.appendChild(icon);
      tile.appendChild(lbl);

      tile.addEventListener("click", () => {
        selectedSlot = i;
        renderGrid();
        renderInspector();
      });

      tile.addEventListener("dragstart", (e) => {
        dragSlot = i;
        tile.classList.add("is-dragging");
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", String(i));
      });
      tile.addEventListener("dragend", () => {
        dragSlot = null;
        tile.classList.remove("is-dragging");
      });

      wireDropZone(tile, i);
      deckGrid.appendChild(tile);
    }
  }

  function wireDropZone(el, targetIdx) {
    el.addEventListener("dragover", (e) => {
      if (dragSlot === null || dragSlot === targetIdx) return;
      e.preventDefault();
      el.classList.add("is-drop-over");
    });
    el.addEventListener("dragleave", () => el.classList.remove("is-drop-over"));
    el.addEventListener("drop", (e) => {
      e.preventDefault();
      el.classList.remove("is-drop-over");
      if (dragSlot === null || dragSlot === targetIdx) return;
      const page = getActivePage();
      padSlots(page);
      const tmp = page.buttons[targetIdx];
      page.buttons[targetIdx] = page.buttons[dragSlot];
      page.buttons[dragSlot] = tmp;
      selectedSlot = targetIdx;
      setDirty(true);
      renderGrid();
      renderInspector();
    });
  }

  function addButtonAt(slotIdx) {
    const page = getActivePage();
    padSlots(page);
    page.buttons[slotIdx] = {
      id: genId("btn"),
      label: "New Macro",
      icon: "⚡",
      color: "#38bdf8",
      type: "hotkey",
      payload: { keys: "ctrl+c" },
    };
    selectedSlot = slotIdx;
    setDirty(true);
    renderGrid();
    renderInspector();
    fLabel.focus();
  }

  // render right inspector for selected button
  function renderInspector() {
    recordingHotkey = false;
    const page = getActivePage();
    const btn = selectedSlot !== null ? page.buttons[selectedSlot] : null;
    if (!btn) {
      inspEmpty.hidden = false;
      inspForm.hidden = true;
      return;
    }

    inspEmpty.hidden = true;
    inspForm.hidden = false;
    fLabel.value = btn.label || "";
    fColor.value = /^#[0-9a-f]{6}$/i.test(btn.color || "") ? btn.color : "#38bdf8";
    fIcon.value = btn.icon || "";
    fType.value = btn.type || "hotkey";

    renderPayloadEditor(btn);
  }

  // build type-specific payload ui
  function renderPayloadEditor(btn) {
    payloadBox.innerHTML = "";
    if (!btn.payload || typeof btn.payload !== "object") btn.payload = {};
    const type = btn.type;

    if (type === "hotkey") {
      const row = document.createElement("div");
      row.className = "field-row";

      const fld = document.createElement("label");
      fld.className = "field flex-1";
      fld.innerHTML = "<span>Shortcut Keys</span>";
      const inp = document.createElement("input");
      inp.type = "text";
      inp.value = btn.payload.keys || "";
      inp.placeholder = "e.g. ctrl+shift+s";
      inp.addEventListener("input", () => {
        btn.payload.keys = inp.value;
        setDirty(true);
      });
      fld.appendChild(inp);

      const recBtn = document.createElement("button");
      recBtn.type = "button";
      recBtn.className = "btn btn-accent";
      recBtn.textContent = "⏺ Record";
      recBtn.addEventListener("click", () => {
        recordingHotkey = !recordingHotkey;
        recBtn.classList.toggle("btn-recording", recordingHotkey);
        recBtn.textContent = recordingHotkey ? "Press keys..." : "⏺ Record";
        if (recordingHotkey) {
          const onKey = (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            const key = normalizeKeyEvent(ev);
            if (!key) return;
            inp.value = key;
            btn.payload.keys = key;
            setDirty(true);
            recordingHotkey = false;
            recBtn.classList.remove("btn-recording");
            recBtn.textContent = "⏺ Record";
            window.removeEventListener("keydown", onKey, true);
          };
          window.addEventListener("keydown", onKey, true);
        }
      });

      row.appendChild(fld);
      row.appendChild(recBtn);
      payloadBox.appendChild(row);

      // quick win presets (since browser blocks win key)
      const note = document.createElement("div");
      note.className = "payload-note";
      note.textContent = "Quick Windows presets:";
      payloadBox.appendChild(note);

      const chips = document.createElement("div");
      chips.className = "chips";
      HOTKEY_PRESETS.forEach((hk) => {
        const c = document.createElement("button");
        c.type = "button";
        c.className = "chip";
        c.textContent = hk;
        c.addEventListener("click", () => {
          inp.value = hk;
          btn.payload.keys = hk;
          setDirty(true);
        });
        chips.appendChild(c);
      });
      payloadBox.appendChild(chips);
      return;
    }

    if (type === "app") {
      payloadBox.appendChild(
        makeTextField("Target (.exe, URL, URI, .bat, .ps1)", btn.payload.target || "", "e.g. wt.exe or https://github.com", (v) => {
          btn.payload.target = v;
          setDirty(true);
        })
      );
      const argsStr = Array.isArray(btn.payload.args) ? btn.payload.args.join(" ") : "";
      payloadBox.appendChild(
        makeTextField("Arguments (optional, space-separated)", argsStr, "--flag value", (v) => {
          btn.payload.args = v.trim() ? v.trim().split(/\s+/) : [];
          setDirty(true);
        })
      );
      payloadBox.appendChild(
        makeTextField("Working Directory (optional)", btn.payload.cwd || "", "C:\\Path\\To\\Folder", (v) => {
          if (v.trim()) btn.payload.cwd = v.trim();
          else delete btn.payload.cwd;
          setDirty(true);
        })
      );
      return;
    }

    if (type === "media" || type === "volume") {
      const opts = [
        ["play_pause", "Play / Pause"],
        ["next", "Next Track"],
        ["prev", "Previous Track"],
        ["stop", "Stop"],
        ["vol_up", "Volume Up"],
        ["vol_down", "Volume Down"],
        ["vol_mute", "Mute / Unmute Audio"],
      ];
      payloadBox.appendChild(
        makeSelectField("Media / Volume Action", opts, btn.payload.action || "play_pause", (v) => {
          btn.payload.action = v;
          setDirty(true);
        })
      );
      const stepsFld = document.createElement("label");
      stepsFld.className = "field";
      stepsFld.innerHTML = "<span>Repeat Steps (1–25)</span>";
      const stepsInp = document.createElement("input");
      stepsInp.type = "number";
      stepsInp.min = "1";
      stepsInp.max = "25";
      stepsInp.value = String(btn.payload.steps || 1);
      stepsInp.addEventListener("input", () => {
        btn.payload.steps = Math.max(1, Math.min(25, Number(stepsInp.value) || 1));
        setDirty(true);
      });
      stepsFld.appendChild(stepsInp);
      payloadBox.appendChild(stepsFld);
      return;
    }

    if (type === "mic_toggle") {
      const p = document.createElement("div");
      p.className = "payload-note";
      p.textContent = "Toggles the default Windows 11 microphone mute state and syncs live color (Red = Muted, Green = Live) to your phone automatically.";
      payloadBox.appendChild(p);
      return;
    }

    if (type === "app_mute") {
      const fld = makeTextField(
        "Process Name (Windows Volume Mixer)",
        btn.payload.process || "",
        "e.g. Discord.exe",
        (v) => {
          btn.payload.process = v.trim();
          setDirty(true);
        }
      );
      const inp = fld.querySelector("input");
      payloadBox.appendChild(fld);

      const note = document.createElement("div");
      note.className = "payload-note";
      note.textContent = "Mutes/unmutes only this app in Windows Volume Mixer (works in background). Quick presets:";
      payloadBox.appendChild(note);

      const chips = document.createElement("div");
      chips.className = "chips";
      ["Discord.exe", "Spotify.exe", "chrome.exe", "msedge.exe", "obs64.exe"].forEach((proc) => {
        const c = document.createElement("button");
        c.type = "button";
        c.className = "chip";
        c.textContent = proc;
        c.addEventListener("click", () => {
          inp.value = proc;
          btn.payload.process = proc;
          setDirty(true);
        });
        chips.appendChild(c);
      });
      payloadBox.appendChild(chips);
      return;
    }

    if (type === "telemetry") {
      const opts = [
        ["cpu", "CPU Usage %"],
        ["ram", "RAM Usage % + GB"],
        ["gpu", "GPU Load % + Temp °C (Combined)"],
        ["gpu_load", "GPU Load %"],
        ["gpu_temp", "GPU Temp °C"],
      ];
      payloadBox.appendChild(
        makeSelectField("Telemetry Metric", opts, btn.payload.metric || "cpu", (v) => {
          btn.payload.metric = v;
          setDirty(true);
        })
      );
      return;
    }

    if (type === "audio_swap") {
      if (!Array.isArray(btn.payload.devices)) btn.payload.devices = [];
      renderAudioSwapEditor(btn);
      return;
    }

    if (type === "multi") {
      if (!Array.isArray(btn.payload.steps)) btn.payload.steps = [];
      renderMultiEditor(btn);
    }
  }

  // audio_swap devices + real win device picker
  function renderAudioSwapEditor(btn) {
    const list = document.createElement("div");
    list.className = "sub-list";

    btn.payload.devices.forEach((dev, idx) => {
      if (typeof dev === "string") {
        btn.payload.devices[idx] = { match: dev, label: dev, badge: "OUT", icon: "🔊", color: "#14b8a6" };
        dev = btn.payload.devices[idx];
      }
      const card = document.createElement("div");
      card.className = "sub-card";

      const head = document.createElement("div");
      head.className = "sub-card-head";
      head.innerHTML = `<span>Device #${idx + 1}</span>`;
      const rm = document.createElement("button");
      rm.type = "button";
      rm.className = "btn btn-sm btn-danger";
      rm.textContent = "×";
      rm.addEventListener("click", () => {
        btn.payload.devices.splice(idx, 1);
        setDirty(true);
        renderPayloadEditor(btn);
      });
      head.appendChild(rm);
      card.appendChild(head);

      const mInp = document.createElement("input");
      mInp.placeholder = "Match name (e.g. EDIFIER M60)";
      mInp.value = dev.match || "";
      mInp.addEventListener("input", () => { dev.match = mInp.value; setDirty(true); });
      card.appendChild(mInp);

      const row = document.createElement("div");
      row.className = "field-row";
      const lInp = document.createElement("input");
      lInp.className = "flex-1";
      lInp.placeholder = "Label";
      lInp.value = dev.label || "";
      lInp.addEventListener("input", () => { dev.label = lInp.value; setDirty(true); });

      const bInp = document.createElement("input");
      bInp.style.width = "84px";
      bInp.placeholder = "Badge";
      bInp.value = dev.badge || "";
      bInp.addEventListener("input", () => { dev.badge = bInp.value; setDirty(true); });

      const iInp = document.createElement("input");
      iInp.style.width = "46px";
      iInp.placeholder = "🔊";
      iInp.value = dev.icon || "";
      iInp.addEventListener("input", () => { dev.icon = iInp.value; setDirty(true); });

      row.appendChild(lInp);
      row.appendChild(bInp);
      row.appendChild(iInp);
      card.appendChild(row);
      list.appendChild(card);
    });

    payloadBox.appendChild(list);

    const addManual = document.createElement("button");
    addManual.type = "button";
    addManual.className = "btn btn-sm btn-ghost";
    addManual.textContent = "+ Add Custom Device";
    addManual.addEventListener("click", () => {
      btn.payload.devices.push({ match: "", label: "", badge: "OUT", icon: "🔊", color: "#14b8a6" });
      setDirty(true);
      renderPayloadEditor(btn);
    });
    payloadBox.appendChild(addManual);

    // live windows audio output picker
    const pickHead = document.createElement("div");
    pickHead.className = "sub-card-head";
    pickHead.style.marginTop = "4px";
    pickHead.innerHTML = "<span>Detected Windows Audio Outputs</span>";
    const refBtn = document.createElement("button");
    refBtn.type = "button";
    refBtn.className = "chip";
    refBtn.textContent = "↻ Refresh";
    refBtn.addEventListener("click", async () => {
      await loadWinAudioDevices();
      renderPayloadEditor(btn);
    });
    pickHead.appendChild(refBtn);
    payloadBox.appendChild(pickHead);

    winAudioDevices.forEach((d) => {
      const item = document.createElement("div");
      item.className = "win-dev-item";
      const nm = document.createElement("span");
      nm.className = "win-dev-name";
      nm.title = d.name;
      nm.textContent = (d.is_default ? "★ " : "") + d.name;

      const add = document.createElement("button");
      add.type = "button";
      add.className = "chip";
      add.textContent = "+ Add";
      add.addEventListener("click", () => {
        const short = d.name.replace(/^Speakers\s*\((.+)\)$/i, "$1").trim();
        const isHeadset = /head|dongle|ear|buds|airpod/i.test(d.name);
        btn.payload.devices.push({
          match: short,
          label: short.slice(0, 14),
          badge: isHeadset ? "HEADSET" : "SPEAKER",
          icon: isHeadset ? "🎧" : "🔊",
          color: isHeadset ? "#14b8a6" : "#f59e0b",
        });
        setDirty(true);
        renderPayloadEditor(btn);
      });

      item.appendChild(nm);
      item.appendChild(add);
      payloadBox.appendChild(item);
    });
  }

  // multi-step macro builder
  function renderMultiEditor(btn) {
    const list = document.createElement("div");
    list.className = "sub-list";

    btn.payload.steps.forEach((st, idx) => {
      const card = document.createElement("div");
      card.className = "sub-card";

      const head = document.createElement("div");
      head.className = "sub-card-head";
      head.innerHTML = `<span>Step #${idx + 1}</span>`;
      const rm = document.createElement("button");
      rm.type = "button";
      rm.className = "btn btn-sm btn-danger";
      rm.textContent = "×";
      rm.addEventListener("click", () => {
        btn.payload.steps.splice(idx, 1);
        setDirty(true);
        renderPayloadEditor(btn);
      });
      head.appendChild(rm);
      card.appendChild(head);

      const row = document.createElement("div");
      row.className = "field-row";
      const sel = document.createElement("select");
      sel.className = "flex-1";
      [["hotkey", "Hotkey"], ["app", "App/URL"], ["media", "Media"], ["mic_toggle", "Mic Toggle"]].forEach(([v, t]) => {
        const o = document.createElement("option");
        o.value = v;
        o.textContent = t;
        if (st.type === v) o.selected = true;
        sel.appendChild(o);
      });
      sel.addEventListener("change", () => {
        st.type = sel.value;
        st.payload = defaultPayloadFor(st.type);
        setDirty(true);
        renderPayloadEditor(btn);
      });

      const dInp = document.createElement("input");
      dInp.type = "number";
      dInp.min = "0";
      dInp.max = "5000";
      dInp.style.width = "82px";
      dInp.title = "Delay after step (ms)";
      dInp.value = String(st.delay_ms || 0);
      dInp.addEventListener("input", () => {
        st.delay_ms = Math.max(0, Number(dInp.value) || 0);
        setDirty(true);
      });

      row.appendChild(sel);
      row.appendChild(dInp);
      card.appendChild(row);

      if (st.type === "hotkey") {
        const inp = document.createElement("input");
        inp.placeholder = "keys (e.g. win+d)";
        inp.value = st.payload?.keys || "";
        inp.addEventListener("input", () => { st.payload = { keys: inp.value }; setDirty(true); });
        card.appendChild(inp);
      } else if (st.type === "app") {
        if (!st.payload || typeof st.payload !== "object") st.payload = {};
        const inp = document.createElement("input");
        inp.placeholder = "target (e.g. notepad.exe)";
        inp.value = st.payload.target || "";
        inp.addEventListener("input", () => { st.payload.target = inp.value; setDirty(true); });
        card.appendChild(inp);

        const aInp = document.createElement("input");
        aInp.placeholder = "args (optional, space-separated)";
        aInp.value = Array.isArray(st.payload.args) ? st.payload.args.join(" ") : "";
        aInp.addEventListener("input", () => {
          const v = aInp.value.trim();
          if (v) st.payload.args = v.split(/\s+/);
          else delete st.payload.args;
          setDirty(true);
        });
        card.appendChild(aInp);
      } else if (st.type === "media") {
        const msel = document.createElement("select");
        ["play_pause", "next", "prev", "stop", "vol_up", "vol_down", "vol_mute"].forEach((a) => {
          const o = document.createElement("option");
          o.value = a;
          o.textContent = a;
          if (st.payload?.action === a) o.selected = true;
          msel.appendChild(o);
        });
        msel.addEventListener("change", () => { st.payload = { action: msel.value }; setDirty(true); });
        card.appendChild(msel);
      }

      list.appendChild(card);
    });

    payloadBox.appendChild(list);

    const addStep = document.createElement("button");
    addStep.type = "button";
    addStep.className = "btn btn-sm btn-accent";
    addStep.textContent = "+ Add Step";
    addStep.addEventListener("click", () => {
      btn.payload.steps.push({ type: "hotkey", payload: { keys: "win+d" }, delay_ms: 150 });
      setDirty(true);
      renderPayloadEditor(btn);
    });
    payloadBox.appendChild(addStep);
  }

  // convert KeyboardEvent to pynput hotkey str
  function normalizeKeyEvent(ev) {
    const mods = [];
    if (ev.ctrlKey) mods.push("ctrl");
    if (ev.shiftKey) mods.push("shift");
    if (ev.altKey) mods.push("alt");
    if (ev.metaKey) mods.push("win");

    const raw = ev.key;
    if (["Control", "Shift", "Alt", "Meta"].includes(raw)) return null;

    const map = {
      " ": "space", Escape: "esc", Enter: "enter", Tab: "tab",
      Backspace: "backspace", Delete: "delete", Insert: "insert",
      Home: "home", End: "end", PageUp: "pageup", PageDown: "pagedown",
      ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right",
    };
    const key = map[raw] || raw.toLowerCase();
    return [...mods, key].join("+");
  }

  function makeTextField(label, value, placeholder, onChange) {
    const fld = document.createElement("label");
    fld.className = "field";
    fld.innerHTML = `<span>${label}</span>`;
    const inp = document.createElement("input");
    inp.type = "text";
    inp.value = value;
    inp.placeholder = placeholder;
    inp.addEventListener("input", () => onChange(inp.value));
    fld.appendChild(inp);
    return fld;
  }

  function makeSelectField(label, options, value, onChange) {
    const fld = document.createElement("label");
    fld.className = "field";
    fld.innerHTML = `<span>${label}</span>`;
    const sel = document.createElement("select");
    options.forEach(([v, t]) => {
      const o = document.createElement("option");
      o.value = v;
      o.textContent = t;
      if (v === value) o.selected = true;
      sel.appendChild(o);
    });
    sel.addEventListener("change", () => onChange(sel.value));
    fld.appendChild(sel);
    return fld;
  }

  // init static color swatches & emoji picker
  const swatchEl = document.getElementById("color-swatches");
  COLOR_SWATCHES.forEach((hex) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "swatch";
    b.style.background = hex;
    b.title = hex;
    b.addEventListener("click", () => {
      const btn = getSelectedBtn();
      if (!btn) return;
      btn.color = hex;
      fColor.value = hex;
      setDirty(true);
      renderGrid();
    });
    swatchEl.appendChild(b);
  });

  const emojiEl = document.getElementById("emoji-picker");
  EMOJI_PRESETS.forEach((em) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "emoji-btn";
    b.textContent = em;
    b.addEventListener("click", () => {
      const btn = getSelectedBtn();
      if (!btn) return;
      btn.icon = em;
      fIcon.value = em;
      setDirty(true);
      renderGrid();
    });
    emojiEl.appendChild(b);
  });

  function getSelectedBtn() {
    if (selectedSlot === null) return null;
    return getActivePage().buttons[selectedSlot] || null;
  }

  // inspector field bindings
  fLabel.addEventListener("input", () => {
    const btn = getSelectedBtn();
    if (!btn) return;
    btn.label = fLabel.value;
    setDirty(true);
    renderGrid();
  });

  fColor.addEventListener("input", () => {
    const btn = getSelectedBtn();
    if (!btn) return;
    btn.color = fColor.value;
    setDirty(true);
    renderGrid();
  });

  fIcon.addEventListener("input", () => {
    const btn = getSelectedBtn();
    if (!btn) return;
    btn.icon = fIcon.value;
    setDirty(true);
    renderGrid();
  });

  fType.addEventListener("change", () => {
    const btn = getSelectedBtn();
    if (!btn) return;
    btn.type = fType.value;
    btn.payload = defaultPayloadFor(btn.type);
    setDirty(true);
    renderGrid();
    renderPayloadEditor(btn);
  });

  // test, duplicate, delete button
  document.getElementById("btn-test").addEventListener("click", async () => {
    const btn = getSelectedBtn();
    if (!btn) return;
    try {
      const res = await fetch("/api/test-action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: btn.type, payload: btn.payload }),
      });
      const data = await res.json();
      showToast(data.ok ? `✓ ${data.msg || "Executed"}` : `✗ ${data.msg || "Failed"}`);
    } catch (err) {
      showToast(`Test error: ${err.message}`);
    }
  });

  document.getElementById("btn-dup").addEventListener("click", () => {
    const btn = getSelectedBtn();
    if (!btn) return;
    const page = getActivePage();
    padSlots(page);
    const emptyIdx = page.buttons.findIndex((b) => !b);
    if (emptyIdx === -1) {
      showToast("No empty slot on this page");
      return;
    }
    const copy = JSON.parse(JSON.stringify(btn));
    copy.id = genId("btn");
    page.buttons[emptyIdx] = copy;
    selectedSlot = emptyIdx;
    setDirty(true);
    renderGrid();
    renderInspector();
  });

  document.getElementById("btn-del").addEventListener("click", () => {
    if (selectedSlot === null) return;
    const page = getActivePage();
    page.buttons[selectedSlot] = null;
    selectedSlot = null;
    setDirty(true);
    renderGrid();
    renderInspector();
  });

  // page management buttons
  function renameCurrentPage() {
    const page = getActivePage();
    const next = prompt("Page title:", page.title || page.id);
    if (next && next.trim()) {
      page.title = next.trim();
      setDirty(true);
      renderPageTabs();
    }
  }

  document.getElementById("btn-page-add").addEventListener("click", () => {
    const title = prompt("New page title:", `Page ${config.pages.length + 1}`);
    if (!title || !title.trim()) return;
    config.pages.push({ id: genId("page"), title: title.trim(), buttons: [] });
    activePageIdx = config.pages.length - 1;
    selectedSlot = null;
    setDirty(true);
    renderAll();
  });

  document.getElementById("btn-page-rename").addEventListener("click", renameCurrentPage);

  document.getElementById("btn-page-left").addEventListener("click", () => {
    if (activePageIdx <= 0) return;
    const tmp = config.pages[activePageIdx - 1];
    config.pages[activePageIdx - 1] = config.pages[activePageIdx];
    config.pages[activePageIdx] = tmp;
    activePageIdx -= 1;
    setDirty(true);
    renderPageTabs();
  });

  document.getElementById("btn-page-right").addEventListener("click", () => {
    if (activePageIdx >= config.pages.length - 1) return;
    const tmp = config.pages[activePageIdx + 1];
    config.pages[activePageIdx + 1] = config.pages[activePageIdx];
    config.pages[activePageIdx] = tmp;
    activePageIdx += 1;
    setDirty(true);
    renderPageTabs();
  });

  document.getElementById("btn-page-del").addEventListener("click", () => {
    if (config.pages.length <= 1) {
      showToast("Cannot delete the last page");
      return;
    }
    const page = getActivePage();
    if (!confirm(`Delete page "${page.title || page.id}"?`)) return;
    config.pages.splice(activePageIdx, 1);
    activePageIdx = Math.max(0, activePageIdx - 1);
    selectedSlot = null;
    setDirty(true);
    renderAll();
  });

  // grid cols x rows controls
  inpCols.addEventListener("change", () => {
    config.grid.cols = Math.max(2, Math.min(8, Number(inpCols.value) || 5));
    inpCols.value = String(config.grid.cols);
    setDirty(true);
    renderAll();
  });

  inpRows.addEventListener("change", () => {
    config.grid.rows = Math.max(2, Math.min(6, Number(inpRows.value) || 3));
    inpRows.value = String(config.grid.rows);
    setDirty(true);
    renderAll();
  });

  // export & import json
  btnExport.addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(config, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "streamdeck-config.json";
    a.click();
    URL.revokeObjectURL(a.href);
  });

  btnImport.addEventListener("click", () => fileImport.click());
  fileImport.addEventListener("change", async () => {
    const file = fileImport.files?.[0];
    fileImport.value = "";
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      if (!parsed || !Array.isArray(parsed.pages)) throw new Error("Missing 'pages' array");
      config = parsed;
      if (!config.grid) config.grid = { cols: 5, rows: 3 };
      inpCols.value = String(config.grid.cols || 5);
      inpRows.value = String(config.grid.rows || 3);
      activePageIdx = 0;
      selectedSlot = null;
      setDirty(true);
      renderAll();
      showToast("Imported! Click Save & Sync to apply.");
    } catch (err) {
      showToast(`Invalid JSON: ${err.message}`, 4000);
    }
  });

  // save button & ctrl+s shortcut
  btnSave.addEventListener("click", saveConfig);
  window.addEventListener("keydown", (e) => {
    if (!recordingHotkey && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      saveConfig();
    }
  });

  window.addEventListener("beforeunload", (e) => {
    if (isDirty) {
      e.preventDefault();
      e.returnValue = "";
    }
  });

  // boot editor
  loadAll();
})();
