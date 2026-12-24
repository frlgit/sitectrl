const MAX_PIN_ATTEMPTS = 5;
const AUTH_TIMEOUT_MS = 10000;
const PEER_OPEN_TIMEOUT_MS = 12000;
const ICE_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
  { urls: "stun:stun2.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" }
  // Public open-relay TURN credentials are no longer active; add your own TURN (e.g. Metered/coturn) here if needed:
  // { urls: "turns:your-turn-host:443?transport=tcp", username: "...", credential: "..." }
];
const VALID_MOUSE_EVENTS = new Set(["mousePressed", "mouseReleased", "mouseMoved", "mouseWheel"]);
const VALID_MOUSE_BUTTONS = new Set(["left", "middle", "right"]);
const VALID_KEY_EVENTS = new Set(["keyDown", "keyUp", "char"]);

const remoteAudio = document.getElementById("remote-audio");

let peer = null;
let peerId = null;
let sessionPin = null;
let failedPinAttempts = 0;

let sessionActive = false;
let isStarting = false;
let sharedTabId = null;
let hostViewport = null;
let statusMessage = "Click Start Session to generate Host ID & PIN.";
let statusIsError = false;
let needsMicPermission = false;

let micEnabled = false;
let screenEnabled = false;
let controlEnabled = false;

let currentCall = null;
let dataConn = null;
let pendingApproval = null;
let verifiedCallerId = null;
let connectedClient = null;

let micStream = null;
let displayStream = null;
let combinedStream = null;
let audioCtx = null;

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

function sanitizeClientName(raw) {
  if (typeof raw !== "string") return "Viewer";
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 32);
  return cleaned || "Viewer";
}

function buildState() {
  return {
    peerId,
    sessionPin,
    status: statusMessage,
    isError: statusIsError,
    sessionActive,
    isStarting,
    sharedTabId,
    mic: micEnabled,
    screen: screenEnabled,
    control: controlEnabled,
    viewerConnected: Boolean(verifiedCallerId),
    connectedClient,
    pendingViewerId: pendingApproval ? pendingApproval.conn.peer : null,
    pendingViewerName: pendingApproval ? pendingApproval.name : null,
    needsMicPermission
  };
}

function publishState() {
  chrome.runtime.sendMessage({
    target: "background",
    type: "OFFSCREEN_STATE",
    state: buildState()
  }).catch(() => {});
}

function setStatus(message, isError = false) {
  statusMessage = message;
  statusIsError = isError;
  publishState();
}

function rotatePin(reason) {
  sessionPin = generateSessionPin();
  failedPinAttempts = 0;
  setStatus(reason, true);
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

function sendMediaStateToViewer() {
  if (!dataConn || !dataConn.open) return;
  sendJson(dataConn, {
    type: "MEDIA_STATE",
    mic: micEnabled,
    screen: screenEnabled,
    control: controlEnabled
  });
}

function stopStreamTracks(stream) {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try { track.stop(); } catch {}
  }
}

function teardownViewer(message, isError = false) {
  const oldCall = currentCall;
  const oldConn = dataConn;
  const oldPending = pendingApproval?.conn;
  currentCall = null;
  dataConn = null;
  pendingApproval = null;
  verifiedCallerId = null;
  connectedClient = null;
  remoteAudio.srcObject = null;

  try { oldPending?.close(); } catch {}
  try { oldCall?.close(); } catch {}
  try { oldConn?.close(); } catch {}

  if (message) setStatus(message, isError);
  else publishState();
}

async function stopSession(message = "Session stopped.", isError = false) {
  isStarting = false;
  sessionActive = false;
  sharedTabId = null;
  hostViewport = null;
  micEnabled = false;
  screenEnabled = false;
  controlEnabled = false;
  teardownViewer();

  const oldPeer = peer;
  peer = null;
  peerId = null;
  sessionPin = null;
  failedPinAttempts = 0;
  try { oldPeer?.destroy(); } catch {}

  stopStreamTracks(micStream);
  stopStreamTracks(displayStream);
  stopStreamTracks(combinedStream);
  micStream = null;
  displayStream = null;
  combinedStream = null;

  if (audioCtx) {
    try { await audioCtx.close(); } catch {}
    audioCtx = null;
  }

  setStatus(message, isError);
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

async function rebuildCombinedStream() {
  if (audioCtx) {
    try { await audioCtx.close(); } catch {}
    audioCtx = null;
  }

  const videoTracks = displayStream ? displayStream.getVideoTracks() : [];
  for (const t of videoTracks) t.enabled = screenEnabled;

  const displayAudioTracks = displayStream ? displayStream.getAudioTracks() : [];
  const micAudioTracks = micStream ? micStream.getAudioTracks() : [];
  for (const t of micAudioTracks) t.enabled = micEnabled;

  audioCtx = new AudioContext();
  audioCtx.resume().catch(() => {});
  const dest = audioCtx.createMediaStreamDestination();

  // Keepalive silent track ensures m=audio exists so the client can always toggle its mic
  const osc = audioCtx.createOscillator();
  const silence = audioCtx.createGain();
  silence.gain.value = 0;
  osc.connect(silence);
  silence.connect(dest);
  osc.start();

  if (micAudioTracks.length > 0) {
    audioCtx.createMediaStreamSource(new MediaStream(micAudioTracks)).connect(dest);
  }
  if (displayAudioTracks.length > 0) {
    const tabAudioSrc = audioCtx.createMediaStreamSource(new MediaStream(displayAudioTracks));
    tabAudioSrc.connect(dest);
    // Route captured tab audio back to local speakers so tabCapture doesn't mute the tab for the host
    tabAudioSrc.connect(audioCtx.destination);
  }

  combinedStream = new MediaStream([...videoTracks, ...dest.stream.getAudioTracks()]);
}

async function captureTabStream(streamId, viewport = null) {
  let stream = null;
  if (viewport?.width > 0 && viewport?.height > 0) {
    const scale = Math.min(1, 1920 / viewport.width, 1080 / viewport.height);
    const w = Math.max(320, Math.round(viewport.width * scale) & ~1);
    const h = Math.max(240, Math.round(viewport.height * scale) & ~1);
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: {
          mandatory: {
            chromeMediaSource: "tab",
            chromeMediaSourceId: streamId,
            minWidth: w,
            maxWidth: w,
            minHeight: h,
            maxHeight: h
          }
        },
        audio: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId } }
      });
    } catch {
      stream = null;
    }
  }

  if (!stream) {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId } },
      audio: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId } }
    });
  }

  const [videoTrack] = stream.getVideoTracks();
  if (videoTrack) {
    videoTrack.addEventListener("ended", () => {
      if (!sessionActive) return;
      stopStreamTracks(displayStream);
      displayStream = null;
      screenEnabled = false;
      rebuildCombinedStream().then(() => {
        sendMediaStateToViewer();
        if (verifiedCallerId) startMediaCallToViewer();
        setStatus("Screen capture ended.");
      });
    });
  }
  return stream;
}

async function tryCaptureMic() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    needsMicPermission = false;
    return stream;
  } catch (err) {
    const name = err?.name || "";
    if (name === "NotAllowedError" || name === "PermissionDeniedError") {
      needsMicPermission = true;
    }
    throw err;
  }
}

function watchIceConnection(pc, isMatch) {
  if (!pc) return;
  pc.addEventListener("iceconnectionstatechange", () => {
    if (!isMatch()) return;
    if (pc.iceConnectionState === "failed") {
      teardownViewer("ICE failed — direct P2P blocked by NAT/firewall.", true);
    }
  });
}

function startMediaCallToViewer() {
  const prevCall = currentCall;
  currentCall = null;
  try { prevCall?.close(); } catch {}

  if (!sessionActive || !verifiedCallerId || !combinedStream || combinedStream.getTracks().length === 0) {
    return;
  }

  const call = peer.call(verifiedCallerId, combinedStream);
  currentCall = call;
  watchIceConnection(call.peerConnection, () => call === currentCall);

  call.on("stream", (viewerStream) => {
    if (call !== currentCall) return;
    remoteAudio.srcObject = viewerStream;
    remoteAudio.muted = false;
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

function forwardInput(msg) {
  if (!controlEnabled || sharedTabId == null) return;
  const payload = sanitizeInputEvent(msg);
  if (!payload) return;
  chrome.runtime.sendMessage({
    target: "background",
    type: "INPUT_EVENT",
    tabId: sharedTabId,
    payload
  }).catch(() => {});
}

function attachVerifiedViewerHandlers(conn, name) {
  verifiedCallerId = conn.peer;
  connectedClient = { id: conn.peer, name: sanitizeClientName(name) };
  dataConn = conn;
  setStatus(`${connectedClient.name} approved! Starting media stream...`);
  watchIceConnection(conn.peerConnection, () => conn === dataConn);

  conn.on("data", (msg) => {
    if (conn !== dataConn) return;
    forwardInput(msg);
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

function createPeerSession() {
  if (typeof Peer === "undefined") {
    return Promise.reject(new Error("Missing peerjs.min.js in extension folder."));
  }

  const oldPeer = peer;
  peer = null;
  peerId = null;
  try { oldPeer?.destroy(); } catch {}

  return new Promise((resolve, reject) => {
    const p = new Peer({ config: { iceServers: ICE_SERVERS } });
    peer = p;
    let opened = false;

    const openTimer = setTimeout(() => {
      if (opened) return;
      try { p.destroy(); } catch {}
      if (peer === p) peer = null;
      reject(new Error("Timed out connecting to signaling server."));
    }, PEER_OPEN_TIMEOUT_MS);

    p.on("open", (id) => {
      if (peer !== p) return;
      opened = true;
      clearTimeout(openTimer);
      peerId = id;
      resolve(id);
    });

    p.on("error", (err) => {
      if (peer !== p) return;
      const msg = "Peer error: " + (err?.message || err?.type || "unknown");
      if (!opened) {
        clearTimeout(openTimer);
        reject(new Error(msg));
      } else {
        setStatus(msg, true);
      }
    });

    p.on("disconnected", () => {
      if (peer !== p) return;
      if (sessionActive) setStatus("Disconnected from signaling server.", true);
    });

    p.on("connection", (conn) => {
      if (peer !== p || !sessionActive) {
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
          pendingApproval = null;
          setStatus("Viewer cancelled before approval.");
        }
      });

      conn.on("error", () => {
        clearTimeout(authTimer);
        if (pendingApproval?.conn === conn) {
          pendingApproval = null;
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

        const clientName = sanitizeClientName(msg.name);
        failedPinAttempts = 0;
        pendingApproval = { conn, name: clientName };
        setStatus(`${clientName} entered the right PIN — approve or decline.`);
      });
    });
  });
}

async function handleStartSession({ tabId, streamId, mic, screen, control, viewport }) {
  if (sessionActive || isStarting) {
    return { ok: false, error: "Only one host session is allowed at a time." };
  }

  isStarting = true;
  micEnabled = !!mic;
  screenEnabled = !!screen;
  controlEnabled = !!control;
  sharedTabId = tabId;
  hostViewport = viewport || null;
  sessionPin = generateSessionPin();
  failedPinAttempts = 0;
  setStatus("Generating Host ID & starting session...");

  try {
    await createPeerSession();
  } catch (err) {
    await stopSession(err?.message || "Failed to generate Host ID.", true);
    return { ok: false, error: statusMessage };
  }
  if (!isStarting) {
    await stopSession();
    return { ok: false, error: "Session cancelled." };
  }

  let micNotice = false;
  if (micEnabled) {
    try {
      micStream = await tryCaptureMic();
    } catch {
      micEnabled = false;
      micNotice = true;
    }
  }
  if (!isStarting) {
    await stopSession();
    return { ok: false, error: "Session cancelled." };
  }

  if (screenEnabled && streamId) {
    try {
      displayStream = await captureTabStream(streamId, hostViewport);
    } catch (err) {
      await stopSession("Tab capture failed: " + (err?.message || "error"), true);
      return { ok: false, error: statusMessage };
    }
  }
  if (!isStarting) {
    await stopSession();
    return { ok: false, error: "Session cancelled." };
  }

  await rebuildCombinedStream();
  isStarting = false;
  sessionActive = true;

  if (micNotice && needsMicPermission) {
    setStatus("Session live (mic needs permission — click Grant Mic).", true);
  } else {
    setStatus("Ready! Share Host ID & PIN with the viewer.");
  }
  return { ok: true };
}

async function handleSetMic({ enabled }) {
  micEnabled = !!enabled;
  if (!sessionActive) {
    publishState();
    return { ok: true };
  }

  if (micEnabled && !micStream) {
    try {
      micStream = await tryCaptureMic();
      await rebuildCombinedStream();
      if (verifiedCallerId) startMediaCallToViewer();
      setStatus(verifiedCallerId ? "Live! Viewer connected." : "Mic enabled.");
    } catch (err) {
      micEnabled = false;
      setStatus(
        needsMicPermission
          ? "Click 'Grant Mic' to allow microphone access."
          : "Mic error: " + (err?.message || "unavailable"),
        true
      );
    }
  } else if (micStream) {
    for (const t of micStream.getAudioTracks()) {
      t.enabled = micEnabled;
    }
    publishState();
  } else {
    publishState();
  }

  sendMediaStateToViewer();
  return { ok: true };
}

async function handleSetScreen({ enabled, streamId }) {
  screenEnabled = !!enabled;
  if (!sessionActive) {
    publishState();
    return { ok: true };
  }

  if (screenEnabled && !displayStream) {
    if (!streamId) {
      screenEnabled = false;
      setStatus("Click the extension icon on the target tab to enable screen share.", true);
      return { ok: false };
    }
    try {
      displayStream = await captureTabStream(streamId, hostViewport);
      await rebuildCombinedStream();
      if (verifiedCallerId) startMediaCallToViewer();
    } catch (err) {
      screenEnabled = false;
      setStatus("Screen capture error: " + (err?.message || "failed"), true);
      return { ok: false };
    }
  } else if (displayStream) {
    for (const t of [
      ...displayStream.getVideoTracks(),
      ...(combinedStream ? combinedStream.getVideoTracks() : [])
    ]) {
      t.enabled = screenEnabled;
    }
  }

  sendMediaStateToViewer();
  publishState();
  return { ok: true };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== "offscreen") return false;

  if (msg.type === "OFFSCREEN_GET_STATE") {
    sendResponse(buildState());
    return false;
  }

  if (msg.type === "OFFSCREEN_START_SESSION") {
    handleStartSession(msg)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err?.message || "Start failed" }));
    return true;
  }

  if (msg.type === "OFFSCREEN_STOP_SESSION") {
    stopSession(msg.reason || "Session stopped.", !!msg.isError)
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.type === "OFFSCREEN_SET_MIC") {
    handleSetMic(msg)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err?.message || "Mic error" }));
    return true;
  }

  if (msg.type === "OFFSCREEN_SET_SCREEN") {
    handleSetScreen(msg)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err?.message || "Screen error" }));
    return true;
  }

  if (msg.type === "OFFSCREEN_SET_CONTROL") {
    controlEnabled = !!msg.enabled;
    sendMediaStateToViewer();
    if (sessionActive && msg.reason) setStatus(msg.reason);
    else publishState();
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "OFFSCREEN_HOST_CURSOR") {
    if (sessionActive && dataConn?.open && typeof msg.cursor === "string") {
      sendJson(dataConn, { type: "CURSOR", cursor: msg.cursor });
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "OFFSCREEN_HOST_VIEWPORT") {
    if (Number.isFinite(msg.viewport?.width) && msg.viewport.width > 0 && Number.isFinite(msg.viewport?.height) && msg.viewport.height > 0) {
      hostViewport = { width: msg.viewport.width, height: msg.viewport.height };
      if (sessionActive && dataConn?.open) {
        sendJson(dataConn, { type: "HOST_VIEWPORT", width: hostViewport.width, height: hostViewport.height });
      }
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "OFFSCREEN_APPROVE_VIEWER") {
    if (!pendingApproval) {
      sendResponse({ ok: false });
      return false;
    }
    const { conn, name } = pendingApproval;
    pendingApproval = null;
    if (!conn.open || !sessionActive) {
      sendAndClose(conn, { type: "REJECTED", reason: "Session unavailable." });
      publishState();
      sendResponse({ ok: false });
      return false;
    }
    attachVerifiedViewerHandlers(conn, name);
    sendJson(conn, {
      type: "APPROVED",
      mic: micEnabled,
      screen: screenEnabled,
      control: controlEnabled,
      viewport: hostViewport
    });
    startMediaCallToViewer();
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "OFFSCREEN_DECLINE_VIEWER") {
    if (pendingApproval) {
      const { conn } = pendingApproval;
      pendingApproval = null;
      sendAndClose(conn, { type: "REJECTED", reason: "Host declined the request." });
      setStatus("Viewer declined. Ready for a new viewer.");
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "OFFSCREEN_DISCONNECT_VIEWER") {
    if (verifiedCallerId || dataConn || currentCall) {
      if (dataConn?.open) {
        sendAndClose(dataConn, { type: "REJECTED", reason: "Disconnected by host." });
      }
      teardownViewer("Viewer disconnected by host. Ready for a new viewer.");
    }
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
