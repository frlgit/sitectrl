const VALID_MOUSE_EVENTS = new Set(["mousePressed", "mouseReleased", "mouseMoved", "mouseWheel"]);
const VALID_MOUSE_BUTTONS = new Set(["left", "middle", "right"]);
const VALID_KEY_EVENTS = new Set(["keyDown", "keyUp", "char"]);
const VIEWPORT_CACHE_TTL_MS = 1000;

/** Maps attached tabId -> { width, height, updatedAt }. */
const attachedTabs = new Map();
/** Maps tabId with injected overlay -> { open: boolean, bounds: {left,top,right,bottom}|null }. */
const uiTabs = new Map();

let latestState = null;
let offscreenCreatePromise = null;

function isHttpUrl(url) {
  return typeof url === "string" && (url.startsWith("http://") || url.startsWith("https://"));
}

async function ensureOffscreen() {
  if (chrome.runtime.getContexts) {
    const existing = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [chrome.runtime.getURL("offscreen.html")]
    });
    if (existing.length > 0) {
      if (!latestState) {
        try {
          latestState = await chrome.runtime.sendMessage({ target: "offscreen", type: "OFFSCREEN_GET_STATE" });
        } catch {}
      }
      return;
    }
  }

  if (!offscreenCreatePromise) {
    offscreenCreatePromise = chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["USER_MEDIA", "DISPLAY_MEDIA", "WEB_RTC", "AUDIO_PLAYBACK"],
      justification: "Maintain WebRTC peer connection, media streams, and audio playback while staying on the shared tab."
    }).catch((err) => {
      if (!String(err?.message || "").includes("Only a single offscreen")) {
        throw err;
      }
    }).finally(() => {
      offscreenCreatePromise = null;
    });
  }

  await offscreenCreatePromise;

  if (!latestState) {
    try {
      latestState = await chrome.runtime.sendMessage({ target: "offscreen", type: "OFFSCREEN_GET_STATE" });
    } catch {}
  }
}

async function injectAndSyncTab(tabId, forceOpen = null) {
  const tab = await chrome.tabs.get(tabId);
  if (!isHttpUrl(tab?.url)) return;

  const entry = uiTabs.get(tabId) || { open: true, bounds: null };
  if (forceOpen !== null) entry.open = forceOpen;
  uiTabs.set(tabId, entry);

  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["overlay.js"]
  });

  if (latestState) {
    await chrome.tabs.sendMessage(tabId, {
      type: "HUD_SYNC",
      state: latestState,
      open: entry.open
    }).catch(() => {});
  }
}

async function broadcastStateToUiTabs() {
  if (!latestState) return;
  for (const [tabId, entry] of uiTabs.entries()) {
    chrome.tabs.sendMessage(tabId, {
      type: "HUD_SYNC",
      state: latestState,
      open: entry.open
    }).catch(() => {
      uiTabs.delete(tabId);
    });
  }
}

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab?.id || !isHttpUrl(tab.url)) {
    chrome.action.setBadgeText({ text: "HTTP" });
    chrome.action.setBadgeBackgroundColor({ color: "#b91c1c" });
    setTimeout(() => chrome.action.setBadgeText({ text: "" }), 2000);
    return;
  }

  try {
    await ensureOffscreen();

    // Allow only one host at a time: if another tab is already hosting, focus it instead
    if ((latestState?.sessionActive || latestState?.isStarting) && latestState.sharedTabId != null && latestState.sharedTabId !== tab.id) {
      const hostTabId = latestState.sharedTabId;
      try {
        const hostTab = await chrome.tabs.get(hostTabId);
        await chrome.windows.update(hostTab.windowId, { focused: true }).catch(() => {});
        await chrome.tabs.update(hostTabId, { active: true });
        await injectAndSyncTab(hostTabId, true);
        chrome.action.setBadgeText({ text: "1 HOST" });
        chrome.action.setBadgeBackgroundColor({ color: "#2563eb" });
        setTimeout(() => chrome.action.setBadgeText({ text: "" }), 2000);
        return;
      } catch {
        // Active host tab no longer exists; stop stale session before proceeding
        await handleUiStopSession().catch(() => {});
      }
    }

    // Remove idle widget from any other tab so only one host UI exists at a time
    for (const otherTabId of [...uiTabs.keys()]) {
      if (otherTabId !== tab.id) {
        uiTabs.delete(otherTabId);
        chrome.tabs.sendMessage(otherTabId, { type: "HUD_REMOVE" }).catch(() => {});
      }
    }

    const existing = uiTabs.get(tab.id);
    const nextOpen = existing ? !existing.open : true;
    await injectAndSyncTab(tab.id, nextOpen);
  } catch {}
});

chrome.debugger.onDetach.addListener(async (source, reason) => {
  if (source.tabId == null) return;
  attachedTabs.delete(source.tabId);
  if (latestState?.sessionActive && latestState.sharedTabId === source.tabId) {
    try {
      await chrome.runtime.sendMessage({
        target: "offscreen",
        type: "OFFSCREEN_SET_CONTROL",
        enabled: false,
        reason: `Remote control stopped: debugger detached (${reason || "closed"}).`
      });
    } catch {}
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== "complete") return;
  const shouldKeepHud = uiTabs.has(tabId) || (latestState?.sessionActive && latestState.sharedTabId === tabId);
  if (!shouldKeepHud) return;
  injectAndSyncTab(tabId).catch(() => {});
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  attachedTabs.delete(tabId);
  uiTabs.delete(tabId);
  if (latestState?.sessionActive && latestState.sharedTabId === tabId) {
    try {
      await ensureOffscreen();
      await chrome.runtime.sendMessage({
        target: "offscreen",
        type: "OFFSCREEN_STOP_SESSION",
        reason: "Shared tab was closed."
      });
    } catch {}
  }
});

async function isTabAttached(tabId) {
  if (attachedTabs.has(tabId)) return true;
  const targets = await chrome.debugger.getTargets();
  return targets.some((t) => t.tabId === tabId && t.attached);
}

async function getViewportSize(tabId, forceRefresh = false) {
  const cached = attachedTabs.get(tabId);
  const now = Date.now();
  if (cached && !forceRefresh && now - cached.updatedAt < VIEWPORT_CACHE_TTL_MS) {
    return cached;
  }

  let width = cached?.width || 1280;
  let height = cached?.height || 720;

  try {
    const evalRes = await chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", {
      expression: "({ width: window.innerWidth, height: window.innerHeight })",
      returnByValue: true
    });
    const val = evalRes?.result?.value;
    if (Number.isFinite(val?.width) && val.width > 0 && Number.isFinite(val?.height) && val.height > 0) {
      width = val.width;
      height = val.height;
    }
  } catch {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab?.width > 0 && tab?.height > 0) {
        width = tab.width;
        height = tab.height;
      }
    } catch {}
  }

  const next = { width, height, updatedAt: now };
  attachedTabs.set(tabId, next);
  return next;
}

async function attachDebugger(tabId) {
  if (!Number.isInteger(tabId) || tabId <= 0) {
    throw new Error("Invalid tabId");
  }

  const tab = await chrome.tabs.get(tabId);
  if (!isHttpUrl(tab?.url)) {
    throw new Error("Only http:// and https:// tabs can be controlled.");
  }

  if (await isTabAttached(tabId)) {
    try { await chrome.debugger.detach({ tabId }); } catch {}
    attachedTabs.delete(tabId);
  }

  await chrome.debugger.attach({ tabId }, "1.3");
  await getViewportSize(tabId, true);
}

async function detachDebugger(tabId) {
  if (!Number.isInteger(tabId)) return;
  attachedTabs.delete(tabId);
  try {
    await chrome.debugger.detach({ tabId });
  } catch {}
}

function isInsideHud(tabId, x, y) {
  const b = uiTabs.get(tabId)?.bounds;
  if (!b) return false;
  return x >= b.left && x <= b.right && y >= b.top && y <= b.bottom;
}

async function dispatchInputEvent(tabId, payload) {
  if (!Number.isInteger(tabId) || !payload || typeof payload !== "object") return;
  if (!(await isTabAttached(tabId))) return;

  if (payload.kind === "mouse") {
    if (!VALID_MOUSE_EVENTS.has(payload.eventType)) return;
    if (!Number.isFinite(payload.nx) || !Number.isFinite(payload.ny)) return;

    const viewport = await getViewportSize(tabId);
    const nx = Math.min(1, Math.max(0, payload.nx));
    const ny = Math.min(1, Math.max(0, payload.ny));
    const x = Math.min(viewport.width - 1, Math.max(0, Math.round(nx * viewport.width)));
    const y = Math.min(viewport.height - 1, Math.max(0, Math.round(ny * viewport.height)));

    // Prevent remote clicks/scrolls from toggling the host's in-tab floating card or icon
    if (payload.eventType !== "mouseMoved" && isInsideHud(tabId, x, y)) {
      return;
    }

    const params = {
      type: payload.eventType,
      x,
      y
    };

    if (payload.eventType === "mousePressed" || payload.eventType === "mouseReleased") {
      if (!VALID_MOUSE_BUTTONS.has(payload.button)) return;
      params.button = payload.button;
      params.clickCount = 1;
    } else if (payload.eventType === "mouseWheel") {
      params.deltaX = Number.isFinite(payload.deltaX) ? Math.max(-2000, Math.min(2000, payload.deltaX)) : 0;
      params.deltaY = Number.isFinite(payload.deltaY) ? Math.max(-2000, Math.min(2000, payload.deltaY)) : 0;
    }

    chrome.tabs.sendMessage(tabId, {
      type: "REMOTE_CURSOR",
      x,
      y,
      name: latestState?.connectedClient?.name || "Viewer",
      pressed: payload.eventType === "mousePressed" ? true : payload.eventType === "mouseReleased" ? false : undefined
    }).catch(() => {});

    await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", params);
    return;
  }

  if (payload.kind === "key") {
    if (!VALID_KEY_EVENTS.has(payload.eventType)) return;
    const modifiers = Number.isInteger(payload.modifiers) ? (payload.modifiers & 0x0f) : 0;

    if (payload.eventType === "char") {
      if (typeof payload.text !== "string" || payload.text.length === 0 || payload.text.length > 8) return;
      await chrome.debugger.sendCommand({ tabId }, "Input.dispatchKeyEvent", {
        type: "char",
        text: payload.text,
        modifiers
      });
      return;
    }

    if (typeof payload.key !== "string" || payload.key.length > 32) return;
    if (typeof payload.code !== "string" || payload.code.length > 32) return;
    const keyCode = Number.isInteger(payload.keyCode) && payload.keyCode >= 0 && payload.keyCode <= 255
      ? payload.keyCode
      : 0;

    await chrome.debugger.sendCommand({ tabId }, "Input.dispatchKeyEvent", {
      type: payload.eventType,
      key: payload.key,
      code: payload.code,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
      modifiers
    });
  }
}

async function handleUiStartSession(tabId, { mic, screen, control }) {
  await ensureOffscreen();
  if (latestState?.sessionActive || latestState?.isStarting) {
    return { ok: false, error: "Only one host session is allowed at a time." };
  }

  let streamId = null;

  if (screen) {
    try {
      streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
    } catch {
      return {
        ok: false,
        error: "Click the extension icon on this tab again to allow tab capture."
      };
    }
  }

  if (control) {
    await attachDebugger(tabId);
  }

  let viewport = attachedTabs.get(tabId) || uiTabs.get(tabId)?.viewport || null;
  if (!viewport) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab?.width > 0 && tab?.height > 0) {
        viewport = { width: tab.width, height: tab.height };
      }
    } catch {}
  }

  const res = await chrome.runtime.sendMessage({
    target: "offscreen",
    type: "OFFSCREEN_START_SESSION",
    tabId,
    streamId,
    mic,
    screen,
    control,
    viewport: viewport ? { width: viewport.width, height: viewport.height } : null
  });

  if (!res?.ok && control) {
    await detachDebugger(tabId);
  }
  return res || { ok: false, error: "Failed to start session." };
}

async function handleUiStopSession() {
  const sharedTabId = latestState?.sharedTabId;
  if (sharedTabId != null) {
    await detachDebugger(sharedTabId);
  }
  await ensureOffscreen();
  return chrome.runtime.sendMessage({
    target: "offscreen",
    type: "OFFSCREEN_STOP_SESSION",
    reason: "Session stopped."
  });
}

async function handleUiToggleControl(enabled) {
  const tabId = latestState?.sharedTabId;
  if (latestState?.sessionActive && tabId != null) {
    if (enabled) {
      await attachDebugger(tabId);
    } else {
      await detachDebugger(tabId);
    }
  }
  await ensureOffscreen();
  return chrome.runtime.sendMessage({
    target: "offscreen",
    type: "OFFSCREEN_SET_CONTROL",
    enabled
  });
}

async function handleUiToggleScreen(enabled, senderTabId) {
  await ensureOffscreen();
  let streamId = null;
  if (enabled && latestState?.sessionActive) {
    const targetTabId = latestState.sharedTabId || senderTabId;
    try {
      streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId });
    } catch {}
  }
  return chrome.runtime.sendMessage({
    target: "offscreen",
    type: "OFFSCREEN_SET_SCREEN",
    enabled,
    streamId
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (msg?.target === "offscreen") return false;

  if (msg?.type === "OFFSCREEN_STATE") {
    latestState = msg.state;
    broadcastStateToUiTabs();
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === "INPUT_EVENT") {
    dispatchInputEvent(msg.tabId, msg.payload).catch(() => {});
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === "MIC_PERMISSION_GRANTED") {
    ensureOffscreen()
      .then(() => chrome.runtime.sendMessage({ target: "offscreen", type: "OFFSCREEN_SET_MIC", enabled: true }))
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  const tabId = sender.tab?.id;
  if (tabId == null) return false;

  if (msg?.type === "HUD_BOUNDS") {
    const entry = uiTabs.get(tabId);
    if (entry) entry.bounds = msg.bounds || null;
    if (Number.isFinite(msg.viewport?.width) && msg.viewport.width > 0 && Number.isFinite(msg.viewport?.height) && msg.viewport.height > 0) {
      const vp = { width: msg.viewport.width, height: msg.viewport.height };
      if (entry) entry.viewport = vp;
      if (attachedTabs.has(tabId)) {
        attachedTabs.set(tabId, { width: vp.width, height: vp.height, updatedAt: Date.now() });
      }
      if (latestState?.sessionActive && tabId === latestState.sharedTabId) {
        chrome.runtime.sendMessage({
          target: "offscreen",
          type: "OFFSCREEN_HOST_VIEWPORT",
          viewport: vp
        }).catch(() => {});
      }
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === "UI_SET_OPEN") {
    const entry = uiTabs.get(tabId);
    if (entry) entry.open = !!msg.open;
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === "UI_CLOSE_WIDGET") {
    uiTabs.delete(tabId);
    chrome.tabs.sendMessage(tabId, { type: "HUD_REMOVE" }).catch(() => {});
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === "UI_GET_STATE") {
    ensureOffscreen()
      .then(() => sendResponse({ state: latestState, open: uiTabs.get(tabId)?.open ?? true }))
      .catch(() => sendResponse({ state: latestState, open: true }));
    return true;
  }

  if (msg?.type === "HOST_CURSOR") {
    if (latestState?.sessionActive && tabId === latestState.sharedTabId) {
      chrome.runtime.sendMessage({
        target: "offscreen",
        type: "OFFSCREEN_HOST_CURSOR",
        cursor: msg.cursor
      }).catch(() => {});
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === "UI_START_SESSION") {
    handleUiStartSession(tabId, msg)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err?.message || "Start failed" }));
    return true;
  }

  if (msg?.type === "UI_STOP_SESSION") {
    handleUiStopSession()
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err?.message || "Stop failed" }));
    return true;
  }

  if (msg?.type === "UI_TOGGLE_MIC") {
    ensureOffscreen()
      .then(() => chrome.runtime.sendMessage({ target: "offscreen", type: "OFFSCREEN_SET_MIC", enabled: !!msg.enabled }))
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg?.type === "UI_TOGGLE_SCREEN") {
    handleUiToggleScreen(!!msg.enabled, tabId)
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg?.type === "UI_TOGGLE_CONTROL") {
    handleUiToggleControl(!!msg.enabled)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err?.message || "Control toggle failed" }));
    return true;
  }

  if (msg?.type === "UI_APPROVE_VIEWER") {
    ensureOffscreen()
      .then(() => chrome.runtime.sendMessage({ target: "offscreen", type: "OFFSCREEN_APPROVE_VIEWER" }))
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg?.type === "UI_DECLINE_VIEWER") {
    ensureOffscreen()
      .then(() => chrome.runtime.sendMessage({ target: "offscreen", type: "OFFSCREEN_DECLINE_VIEWER" }))
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg?.type === "UI_DISCONNECT_VIEWER") {
    ensureOffscreen()
      .then(() => chrome.runtime.sendMessage({ target: "offscreen", type: "OFFSCREEN_DISCONNECT_VIEWER" }))
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg?.type === "UI_OPEN_MIC_PERMISSION") {
    chrome.windows.create({
      url: chrome.runtime.getURL("permission.html"),
      type: "popup",
      width: 380,
      height: 220
    }).catch(() => {});
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
