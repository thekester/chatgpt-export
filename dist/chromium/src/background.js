// Downloads media hosted outside ChatGPT after the user grants optional host
// access. The background validates the sender and URL independently because a
// page message must never be treated as authority to fetch arbitrary URLs.
const api = globalThis.browser ?? globalThis.chrome;
const FETCH_TIMEOUT_MS = 20000;
const MAX_FETCH_URL_LENGTH = 16384;
const CHAT_ORIGINS = new Set(["https://chatgpt.com", "https://chat.openai.com"]);
function downloadBasename(value) {
  return String(value || "").split(/[\\/]/).pop() || "";
}

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function validChatSender(sender) {
  if (!sender || sender.id !== api.runtime.id || !sender.tab || sender.tab.id == null) return false;
  if (sender.frameId != null && sender.frameId !== 0) return false;
  for (const candidate of [sender.url, sender.tab.url]) {
    if (typeof candidate !== "string") continue;
    try {
      if (CHAT_ORIGINS.has(new URL(candidate).origin)) return true;
    } catch (_) {}
  }
  return false;
}

function parseExternalUrl(value) {
  if (typeof value !== "string" || value.length > MAX_FETCH_URL_LENGTH) return null;
  try {
    const url = new URL(value);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return null;
    return url;
  } catch (_) {
    return null;
  }
}

async function hasExternalMediaPermission() {
  if (!api.permissions?.contains) return false;
  try {
    // The popup currently exposes one explicit, optional "Allow external
    // media" grant (<all_urls>). Check the same grant here before every fetch.
    return await api.permissions.contains({ origins: ["<all_urls>"] });
  } catch (_) {
    return false;
  }
}

api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === "cgx-download-status") {
    if (!validChatSender(sender)) {
      sendResponse({ ok: false, error: "Download tracking rejected: invalid sender." });
      return false;
    }
    if (!api.downloads?.search) {
      sendResponse({ ok: false, unavailable: true, error: "The browser does not expose download completion events." });
      return false;
    }
    const filename = downloadBasename(msg.filename);
    const startedAt = Number(msg.startedAt);
    if (!filename || filename.length > 240 || !Number.isFinite(startedAt)) {
      sendResponse({ ok: false, error: "Download tracking details are invalid." });
      return false;
    }
    // Firefox and Chromium can rename a download on collision or Save As.
    // The unique object URL survives renaming and cannot match an older export.
    const blobUrl = msg.blobUrl;
    if (blobUrl != null && (typeof blobUrl !== "string" || !blobUrl.startsWith("blob:") || blobUrl.length > 512)) {
      sendResponse({ ok: false, error: "Invalid download URL." });
      return false;
    }
    const query = blobUrl ? { url: blobUrl } : { query: [filename] };
    Promise.resolve(api.downloads.search({ ...query, orderBy: ["-startTime"], limit: 20 }))
      .then(items => {
        const matches = (Array.isArray(items) ? items : []).filter(item =>
          (blobUrl ? item.url === blobUrl : downloadBasename(item.filename) === filename) &&
          (Date.parse(item.startTime || "") || 0) >= startedAt - 3000)
          .sort((a, b) => (Date.parse(b.startTime || "") || 0) - (Date.parse(a.startTime || "") || 0));
        const item = matches[0];
        if (!item || item.state === "in_progress") {
          sendResponse({ ok: true, pending: true });
          return;
        }
        if (item.state === "complete") {
          sendResponse({ ok: true, complete: true, bytesReceived: item.bytesReceived || 0 });
          return;
        }
        sendResponse({ ok: false, error: item.error || "The browser interrupted the download." });
      })
      .catch(() => sendResponse({ ok: false, error: "Could not inspect the browser download status." }));
    return true;
  }
  if (!msg || msg.type !== "cgx-fetch") return false;
  if (!validChatSender(sender)) {
    sendResponse({ ok: false, error: "External media request rejected: invalid sender." });
    return false;
  }
  const url = parseExternalUrl(msg.url);
  if (!url) {
    sendResponse({ ok: false, error: "External media request rejected: invalid URL." });
    return false;
  }

  (async () => {
    if (!(await hasExternalMediaPermission())) {
      sendResponse({ ok: false, error: "External media access is not enabled for this host." });
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(url.href, {
        credentials: "omit",
        referrerPolicy: "no-referrer",
        // ChatGPT asset URLs commonly redirect to a signed CDN URL. The user
        // explicitly granted optional access to external media, so follow the
        // redirect without cookies/referrer and validate the final URL too.
        redirect: "follow",
        signal: controller.signal,
      });
      if (!parseExternalUrl(res.url || url.href)) {
        sendResponse({ ok: false, error: "Download redirected to an unsupported URL." });
        return;
      }
      if (!res.ok) {
        sendResponse({ ok: false, error: `HTTP ${res.status}`, status: res.status });
        return;
      }
      const type = res.headers.get("content-type") || "";
      const contentLength = Number(res.headers.get("content-length")) || null;
      const buffer = await res.arrayBuffer();
      sendResponse({ ok: true, type, status: res.status, contentLength, encoding: res.headers.get("content-encoding"), data: toBase64(buffer) });
    } catch (e) {
      // Avoid reflecting signed query strings or other private URL data in logs/UI.
      const message = e?.name === "AbortError" ? "Request timed out" : e?.name === "TypeError" ? "Request blocked (network, permission, or redirect)" : "Download failed";
      const code = e?.name === "AbortError" ? "network_timeout" : e?.name === "TypeError" ? "network_error" : "download_error";
      sendResponse({ ok: false, error: message, code, status: null });
    } finally {
      clearTimeout(timer);
    }
  })();
  return true;
});
