const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function makeBackground(search) {
  let onMessage;
  const browser = {
    runtime: {
      id: "extension-test-id",
      onMessage: { addListener(listener) { onMessage = listener; } },
    },
    downloads: { search },
  };
  const context = {
    browser,
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
    fetch,
    btoa,
    Uint8Array,
  };
  context.globalThis = context;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "..", "src", "background.js"), "utf8"), context);
  return (message, sender = {
    id: browser.runtime.id,
    frameId: 0,
    url: "https://chatgpt.com/c/test",
    tab: { id: 12, url: "https://chatgpt.com/c/test" },
  }) => new Promise(resolve => {
    const keepChannelOpen = onMessage(message, sender, resolve);
    if (keepChannelOpen !== true) resolve(undefined);
  });
}

test("download status confirms only the exact, recent completed file", async () => {
  const startedAt = Date.now();
  const dispatch = makeBackground(async () => [
    { filename: "/tmp/old-export.zip", startTime: new Date(startedAt - 60_000).toISOString(), state: "complete" },
    { filename: "/tmp/test-export.zip", startTime: new Date(startedAt + 500).toISOString(), state: "complete", bytesReceived: 4096 },
  ]);

  const result = await dispatch({ type: "cgx-download-status", filename: "test-export.zip", startedAt });
  assert.equal(result.ok, true);
  assert.equal(result.complete, true);
  assert.equal(result.bytesReceived, 4096);
});

test("download status reports browser interruptions", async () => {
  const startedAt = Date.now();
  const dispatch = makeBackground(async () => [
    { filename: "/tmp/test-export.json", startTime: new Date(startedAt).toISOString(), state: "interrupted", error: "FILE_FAILED" },
  ]);

  const result = await dispatch({ type: "cgx-download-status", filename: "test-export.json", startedAt });
  assert.equal(result.ok, false);
  assert.equal(result.error, "FILE_FAILED");
});

test("download status stays pending while the browser is writing", async () => {
  const startedAt = Date.now();
  const dispatch = makeBackground(async () => [
    { filename: "/tmp/test-export.zip", startTime: new Date(startedAt).toISOString(), state: "in_progress" },
  ]);

  const result = await dispatch({ type: "cgx-download-status", filename: "test-export.zip", startedAt });
  assert.equal(result.ok, true);
  assert.equal(result.pending, true);
});

test("download tracking rejects senders outside ChatGPT", async () => {
  let searched = false;
  const dispatch = makeBackground(async () => { searched = true; return []; });
  const result = await dispatch(
    { type: "cgx-download-status", filename: "test-export.zip", startedAt: Date.now() },
    { id: "extension-test-id", frameId: 0, url: "https://example.com", tab: { id: 12, url: "https://example.com" } },
  );

  assert.equal(result.ok, false);
  assert.match(result.error, /invalid sender/i);
  assert.equal(searched, false);
});

test("JEX confirmation follows the exact blob URL through Save As and filename collisions", async () => {
  const startedAt = Date.now();
  const blobUrl = "blob:https://chatgpt.com/first";
  const item = { startTime: new Date(startedAt).toISOString(), state: "complete" };
  let searchedUrl;
  const dispatch = makeBackground(async query => {
    searchedUrl = query.url;
    return [
      { ...item, filename: "test.jex", url: "blob:https://chatgpt.com/second", bytesReceived: 1 },
      { ...item, filename: "C:\\Downloads\\test (1).jex", url: blobUrl, bytesReceived: 1024 },
    ];
  });
  const msg = { type: "cgx-download-status", filename: "test.jex", startedAt, blobUrl };
  assert.equal((await dispatch(msg)).bytesReceived, 1024);
  assert.equal(searchedUrl, blobUrl);
  assert.equal((await dispatch({ ...msg, blobUrl: blobUrl + "x" })).pending, true);
});
