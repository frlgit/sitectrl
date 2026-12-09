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
const allowAudioEl = document.getElementById("allow-audio");
const allowScreenEl = document.getElementById("allow-screen");
const allowControlEl = document.getElementById("allow-control");
const localPreview = document.getElementById("local-preview");
const remoteAudio = document.getElementById("remote-audio");
const approvalBox = document.getElementById("approval-box");
const approvalText = document.getElementById("approval-text");
const approveBtn = document.getElementById("approve-btn");
const declineBtn = document.getElementById("decline-btn");

let peer = null;
let sessionPin = generateSessionPin();
let failedPinAttempts = 0;

let sessionActive = false;
let selectedTabId = null;
let attachedTabId = null;

let currentCall = null;
let dataConn = null;
let pendingApproval = null;
let verifiedCallerId = null;

let micStream = null;
let displayStream = null;
let combinedStream = null;
let audioCtx = null;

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

function sendMediaState() {
  if (!dataConn || !dataConn.open) return;
  sendJson(dataConn, {
    type: "MEDIA_STATE",
    audio: allowAudioEl.checked,
    screen: allowScreenEl.checked,
    control: allowControlEl.checked
  });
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

async function attachDebuggerToTab(tabId) {
  if (attachedTabId === tabId) return;
  const res = await chrome.runtime.sendMessage({ type: "ATTACH_DEBUGGER", tabId });
  if (!res?.ok) {
    throw new Error(res?.error || "Debugger attach failed");
  }
  attachedTabId = tabId;
}

async function detachDebugger() {
  const tabId = attachedTabId;
  attachedTabId = null;
  if (tabId == null) return;
  try {
    await chrome.runtime.sendMessage({ type: "DETACH_DEBUGGER", tabId });
  } catch {}
}

function stopStreamTracks(stream) {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try { track.stop(); } catch {}
  }
}

async function stopSession(statusMessage = "Session stopped.", isError = false) {
  sessionActive = false;
  selectedTabId = null;
  teardownViewer();

  stopStreamTracks(micStream);
  stopStreamTracks(displayStream);
  stopStreamTracks(combinedStream);
  micStream = null;
  displayStream = null;
  combinedStream = null;

  localPreview.srcObject = null;
  localPreview.style.display = "none";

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

async function rebuildCombinedStream() {
  if (audioCtx) {
    try { await audioCtx.close(); } catch {}
    audioCtx = null;
  }

  const videoTracks = displayStream ? displayStream.getVideoTracks() : [];
  for (const t of videoTracks) t.enabled = allowScreenEl.checked;

  const displayAudioTracks = displayStream ? displayStream.getAudioTracks() : [];
  const micAudioTracks = micStream ? micStream.getAudioTracks() : [];
  for (const t of [...displayAudioTracks, ...micAudioTracks]) {
    t.enabled = allowAudioEl.checked;
  }

  let audioTracks = [];
  if (displayAudioTracks.length > 0 && micAudioTracks.length > 0) {
    audioCtx = new AudioContext();
    const dest = audioCtx.createMediaStreamDestination();
    audioCtx.createMediaStreamSource(new MediaStream(micAudioTracks)).connect(dest);
    audioCtx.createMediaStreamSource(new MediaStream(displayAudioTracks)).connect(dest);
    audioTracks = dest.stream.getAudioTracks();
  } else {
    audioTracks = [...micAudioTracks, ...displayAudioTracks];
  }

  for (const t of audioTracks) t.enabled = allowAudioEl.checked;

  combinedStream = new MediaStream([...videoTracks, ...audioTracks]);

  if (displayStream && videoTracks.length > 0) {
    localPreview.srcObject = displayStream;
    localPreview.style.display = "block";
    localPreview.play().catch(() => {});
  } else {
    localPreview.srcObject = null;
    localPreview.style.display = "none";
  }
}

async function captureTargetTab(tabId) {
  const requestedTabId = Number(new URLSearchParams(location.search).get("tabId"));
  const wantAudio = allowAudioEl.checked;

  let stream = null;
  let usedTabCapture = false;

  if (chrome.tabCapture?.getMediaStreamId && tabId === requestedTabId) {
    try {
      const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
      const constraints = {
        video: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId } },
        audio: wantAudio ? { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId } } : false
      };
      stream = await navigator.mediaDevices.getUserMedia(constraints);
      usedTabCapture = true;
    } catch {
      stream = null;
    }
  }

  if (!stream) {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: 30 },
      audio: wantAudio,
      preferCurrentTab: false
    });
  }

  const [videoTrack] = stream.getVideoTracks();
  if (videoTrack) {
    videoTrack.addEventListener("ended", () => {
      if (!sessionActive) return;
      stopStreamTracks(displayStream);
      displayStream = null;
      allowScreenEl.checked = false;
      rebuildCombinedStream().then(() => {
        sendMediaState();
        if (verifiedCallerId) startMediaCallToViewer();
        setStatus("Screen sharing ended.");
      });
    });
  }

  return { stream, usedTabCapture };
}

function startMediaCallToViewer() {
  const prevCall = currentCall;
  currentCall = null;
  try { prevCall?.close(); } catch {}

  if (!sessionActive || !verifiedCallerId || !combinedStream || combinedStream.getTracks().length === 0) {
    if (verifiedCallerId) setStatus("Live! Control-only session active.");
    return;
  }

  const call = peer.call(verifiedCallerId, combinedStream);
  currentCall = call;

  call.on("stream", (viewerStream) => {
    if (call !== currentCall) return;
    remoteAudio.srcObject = viewerStream;
    remoteAudio.muted = !allowAudioEl.checked;
    remoteAudio.play().catch(() => {});
    setStatus("Live! Viewer connected.");
  });

  call.on("close", () => {
    if (call !== currentCall) return;
    teardownViewer("Call ended. Ready for a new viewer.");
  });

  call.on("error", (err) => {
    if (call !== currentCall) return;
    teardownViewer("Call error: " + (err?.message || "media failed"));
  });
}

function attachVerifiedViewerHandlers(conn) {
  verifiedCallerId = conn.peer;
  dataConn = conn;
  setStatus("Viewer approved! Starting media stream...");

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
    if (!sessionActive) shareBtn.disabled = false;
    setStatus("Pick a tab, choose options, and start session.");
  });

  peer.on("error", (err) => {
    setStatus("Peer error: " + (err?.message || err?.type || "unknown"), true);
  });

  peer.on("disconnected", () => {
    if (!sessionActive) shareBtn.disabled = true;
    setStatus("Disconnected from signaling server.", true);
  });

  peer.on("connection", (conn) => {
    if (!sessionActive) {
      sendAndClose(conn, { type: "REJECTED", reason: "Host has not started a session." });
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
      approvalText.textContent = `Viewer (${conn.peer.slice(0, 10)}...) entered the correct PIN. Allow access?`;
      approvalBox.style.display = "block";
      setStatus("Waiting for your approval...");
    });
  });
}

approveBtn.addEventListener("click", () => {
  if (!pendingApproval) return;
  const { conn } = pendingApproval;
  hideApprovalPrompt();
  if (!conn.open || !sessionActive) {
    sendAndClose(conn, { type: "REJECTED", reason: "Session unavailable." });
    return;
  }
  attachVerifiedViewerHandlers(conn);
  sendJson(conn, {
    type: "APPROVED",
    audio: allowAudioEl.checked,
    screen: allowScreenEl.checked,
    control: allowControlEl.checked
  });
  startMediaCallToViewer();
});

declineBtn.addEventListener("click", () => {
  if (!pendingApproval) return;
  const { conn } = pendingApproval;
  hideApprovalPrompt();
  sendAndClose(conn, { type: "REJECTED", reason: "Host declined the request." });
  setStatus("Viewer declined. Ready for a new viewer.");
});

allowAudioEl.addEventListener("change", async () => {
  remoteAudio.muted = !allowAudioEl.checked;
  if (!sessionActive) return;

  if (allowAudioEl.checked && !micStream) {
    try {
      micStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      await rebuildCombinedStream();
      if (verifiedCallerId) startMediaCallToViewer();
    } catch (err) {
      allowAudioEl.checked = false;
      remoteAudio.muted = true;
      setStatus("Microphone error: " + (err?.message || "permission denied"), true);
      return;
    }
  } else {
    for (const t of [
      ...(micStream ? micStream.getAudioTracks() : []),
      ...(displayStream ? displayStream.getAudioTracks() : []),
      ...(combinedStream ? combinedStream.getAudioTracks() : [])
    ]) {
      t.enabled = allowAudioEl.checked;
    }
  }

  sendMediaState();
});

allowScreenEl.addEventListener("change", async () => {
  if (!sessionActive) return;

  if (allowScreenEl.checked && !displayStream) {
    try {
      const capture = await captureTargetTab(selectedTabId);
      displayStream = capture.stream;
      await rebuildCombinedStream();
      if (verifiedCallerId) startMediaCallToViewer();
    } catch (err) {
      allowScreenEl.checked = false;
      setStatus("Screen capture error: " + (err?.message || "cancelled"), true);
      return;
    }
  } else {
    for (const t of [
      ...(displayStream ? displayStream.getVideoTracks() : []),
      ...(combinedStream ? combinedStream.getVideoTracks() : [])
    ]) {
      t.enabled = allowScreenEl.checked;
    }
  }

  sendMediaState();
});

allowControlEl.addEventListener("change", async () => {
  if (!sessionActive) return;

  if (allowControlEl.checked) {
    try {
      await attachDebuggerToTab(selectedTabId);
    } catch (err) {
      allowControlEl.checked = false;
      setStatus("Debugger attach failed: " + (err?.message || "error"), true);
      return;
    }
  } else {
    await detachDebugger();
  }

  sendMediaState();
});

refreshTabsBtn.addEventListener("click", () => {
  populateTabs().catch((err) => setStatus("Failed to list tabs: " + err.message, true));
});

shareBtn.addEventListener("click", async () => {
  if (!allowAudioEl.checked && !allowScreenEl.checked && !allowControlEl.checked) {
    setStatus("Enable at least one option (Audio, Screen Share, or Screen Control).", true);
    return;
  }

  const tabId = Number(targetTabEl.value);
  if ((allowScreenEl.checked || allowControlEl.checked) && !tabId) {
    setStatus("Select a valid http(s) tab first.", true);
    return;
  }

  shareBtn.disabled = true;
  selectedTabId = tabId || null;

  try {
    if (allowAudioEl.checked) {
      micStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    }

    let usedTabCapture = true;
    if (allowScreenEl.checked) {
      const capture = await captureTargetTab(selectedTabId);
      displayStream = capture.stream;
      usedTabCapture = capture.usedTabCapture;
    }

    if (allowControlEl.checked) {
      await attachDebuggerToTab(selectedTabId);
    }

    await rebuildCombinedStream();
    sessionActive = true;

    stopBtn.disabled = false;
    targetTabEl.disabled = true;
    refreshTabsBtn.disabled = true;

    const surface = displayStream?.getVideoTracks()?.[0]?.getSettings?.().displaySurface;
    if (allowScreenEl.checked && !usedTabCapture && surface && surface !== "browser") {
      setStatus("Ready! Note: shared surface is not a browser tab, so control targets the selected tab.");
    } else {
      setStatus("Ready! Share your Host ID and Session PIN with the viewer.");
    }
  } catch (err) {
    await stopSession("Error: " + (err?.message || "Failed to start session"), true);
  }
});

stopBtn.addEventListener("click", () => {
  stopSession("Session stopped.");
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "DEBUGGER_DETACHED" && msg.tabId === attachedTabId) {
    attachedTabId = null;
    if (sessionActive) {
      allowControlEl.checked = false;
      sendMediaState();
      setStatus("Remote control stopped: debugger detached (" + (msg.reason || "closed") + ").");
    }
  }
});

window.addEventListener("beforeunload", () => {
  stopSession();
});

populateTabs().catch(() => {});
initPeer();
