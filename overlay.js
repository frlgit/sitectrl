(() => {
  if (window.__sitectrlHud) {
    window.__sitectrlHud.refresh();
    return;
  }

  const hostEl = document.createElement("div");
  hostEl.id = "__sitectrl_hud_root__";
  hostEl.style.cssText = "position:fixed;bottom:16px;right:16px;z-index:2147483647;margin:0;padding:0;border:0;background:transparent;";

  // Separate pointer-events:none layer so the remote cursor never affects HUD_BOUNDS or host clicks
  const cursorHostEl = document.createElement("div");
  cursorHostEl.id = "__sitectrl_remote_cursor__";
  cursorHostEl.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483646;margin:0;padding:0;border:0;background:transparent;overflow:hidden;";
  const cursorShadow = cursorHostEl.attachShadow({ mode: "closed" });
  cursorShadow.innerHTML = `
    <style>
      :host { all: initial; }
      .rc {
        position: fixed;
        top: 0;
        left: 0;
        display: none;
        align-items: flex-start;
        pointer-events: none;
        will-change: transform;
      }
      .rc.show { display: flex; }
      .rc.pressed svg { transform: scale(0.88); }
      .rc svg {
        filter: drop-shadow(0 2px 4px rgba(0, 0, 0, 0.45));
        transition: transform 0.08s ease;
      }
      .rc-tag {
        margin-left: 4px;
        margin-top: 14px;
        padding: 2px 7px;
        border-radius: 999px;
        background: #2563eb;
        color: #fff;
        font-family: system-ui, -apple-system, sans-serif;
        font-size: 11px;
        font-weight: 600;
        line-height: 1.3;
        white-space: nowrap;
        box-shadow: 0 2px 6px rgba(0, 0, 0, 0.35);
      }
    </style>
    <div class="rc" id="rc">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="#2563eb" stroke="#ffffff" stroke-width="2" stroke-linejoin="round">
        <path d="M4 2l16 10-7 2-4 7z"></path>
      </svg>
      <span class="rc-tag" id="rc-name">Viewer</span>
    </div>
  `;
  const rcEl = cursorShadow.getElementById("rc");
  const rcNameEl = cursorShadow.getElementById("rc-name");

  const shadow = hostEl.attachShadow({ mode: "closed" });
  shadow.innerHTML = `
    <style>
      :host { all: initial; }
      * { box-sizing: border-box; }
      .wrap {
        display: flex;
        flex-direction: column;
        align-items: flex-end;
        gap: 10px;
        font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        color: #f9fafb;
        user-select: none;
      }
      .card {
        width: 320px;
        background: rgba(17, 24, 39, 0.96);
        border: 1px solid rgba(255, 255, 255, 0.16);
        border-radius: 12px;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
        backdrop-filter: blur(10px);
        overflow: hidden;
        font-size: 13px;
        line-height: 1.4;
      }
      .card.hidden { display: none; }
      .header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 10px 12px;
        background: rgba(255, 255, 255, 0.05);
        border-bottom: 1px solid rgba(255, 255, 255, 0.1);
        cursor: grab;
      }
      .header:active { cursor: grabbing; }
      .title {
        font-weight: 700;
        font-size: 13px;
        display: flex;
        align-items: center;
        gap: 8px;
      }
      .hdr-btns { display: flex; gap: 4px; }
      .icon-mini {
        appearance: none;
        border: 0;
        background: transparent;
        color: #9ca3af;
        font-size: 16px;
        line-height: 1;
        width: 24px;
        height: 24px;
        border-radius: 6px;
        cursor: pointer;
        display: grid;
        place-items: center;
      }
      .icon-mini:hover { background: rgba(255, 255, 255, 0.12); color: #fff; }
      .body { padding: 12px; display: flex; flex-direction: column; gap: 10px; }
      .cred-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        background: rgba(255, 255, 255, 0.06);
        padding: 6px 8px;
        border-radius: 8px;
      }
      .cred-label { color: #9ca3af; font-size: 11px; text-transform: uppercase; letter-spacing: 0.4px; }
      .cred-val {
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 12px;
        color: #f9fafb;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        max-width: 175px;
        user-select: text;
      }
      .pin-val { font-size: 15px; font-weight: 700; letter-spacing: 1px; color: #93c5fd; }
      .copy-btn {
        appearance: none;
        border: 1px solid rgba(255, 255, 255, 0.2);
        background: rgba(255, 255, 255, 0.08);
        color: #f9fafb;
        border-radius: 6px;
        padding: 4px 8px;
        font-size: 11px;
        cursor: pointer;
        flex-shrink: 0;
      }
      .copy-btn:hover { background: rgba(255, 255, 255, 0.18); }
      .status {
        font-size: 12px;
        color: #d1d5db;
        padding: 4px 2px;
      }
      .status.error { color: #fca5a5; }
      .grant-btn {
        appearance: none;
        border: 1px solid #f59e0b;
        background: rgba(245, 158, 11, 0.2);
        color: #fde68a;
        border-radius: 8px;
        padding: 6px 10px;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        display: none;
      }
      .approval {
        background: rgba(245, 158, 11, 0.16);
        border: 1px solid rgba(245, 158, 11, 0.55);
        border-radius: 8px;
        padding: 8px 10px;
        display: none;
        flex-direction: column;
        gap: 8px;
      }
      .approval.show { display: flex; }
      .approval-text { font-size: 12px; color: #fde68a; }
      .approval-btns { display: flex; gap: 8px; }
      .checks {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding: 8px;
        background: rgba(255, 255, 255, 0.04);
        border-radius: 8px;
      }
      .chk {
        display: flex;
        align-items: center;
        gap: 8px;
        cursor: pointer;
        font-size: 13px;
      }
      .chk input { cursor: pointer; accent-color: #22c55e; width: 15px; height: 15px; }
      .actions { display: flex; gap: 8px; }
      .btn {
        flex: 1;
        appearance: none;
        border: 0;
        border-radius: 8px;
        padding: 9px 12px;
        font-family: inherit;
        font-size: 13px;
        font-weight: 600;
        cursor: pointer;
        color: #fff;
      }
      .btn:disabled { opacity: 0.45; cursor: not-allowed; }
      .btn-start { background: #2563eb; }
      .btn-start:hover:not(:disabled) { background: #1d4ed8; }
      .btn-stop { background: #dc2626; }
      .btn-stop:hover:not(:disabled) { background: #b91c1c; }
      .btn-approve { background: #16a34a; padding: 6px 10px; font-size: 12px; }
      .btn-decline { background: #4b5563; padding: 6px 10px; font-size: 12px; }
      .clients-box {
        background: rgba(255, 255, 255, 0.04);
        border-radius: 8px;
        padding: 8px;
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      .clients-hdr { color: #9ca3af; font-size: 11px; text-transform: uppercase; letter-spacing: 0.4px; }
      .client-empty { color: #9ca3af; font-size: 12px; }
      .client-item {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        background: rgba(34, 197, 94, 0.14);
        border: 1px solid rgba(34, 197, 94, 0.35);
        border-radius: 6px;
        padding: 5px 8px;
        font-size: 12px;
      }
      .client-name { font-weight: 600; color: #dcfce7; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .kick-btn {
        appearance: none;
        border: 1px solid rgba(239, 68, 68, 0.5);
        background: rgba(220, 38, 38, 0.25);
        color: #fecaca;
        border-radius: 6px;
        padding: 3px 7px;
        font-size: 11px;
        cursor: pointer;
        flex-shrink: 0;
      }
      .kick-btn:hover { background: rgba(220, 38, 38, 0.45); }

      .launcher {
        position: relative;
        width: 48px;
        height: 48px;
        border-radius: 999px;
        border: 1px solid rgba(255, 255, 255, 0.22);
        background: rgba(17, 24, 39, 0.94);
        color: #f9fafb;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
        cursor: pointer;
        display: grid;
        place-items: center;
        padding: 0;
        transition: transform 0.15s ease, background 0.15s ease;
      }
      .launcher:hover { transform: scale(1.06); background: rgba(31, 41, 55, 0.98); }
      .dot {
        position: absolute;
        top: 6px;
        right: 6px;
        width: 10px;
        height: 10px;
        border-radius: 999px;
        background: #6b7280;
        border: 2px solid #111827;
      }
      .dot.ready { background: #3b82f6; }
      .dot.live { background: #22c55e; }
      .dot.pending { background: #f59e0b; }
    </style>

    <div class="wrap" id="wrap">
      <div class="card" id="card">
        <div class="header" id="drag-header" title="Drag floating card">
          <div class="title">
            <span>⋮⋮</span>
            <span>Remote Tab Host</span>
          </div>
          <div class="hdr-btns">
            <button type="button" class="icon-mini" id="btn-minimize" title="Minimize to floating icon">−</button>
            <button type="button" class="icon-mini" id="btn-close" title="Close widget">×</button>
          </div>
        </div>

        <div class="body">
          <div class="cred-row">
            <div>
              <div class="cred-label">Host ID</div>
              <div class="cred-val" id="host-id">Not started</div>
            </div>
            <button type="button" class="copy-btn" id="copy-id" disabled>Copy</button>
          </div>

          <div class="cred-row">
            <div>
              <div class="cred-label">Session PIN</div>
              <div class="cred-val pin-val" id="session-pin">------</div>
            </div>
            <button type="button" class="copy-btn" id="copy-pin" disabled>Copy</button>
          </div>

          <div class="status" id="status">Click Start Session to generate Host ID &amp; PIN.</div>
          <button type="button" class="grant-btn" id="btn-grant-mic">Grant Mic Permission</button>

          <div class="approval" id="approval-box">
            <div class="approval-text" id="approval-text"></div>
            <div class="approval-btns">
              <button type="button" class="btn btn-approve" id="btn-approve">Approve</button>
              <button type="button" class="btn btn-decline" id="btn-decline">Decline</button>
            </div>
          </div>

          <div class="clients-box">
            <div class="clients-hdr">Connected Clients</div>
            <div id="client-list" class="client-empty">No client connected</div>
          </div>

          <div class="checks">
            <label class="chk"><input type="checkbox" id="chk-mic" /> Mic (Host Voice)</label>
            <label class="chk"><input type="checkbox" id="chk-screen" /> Screen Share</label>
            <label class="chk"><input type="checkbox" id="chk-control" /> Screen Control</label>
          </div>

          <div class="actions">
            <button type="button" class="btn btn-start" id="btn-start">Start Session</button>
            <button type="button" class="btn btn-stop" id="btn-stop" disabled>Stop Session</button>
          </div>
        </div>
      </div>

      <button type="button" class="launcher" id="launcher-btn" title="Open/Close Remote Tab Host (drag to move)">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" id="launcher-icon">
          <rect x="2" y="3" width="20" height="14" rx="2"></rect>
          <line x1="8" y1="21" x2="16" y2="21"></line>
          <line x1="12" y1="17" x2="12" y2="21"></line>
        </svg>
        <span class="dot" id="status-dot"></span>
      </button>
    </div>
  `;

  const wrapEl = shadow.getElementById("wrap");
  const cardEl = shadow.getElementById("card");
  const dragHeaderEl = shadow.getElementById("drag-header");
  const launcherBtn = shadow.getElementById("launcher-btn");
  const statusDotEl = shadow.getElementById("status-dot");
  const minBtn = shadow.getElementById("btn-minimize");
  const closeBtn = shadow.getElementById("btn-close");
  const hostIdEl = shadow.getElementById("host-id");
  const pinEl = shadow.getElementById("session-pin");
  const copyIdBtn = shadow.getElementById("copy-id");
  const copyPinBtn = shadow.getElementById("copy-pin");
  const statusEl = shadow.getElementById("status");
  const grantMicBtn = shadow.getElementById("btn-grant-mic");
  const approvalBox = shadow.getElementById("approval-box");
  const approvalText = shadow.getElementById("approval-text");
  const approveBtn = shadow.getElementById("btn-approve");
  const declineBtn = shadow.getElementById("btn-decline");
  const clientListEl = shadow.getElementById("client-list");
  const chkMic = shadow.getElementById("chk-mic");
  const chkScreen = shadow.getElementById("chk-screen");
  const chkControl = shadow.getElementById("chk-control");
  const startBtn = shadow.getElementById("btn-start");
  const stopBtn = shadow.getElementById("btn-stop");

  const SAFE_CURSORS = new Set([
    "default", "pointer", "text", "move", "grab", "grabbing", "crosshair",
    "wait", "progress", "not-allowed", "no-drop", "help", "zoom-in", "zoom-out",
    "col-resize", "row-resize", "n-resize", "s-resize", "e-resize", "w-resize",
    "ne-resize", "nw-resize", "se-resize", "sw-resize", "ew-resize", "ns-resize",
    "nesw-resize", "nwse-resize", "all-scroll", "cell", "copy", "alias",
    "context-menu", "vertical-text", "none"
  ]);

  let isOpen = true;
  let currentState = null;
  let lastPendingViewer = null;
  let suppressNextLauncherClick = false;
  let lastReportedCursor = "default";
  let pendingCursorTarget = null;
  let cursorRafId = null;

  function clampWidgetPosition() {
    if (!hostEl.isConnected || !hostEl.style.left || hostEl.style.left === "auto") return;
    const rect = hostEl.getBoundingClientRect();
    const maxLeft = Math.max(0, window.innerWidth - rect.width);
    const maxTop = Math.max(0, window.innerHeight - rect.height);
    const clampedLeft = Math.min(maxLeft, Math.max(0, rect.left));
    const clampedTop = Math.min(maxTop, Math.max(0, rect.top));
    hostEl.style.left = `${clampedLeft}px`;
    hostEl.style.top = `${clampedTop}px`;
  }

  function reportBounds() {
    if (!hostEl.isConnected) return;
    clampWidgetPosition();
    const r = wrapEl.getBoundingClientRect();
    chrome.runtime.sendMessage({
      type: "HUD_BOUNDS",
      bounds: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
      viewport: { width: window.innerWidth, height: window.innerHeight }
    }).catch(() => {});
  }

  function setCardOpen(open, notifyBackground = true) {
    isOpen = !!open;
    cardEl.classList.toggle("hidden", !isOpen);
    launcherBtn.setAttribute("aria-expanded", String(isOpen));
    if (notifyBackground) {
      chrome.runtime.sendMessage({ type: "UI_SET_OPEN", open: isOpen }).catch(() => {});
    }
    requestAnimationFrame(reportBounds);
  }

  function renderState(state) {
    if (!state) return;
    currentState = state;

    hostIdEl.textContent = state.peerId || (state.isStarting ? "Generating..." : "Not started");
    pinEl.textContent = state.sessionPin || "------";
    copyIdBtn.disabled = !state.peerId;
    copyPinBtn.disabled = !state.sessionPin;
    statusEl.textContent = state.status || "";
    statusEl.classList.toggle("error", !!state.isError);
    grantMicBtn.style.display = state.needsMicPermission ? "block" : "none";

    chkMic.checked = !!state.mic;
    chkScreen.checked = !!state.screen;
    chkControl.checked = !!state.control;

    startBtn.disabled = !!state.sessionActive || !!state.isStarting;
    stopBtn.disabled = !state.sessionActive && !state.isStarting;
    closeBtn.style.display = (state.sessionActive || state.isStarting) ? "none" : "grid";

    if (state.pendingViewerId) {
      const name = state.pendingViewerName || "Viewer";
      approvalText.textContent = `${name} (${state.pendingViewerId.slice(0, 10)}...) entered the right PIN.`;
      approvalBox.classList.add("show");
      // Auto-expand card if a new viewer approval request arrives while collapsed
      if (state.pendingViewerId !== lastPendingViewer && !isOpen) {
        setCardOpen(true, true);
      }
    } else {
      approvalBox.classList.remove("show");
    }
    lastPendingViewer = state.pendingViewerId || null;

    clientListEl.innerHTML = "";
    if (state.connectedClient) {
      clientListEl.className = "";
      const row = document.createElement("div");
      row.className = "client-item";
      const label = document.createElement("span");
      label.className = "client-name";
      label.textContent = `${state.connectedClient.name} (${state.connectedClient.id.slice(0, 8)}...)`;
      const kick = document.createElement("button");
      kick.type = "button";
      kick.className = "kick-btn";
      kick.textContent = "Disconnect";
      kick.addEventListener("click", () => {
        chrome.runtime.sendMessage({ type: "UI_DISCONNECT_VIEWER" }).catch(() => {});
      });
      row.appendChild(label);
      row.appendChild(kick);
      clientListEl.appendChild(row);
    } else {
      clientListEl.className = "client-empty";
      clientListEl.textContent = "No client connected";
    }

    statusDotEl.className = "dot";
    if (state.pendingViewerId) statusDotEl.classList.add("pending");
    else if (state.viewerConnected) statusDotEl.classList.add("live");
    else if (state.sessionActive) statusDotEl.classList.add("ready");

    if (!state.sessionActive || !state.viewerConnected || !state.control) {
      lastReportedCursor = "default";
      rcEl.classList.remove("show", "pressed");
    }

    requestAnimationFrame(reportBounds);
  }

  function flashCopy(btn, text) {
    if (!text) return;
    navigator.clipboard?.writeText(text).then(() => {
      const prev = btn.textContent;
      btn.textContent = "Copied!";
      setTimeout(() => { btn.textContent = prev; }, 1200);
    }).catch(() => {});
  }

  copyIdBtn.addEventListener("click", () => flashCopy(copyIdBtn, currentState?.peerId));
  copyPinBtn.addEventListener("click", () => flashCopy(copyPinBtn, currentState?.sessionPin));

  minBtn.addEventListener("click", () => setCardOpen(false, true));
  closeBtn.addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "UI_CLOSE_WIDGET" }).catch(() => {});
  });

  launcherBtn.addEventListener("click", () => {
    if (suppressNextLauncherClick) {
      suppressNextLauncherClick = false;
      return;
    }
    setCardOpen(!isOpen, true);
  });

  startBtn.addEventListener("click", async () => {
    startBtn.disabled = true;
    const res = await chrome.runtime.sendMessage({
      type: "UI_START_SESSION",
      mic: chkMic.checked,
      screen: chkScreen.checked,
      control: chkControl.checked
    }).catch(() => null);
    if (!res?.ok) {
      statusEl.textContent = res?.error || "Failed to start session.";
      statusEl.classList.add("error");
      startBtn.disabled = !!currentState?.sessionActive || !!currentState?.isStarting;
    }
  });

  stopBtn.addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "UI_STOP_SESSION" }).catch(() => {});
  });

  chkMic.addEventListener("change", () => {
    chrome.runtime.sendMessage({ type: "UI_TOGGLE_MIC", enabled: chkMic.checked }).catch(() => {});
  });

  chkScreen.addEventListener("change", () => {
    chrome.runtime.sendMessage({ type: "UI_TOGGLE_SCREEN", enabled: chkScreen.checked }).catch(() => {});
  });

  chkControl.addEventListener("change", () => {
    chrome.runtime.sendMessage({ type: "UI_TOGGLE_CONTROL", enabled: chkControl.checked }).catch(() => {});
  });

  approveBtn.addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "UI_APPROVE_VIEWER" }).catch(() => {});
  });

  declineBtn.addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "UI_DECLINE_VIEWER" }).catch(() => {});
  });

  grantMicBtn.addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "UI_OPEN_MIC_PERMISSION" }).catch(() => {});
  });

  // Dragging via card header or floating launcher icon
  let dragging = false;
  let draggedDistance = 0;
  let startX = 0;
  let startY = 0;
  let startLeft = 0;
  let startTop = 0;

  function beginDrag(e, fromLauncher = false) {
    if (e.button !== 0) return;
    if (!fromLauncher && e.target.closest("button")) return;
    const rect = hostEl.getBoundingClientRect();
    dragging = true;
    draggedDistance = 0;
    startX = e.clientX;
    startY = e.clientY;
    startLeft = rect.left;
    startTop = rect.top;
    hostEl.style.left = `${startLeft}px`;
    hostEl.style.top = `${startTop}px`;
    hostEl.style.right = "auto";
    hostEl.style.bottom = "auto";
  }

  dragHeaderEl.addEventListener("mousedown", (e) => beginDrag(e, false));
  launcherBtn.addEventListener("mousedown", (e) => beginDrag(e, true));

  function onMouseMove(e) {
    if (!dragging) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    draggedDistance = Math.max(draggedDistance, Math.hypot(dx, dy));
    if (draggedDistance > 4) suppressNextLauncherClick = true;

    const rect = hostEl.getBoundingClientRect();
    const maxLeft = Math.max(0, window.innerWidth - rect.width);
    const maxTop = Math.max(0, window.innerHeight - rect.height);
    hostEl.style.left = `${Math.min(maxLeft, Math.max(0, startLeft + dx))}px`;
    hostEl.style.top = `${Math.min(maxTop, Math.max(0, startTop + dy))}px`;
  }

  function onMouseUp() {
    if (!dragging) return;
    dragging = false;
    reportBounds();
  }

  function resolveCursorForElement(el) {
    if (!(el instanceof Element) || el === hostEl || el === cursorHostEl) return "default";
    const raw = getComputedStyle(el).cursor;
    if (raw && raw !== "auto") {
      // Handle comma-separated fallbacks like `url(...), pointer` by checking the trailing keyword
      const keyword = raw.split(",").pop().trim().toLowerCase();
      if (SAFE_CURSORS.has(keyword)) return keyword;
    }
    if (el.closest("a[href]")) return "pointer";
    if (el.matches("textarea, [contenteditable=''], [contenteditable='true'], input:not([type='button']):not([type='submit']):not([type='reset']):not([type='checkbox']):not([type='radio']):not([type='range']):not([type='color']):not([type='file']):not([type='image'])")) {
      return "text";
    }
    return "default";
  }

  function onPageMouseMove(e) {
    if (!currentState?.sessionActive || !currentState?.viewerConnected || !currentState?.control) return;
    pendingCursorTarget = e.target;
    if (cursorRafId !== null) return;
    cursorRafId = requestAnimationFrame(() => {
      cursorRafId = null;
      const target = pendingCursorTarget;
      pendingCursorTarget = null;
      const nextCursor = resolveCursorForElement(target);
      if (nextCursor === lastReportedCursor) return;
      lastReportedCursor = nextCursor;
      chrome.runtime.sendMessage({ type: "HOST_CURSOR", cursor: nextCursor }).catch(() => {});
    });
  }

  window.addEventListener("mousemove", onMouseMove);
  window.addEventListener("mouseup", onMouseUp);
  window.addEventListener("resize", reportBounds);
  window.visualViewport?.addEventListener("resize", reportBounds);
  document.addEventListener("mousemove", onPageMouseMove, { passive: true, capture: true });

  const resizeObserver = new ResizeObserver(reportBounds);
  resizeObserver.observe(wrapEl);

  function cleanup() {
    if (cursorRafId !== null) {
      cancelAnimationFrame(cursorRafId);
      cursorRafId = null;
    }
    window.removeEventListener("mousemove", onMouseMove);
    window.removeEventListener("mouseup", onMouseUp);
    window.removeEventListener("resize", reportBounds);
    window.visualViewport?.removeEventListener("resize", reportBounds);
    document.removeEventListener("mousemove", onPageMouseMove, { capture: true });
    resizeObserver.disconnect();
    chrome.runtime.onMessage.removeListener(onMessage);
    hostEl.remove();
    cursorHostEl.remove();
    delete window.__sitectrlHud;
    chrome.runtime.sendMessage({ type: "HUD_BOUNDS", bounds: null }).catch(() => {});
  }

  function onMessage(msg) {
    if (msg?.type === "HUD_SYNC") {
      if (typeof msg.open === "boolean") setCardOpen(msg.open, false);
      renderState(msg.state);
    } else if (msg?.type === "REMOTE_CURSOR") {
      if (Number.isFinite(msg.x) && Number.isFinite(msg.y)) {
        rcEl.style.transform = `translate3d(${msg.x}px, ${msg.y}px, 0)`;
        if (typeof msg.name === "string" && msg.name) {
          rcNameEl.textContent = msg.name;
        }
        if (msg.pressed === true) rcEl.classList.add("pressed");
        else if (msg.pressed === false) rcEl.classList.remove("pressed");
        rcEl.classList.add("show");
      }
    } else if (msg?.type === "HUD_REMOVE") {
      cleanup();
    }
  }

  function refresh() {
    chrome.runtime.sendMessage({ type: "UI_GET_STATE" })
      .then((res) => {
        if (!res) return;
        if (typeof res.open === "boolean") setCardOpen(res.open, false);
        renderState(res.state);
      })
      .catch(() => {});
  }

  chrome.runtime.onMessage.addListener(onMessage);

  const mountRoot = document.body || document.documentElement;
  mountRoot.appendChild(cursorHostEl);
  mountRoot.appendChild(hostEl);
  window.__sitectrlHud = { refresh, cleanup };
  refresh();
  reportBounds();
})();
