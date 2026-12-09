const MAX_PIN_ATTEMPTS = 5;
const AUTH_TIMEOUT_MS = 10000;
const VALID_MOUSE_EVENTS = new Set(["mousePressed", "mouseReleased", "mouseMoved", "mouseWheel"]);
const VALID_MOUSE_BUTTONS = new Set(["left", "middle", "right"]);
const VALID_KEY_EVENTS = new Set(["keyDown", "keyUp", "char"]);

const peerIdEl = document.getElementById("peer-id");
const pinEl = document.getElementById("session-pin");
const statusEl = document.getElementById("status");
const targetTabEl = document.getElementById("target-tab");
const refreshTabsBtn = document.getElementById("refresh-tabs-btn");
const shareBtn = document.getElementById("share-btn");
const stopBtn = document.getElementById("stop-btn");
const allowControlEl = document.getElementById("allow-control");
const remoteAudio = document.getElementById("remote-audio");
const approvalBox = document.getElementById("approval-box");
const approvalText = document.getElementById("approval-text");
const approveBtn = document.getElementById("approve-btn");
const declineBtn = document.getElementById("decline-btn");

let peer = null;
let sessionPin = generateSessionPin();
let failedPinAttempts = 0;

let currentCall = null;
let dataConn = null;
let pendingApproval = null;
let verifiedCallerId = null;

let combinedStream = null;
let rawStreams = [];
let audioCtx = null;
let attachedTabId = null;

pinEl.textContent = sessionPin;

function setStatus(message, isError = false) {
  statusEl.textContent = message;
  statusEl.classList.toggle("error", isError);
}

/** Generate an unbiased cryptographically random 6-digit PIN string. */
function generateSessionPin() {
  const range = 900000;
  const maxValid = Math.floor(0x100000000 / range) * range;
  const buf = new Uint32Array(1);
  let value;
  do {
    crypto.getRandomValues(buf);
    value = buf[0];
  } while (value >= maxValid);
  return String((value % range) + 100000);
}

function rotatePin(reason) {
  sessionPin = generateSessionPin();
  failedPinAttempts = 0;
  pinEl.textContent = sessionPin;
  if (reason) setStatus(reason, true);
}

function sendJson(conn, payload) {
  if (!conn) return;
  try {
    if (conn.open) {
      conn.send(payload);
    } else {
      conn.on("open", () => {
        try { conn.send(payload); } catch {}
      });
    }
  } catch {}
}

function sendAndClose(conn, payload) {
  if (!conn) return;
  const finish = () => {
    try { conn.send(payload); } catch {}
    setTimeout(() => {
      try { conn.close(); } catch {}
    }, 150);
  };
  if (conn.open) finish();
  else conn.on("open", finish);
}

function hideApprovalPrompt() {
  approvalBox.style.display = "none";
  approvalText.textContent = "";
  pendingApproval = null;
}

function teardownViewer(statusMessage) {
  hideApprovalPrompt();

  const oldCall = currentCall;
  const oldConn = dataConn;
  currentCall = null;
  dataConn = null;
  verifiedCallerId = null;
  remoteAudio.srcObject = null;

  try { oldCall?.close(); } catch {}
  try { oldConn?.close(); } catch {}

  if (statusMessage) setStatus(statusMessage);
}

async function detachDebugger() {
  const tabId = attachedTabId;
  attachedTabId = null;
  if (tabId == null) return;
  try {
    await chrome.runtime.sendMessage({ type: "DETACH_DEBUGGER", tabId });
  } catch {}
}

async function stopSession(statusMessage = "Session stopped.", isError = false) {
  teardownViewer();

  const streamsToStop = rawStreams;
  rawStreams = [];
  for (const stream of streamsToStop) {
    for (const track of stream.getTracks()) {
      try { track.stop(); } catch {}
    }
  }

  if (combinedStream) {
    for (const track of combinedStream.getTracks()) {
      try { track.stop(); } catch {}
    }
    combinedStream = null;
  }

  if (audioCtx) {
    try { await audioCtx.close(); } catch {}
    audioCtx = null;
  }

  await detachDebugger();

  shareBtn.disabled = !peer || peer.disconnected || peer.destroyed;
  stopBtn.disabled = true;
  targetTabEl.disabled = false;
  refreshTabsBtn.disabled = false;
  setStatus(statusMessage, isError);
}

/** Validate and normalize incoming remote input messages before forwarding to chrome.debugger. */
function sanitizeInputEvent(msg) {
  if (!msg || typeof msg !== "object") return null;

  if (msg.kind === "mouse") {
    if (!VALID_MOUSE_EVENTS.has(msg.eventType)) return null;
    if (!Number.isFinite(msg.nx) || !Number.isFinite(msg.ny)) return null;
    const nx = Math.min(1, Math.max(0, msg.nx));
    const ny = Math.min(1, Math.max(0, msg.ny));

    if (msg.eventType === "mousePressed" || msg.eventType === "mouseReleased") {
      if (!VALID_MOUSE_BUTTONS.has(msg.button)) return null;
      return { kind: "mouse", eventType: msg.eventType, nx, ny, button: msg.button };
    }

    if (msg.eventType === "mouseWheel") {
      const deltaX = Number.isFinite(msg.deltaX) ? Math.max(-2000, Math.min(2000, msg.deltaX)) : 0;
      const deltaY = Number.isFinite(msg.deltaY) ? Math.max(-2000, Math.min(2000, msg.deltaY)) : 0;
      return { kind: "mouse", eventType: "mouseWheel", nx, ny, deltaX, deltaY };
    }

    return { kind: "mouse", eventType: "mouseMoved", nx, ny };
  }

  if (msg.kind === "key") {
    if (!VALID_KEY_EVENTS.has(msg.eventType)) return null;
    const modifiers = Number.isInteger(msg.modifiers) ? (msg.modifiers & 0x0f) : 0;

    if (msg.eventType === "char") {
      if (typeof msg.text !== "string" || msg.text.length === 0 || msg.text.length > 8) return null;
      return { kind: "key", eventType: "char", text: msg.text, modifiers };
    }

    if (typeof msg.key !== "string" || msg.key.length > 32) return null;
    if (typeof msg.code !== "string" || msg.code.length > 32) return null;
    const keyCode = Number.isInteger(msg.keyCode) && msg.keyCode >= 0 && msg.keyCode <= 255 ? msg.keyCode : 0;
    return { kind: "key", eventType: msg.eventType, key: msg.key, code: msg.code, keyCode, modifiers };
  }

  return null;
}

async function populateTabs() {
  const requestedTabId = Number(new URLSearchParams(location.search).get("tabId"));
  const previousValue = Number(targetTabEl.value);
  const tabs = await chrome.tabs.query({});
  const controllable = tabs.filter((t) => {
    const url = t.url || "";
    return url.startsWith("http://") || url.startsWith("https://");
  });

  targetTabEl.innerHTML = "";
  if (controllable.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "No http(s) tabs open";
    targetTabEl.appendChild(opt);
    return;
  }

  for (const tab of controllable) {
    const opt = document.createElement("option");
    opt.value = String(tab.id);
    opt.textContent = `${tab.title || tab.url} (${new URL(tab.url).hostname})`;
    targetTabEl.appendChild(opt);
  }

  const preferred = controllable.find((t) => t.id === previousValue)
    || controllable.find((t) => t.id === requestedTabId)
    || controllable.find((t) => t.active)
    || controllable[0];
  if (preferred) targetTabEl.value = String(preferred.id);
}

function buildCombinedStream(displayStream, micStream) {
  const videoTracks = displayStream.getVideoTracks();
  const displayAudioTracks = displayStream.getAudioTracks();
  const micAudioTracks = micStream.getAudioTracks();

  if (displayAudioTracks.length > 0 && micAudioTracks.length > 0) {
    audioCtx = new AudioContext();
    const dest = audioCtx.createMediaStreamDestination();
    audioCtx.createMediaStreamSource(new MediaStream(micAudioTracks)).connect(dest);
    audioCtx.createMediaStreamSource(new MediaStream(displayAudioTracks)).connect(dest);
    return new MediaStream([...videoTracks, ...dest.stream.getAudioTracks()]);
  }

  return new MediaStream([...videoTracks, ...micAudioTracks, ...displayAudioTracks]);
}

async function captureTargetTab(tabId) {
  const requestedTabId = Number(new URLSearchParams(location.search).get("tabId"));
  if (chrome.tabCapture?.getMediaStreamId && tabId === requestedTabId) {
    try {
      const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId } },
        video: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId } }
      });
      return { stream, usedTabCapture: true };
    } catch {
      // Fall back to getDisplayMedia if activeTab was not granted for tabCapture
    }
  }

  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: 30 },
    audio: true,
    preferCurrentTab: false
  });
  return { stream, usedTabCapture: false };
}

function attachVerifiedViewerHandlers(conn) {
  verifiedCallerId = conn.peer;
  dataConn = conn;
  setStatus("Viewer approved! Connecting voice & video...");

  conn.on("data", (msg) => {
    if (conn !== dataConn || !allowControlEl.checked || attachedTabId == null) return;
    const payload = sanitizeInputEvent(msg);
    if (!payload) return;
    chrome.runtime.sendMessage({ type: "INPUT_EVENT", tabId: attachedTabId, payload }).catch(() => {});
  });

  conn.on("close", () => {
    if (conn !== dataConn) return;
    teardownViewer("Viewer disconnected. Ready for a new viewer.");
  });

  conn.on("error", (err) => {
    if (conn !== dataConn) return;
    teardownViewer("Data channel error: " + (err?.message || "connection failed"));
  });
}

function initPeer() {
  if (typeof Peer === "undefined") {
    peerIdEl.textContent = "Unavailable";
    setStatus("Missing peerjs.min.js in extension folder.", true);
    return;
  }

  peer = new Peer();

  peer.on("open", (id) => {
    peerIdEl.textContent = id;
    if (!combinedStream) shareBtn.disabled = false;
    setStatus("Pick a tab and start sharing.");
  });

  peer.on("error", (err) => {
    setStatus("Peer error: " + (err?.message || err?.type || "unknown"), true);
  });

  peer.on("disconnected", () => {
    if (!combinedStream) shareBtn.disabled = true;
    setStatus("Disconnected from signaling server.", true);
  });

  peer.on("connection", (conn) => {
    if (!combinedStream) {
      sendAndClose(conn, { type: "REJECTED", reason: "Host is not sharing." });
      return;
    }

    if (verifiedCallerId || pendingApproval) {
      sendAndClose(conn, { type: "REJECTED", reason: "Host is busy with another viewer." });
      return;
    }

    let settled = false;
    const authTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sendAndClose(conn, { type: "REJECTED", reason: "Authentication timed out." });
    }, AUTH_TIMEOUT_MS);

    conn.on("close", () => {
      clearTimeout(authTimer);
      if (pendingApproval?.conn === conn) {
        hideApprovalPrompt();
        setStatus("Viewer cancelled before approval.");
      }
    });

    conn.on("error", () => {
      clearTimeout(authTimer);
      if (pendingApproval?.conn === conn) {
        hideApprovalPrompt();
        setStatus("Viewer connection failed before approval.", true);
      }
    });

    conn.on("data", (msg) => {
      if (settled) return;
      if (msg?.type !== "AUTH" || typeof msg.pin !== "string") {
        settled = true;
        clearTimeout(authTimer);
        sendAndClose(conn, { type: "REJECTED", reason: "Authentication required." });
        return;
      }

      settled = true;
      clearTimeout(authTimer);

      if (msg.pin !== sessionPin) {
        failedPinAttempts += 1;
        if (failedPinAttempts >= MAX_PIN_ATTEMPTS) {
          rotatePin("Too many invalid PIN attempts. Session PIN was rotated.");
          sendAndClose(conn, { type: "REJECTED", reason: "Too many invalid attempts. PIN rotated." });
        } else {
          sendAndClose(conn, { type: "REJECTED", reason: "Invalid PIN." });
        }
        return;
      }

      if (verifiedCallerId || pendingApproval) {
        sendAndClose(conn, { type: "REJECTED", reason: "Host is busy with another viewer." });
        return;
      }

      failedPinAttempts = 0;
      pendingApproval = { conn };
      approvalText.textContent = `Viewer (${conn.peer.slice(0, 10)}...) entered the correct PIN. Allow view, 2-way voice, and control?`;
      approvalBox.style.display = "block";
      setStatus("Waiting for your approval...");
    });
  });

  peer.on("call", (call) => {
    if (!combinedStream || call.peer !== verifiedCallerId || currentCall) {
      try { call.close(); } catch {}
      return;
    }

    currentCall = call;
    call.answer(combinedStream);

    call.on("stream", (viewerStream) => {
      if (call !== currentCall) return;
      remoteAudio.srcObject = viewerStream;
      setStatus("Live! Encrypted screen sharing & 2-way voice active.");
    });

    call.on("close", () => {
      if (call !== currentCall) return;
      teardownViewer("Call ended. Ready for a new viewer.");
    });

    call.on("error", (err) => {
      if (call !== currentCall) return;
      teardownViewer("Call error: " + (err?.message || "media failed"));
    });
  });
}

approveBtn.addEventListener("click", () => {
  if (!pendingApproval) return;
  const { conn } = pendingApproval;
  hideApprovalPrompt();
  if (!conn.open || !combinedStream) {
    sendAndClose(conn, { type: "REJECTED", reason: "Session unavailable." });
    return;
  }
  attachVerifiedViewerHandlers(conn);
  sendJson(conn, { type: "APPROVED" });
});

declineBtn.addEventListener("click", () => {
  if (!pendingApproval) return;
  const { conn } = pendingApproval;
  hideApprovalPrompt();
  sendAndClose(conn, { type: "REJECTED", reason: "Host declined the request." });
  setStatus("Viewer declined. Ready for a new viewer.");
});

refreshTabsBtn.addEventListener("click", () => {
  populateTabs().catch((err) => setStatus("Failed to list tabs: " + err.message, true));
});

shareBtn.addEventListener("click", async () => {
  const tabId = Number(targetTabEl.value);
  if (!tabId) {
    setStatus("Select a valid http(s) tab first.", true);
    return;
  }

  shareBtn.disabled = true;
  let micStream = null;
  let displayStream = null;

  try {
    micStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    rawStreams.push(micStream);

    const capture = await captureTargetTab(tabId);
    displayStream = capture.stream;
    rawStreams.push(displayStream);

    const attachRes = await chrome.runtime.sendMessage({ type: "ATTACH_DEBUGGER", tabId });
    if (!attachRes?.ok) {
      throw new Error(attachRes?.error || "Debugger attach failed");
    }
    attachedTabId = tabId;

    combinedStream = buildCombinedStream(displayStream, micStream);

    const [videoTrack] = displayStream.getVideoTracks();
    if (videoTrack) {
      videoTrack.addEventListener("ended", () => {
        if (combinedStream) stopSession("Screen sharing ended.");
      });
    }

    stopBtn.disabled = false;
    targetTabEl.disabled = true;
    refreshTabsBtn.disabled = true;

    const surface = videoTrack?.getSettings?.().displaySurface;
    if (!capture.usedTabCapture && surface && surface !== "browser") {
      setStatus("Ready! Note: shared surface is not a browser tab, so control targets the selected tab.");
    } else {
      setStatus("Ready! Share your Host ID and Session PIN with the viewer.");
    }
  } catch (err) {
    await stopSession("Error: " + (err?.message || "Failed to start sharing"), true);
  }
});

stopBtn.addEventListener("click", () => {
  stopSession("Session stopped.");
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "DEBUGGER_DETACHED" && msg.tabId === attachedTabId) {
    stopSession("Debugger detached (" + (msg.reason || "closed") + ").");
  }
});

window.addEventListener("beforeunload", () => {
  stopSession();
});

populateTabs().catch(() => {});
initPeer();
