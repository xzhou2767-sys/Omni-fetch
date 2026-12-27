// Active-tab only background service worker: forwards user-triggered clip payloads
// exclusively to local 127.0.0.1 /api/clip with Bearer token.

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== 'OMNI_CLIP_SUBMIT') return false;
  (async () => {
    try {
      const cfg = await chrome.storage.local.get(['workbenchUrl', 'token']);
      const rawUrl = String(cfg.workbenchUrl || '').trim();
      let targetUrl = '';
      let token = String(cfg.token || '').trim();

      if (rawUrl) {
        const u = new URL(rawUrl);
        if (u.hostname !== '127.0.0.1' || u.protocol !== 'http:') {
          sendResponse({ ok: false, error: 'Refused non-loopback workbench URL' });
          return;
        }
        if (!token && u.hash.startsWith('#token=')) {
          token = u.hash.slice('#token='.length);
        }
        targetUrl = `http://127.0.0.1:${u.port}/api/clip`;
      }

      if (!targetUrl || !token) {
        sendResponse({ ok: false, error: 'Missing local workbench URL or Bearer token' });
        return;
      }

      const res = await fetch(targetUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(msg.payload),
      });
      const data = await res.json().catch(() => ({}));
      sendResponse({ ok: res.ok, status: res.status, data });
    } catch (err) {
      sendResponse({ ok: false, error: String(err?.message || err) });
    }
  })();
  return true;
});
