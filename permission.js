const msgEl = document.getElementById("msg");
const retryBtn = document.getElementById("retry-btn");

async function requestMic() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    for (const t of stream.getTracks()) t.stop();
    await chrome.runtime.sendMessage({ target: "background", type: "MIC_PERMISSION_GRANTED" });
    window.close();
  } catch (err) {
    msgEl.textContent = "Permission blocked or failed: " + (err?.message || "denied");
    retryBtn.style.display = "inline-block";
  }
}

retryBtn.addEventListener("click", requestMic);
requestMic();
