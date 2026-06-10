chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.type !== "chat-status" || !message.payload) {
    return false;
  }

  const payload = message.payload;

  fetch("http://127.0.0.1:8765/chat-status", {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload)
  })
    .then(async (res) => {
      let data = null;
      try {
        data = await res.json();
      } catch {
        data = null;
      }

      if (!res.ok) {
        console.error("Bridge POST failed:", res.status, data);
        sendResponse({ ok: false, status: res.status, data });
        return;
      }

      sendResponse({ ok: true, data });
    })
    .catch((err) => {
      console.error("Bridge fetch error:", err);
      sendResponse({ ok: false, error: String(err) });
    });

  return true;
});