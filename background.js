const VALID_MOUSE_EVENTS = new Set(["mousePressed", "mouseReleased", "mouseMoved", "mouseWheel"]);
const VALID_MOUSE_BUTTONS = new Set(["left", "middle", "right"]);
const VALID_KEY_EVENTS = new Set(["keyDown", "keyUp", "char"]);
const VIEWPORT_CACHE_TTL_MS = 1000;

/** Maps attached tabId -> { width, height, updatedAt }. */
const attachedTabs = new Map();

chrome.action.onClicked.addListener((tab) => {
  const query = tab?.id ? `?tabId=${tab.id}` : "";
  chrome.tabs.create({ url: chrome.runtime.getURL(`host.html${query}`) });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId == null) return;
  attachedTabs.delete(source.tabId);
  chrome.runtime.sendMessage({
    type: "DEBUGGER_DETACHED",
    tabId: source.tabId,
    reason
  }).catch(() => {});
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
  const url = tab?.url || "";
  if (!url.startsWith("http://") && !url.startsWith("https://")) {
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

async function dispatchInputEvent(tabId, payload) {
  if (!Number.isInteger(tabId) || !payload || typeof payload !== "object") return;
  if (!(await isTabAttached(tabId))) return;

  if (payload.kind === "mouse") {
    if (!VALID_MOUSE_EVENTS.has(payload.eventType)) return;
    if (!Number.isFinite(payload.nx) || !Number.isFinite(payload.ny)) return;

    const viewport = await getViewportSize(tabId, payload.eventType === "mousePressed");
    const nx = Math.min(1, Math.max(0, payload.nx));
    const ny = Math.min(1, Math.max(0, payload.ny));
    const x = Math.min(viewport.width - 1, Math.max(0, Math.round(nx * viewport.width)));
    const y = Math.min(viewport.height - 1, Math.max(0, Math.round(ny * viewport.height)));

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

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;

  if (msg?.type === "ATTACH_DEBUGGER") {
    attachDebugger(msg.tabId)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || "Attach failed" }));
    return true;
  }

  if (msg?.type === "DETACH_DEBUGGER") {
    detachDebugger(msg.tabId)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || "Detach failed" }));
    return true;
  }

  if (msg?.type === "INPUT_EVENT") {
    dispatchInputEvent(msg.tabId, msg.payload).catch(() => {});
    return false;
  }

  return false;
});
