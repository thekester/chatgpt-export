const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");

const webp = Buffer.from("UklGRjoAAABXRUJQVlA4IC4AAADQAQCdASoCAAIAAUAmJaACdLoB+AADsAD+82mX/mwIGaH0wf+mkeNI8aR8poAA", "base64");
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGNkaGBgYGBgYmBgYGBgAAAGKgCE5tEtPAAAAABJRU5ErkJggg==", "base64");
const zip = Buffer.from("504b0506" + "00".repeat(18), "hex");

// Exercise the public content-script message handler with same-origin responses.
// Model a restricted page buffer without claiming to emulate Firefox itself.
async function exportFixture({ images = [], files = [], format = "html", sandbox = false, restricted = false,
    text, intercept, history = false, confirmed = true, missingId = false, options = {} }) {
  let listener, archive, filename, tracking;
  const progress = [], requests = [], writes = [], storage = {};
  const pageBuffers = new WeakSet();
  class Bytes extends Uint8Array {
    subarray(...args) {
      if (restricted && pageBuffers.has(this.buffer)) throw new Error("Restricted page buffer");
      return super.subarray(...args);
    }
  }
  const message = {
    id: missingId ? undefined : "turn", author: { role: "assistant" },
    content: { content_type: "multimodal_text", parts: [
      text ?? (sandbox ? "[XXX_v1.1](sandbox:/mnt/data/XXX_v1.1.zip)" : "Example"),
      ...images.map((_, i) => ({ content_type: "image_asset_pointer", asset_pointer: "file-service://img" + i })),
    ] },
    metadata: { attachments: files.map(({ name, type, data, size }, i) => ({
      id: "file" + i, name, mime_type: type, file_size: size ?? data.length,
    })) },
  };
  const assets = new Map([...images.map((v, i) => ["img" + i, v]), ...files.map((v, i) => ["file" + i, v])]);
  async function fetch(url, init = {}) {
    const request = new URL(url, "https://chatgpt.com");
    requests.push(request);
    if ((init.method || "GET") !== "GET") {
      writes.push(init.method);
      return Response.json({});
    }
    const custom = intercept?.(request);
    if (custom) return custom;
    const { pathname, searchParams } = new URL(url, "https://chatgpt.com");
    const id = pathname.split("/").pop();
    if (pathname === "/api/auth/session") return Response.json({ account: { id: "mock" } });
    if (pathname === "/backend-api/conversations") return Response.json({ items: [{ id: "fixture1", title: "Test 日本語" }] });
    if (pathname === "/backend-api/conversation/fixture1") return Response.json({
      title: "Test 日本語", current_node: "turn", mapping: { turn: { message } },
    });
    if (pathname.startsWith("/backend-api/files/download/") && searchParams.get("inline") === "false")
      return Response.json({ download_url: "/asset/" + id });
    const asset = pathname.includes("/download_from_sandbox/") ? { type: "application/zip", data: zip } : assets.get(id);
    if (!asset) throw new Error("Unexpected request");
    const response = new Response(asset.data, { headers: { "content-type": asset.type } });
    const buffer = await response.arrayBuffer();
    pageBuffers.add(buffer);
    response.arrayBuffer = async () => buffer;
    return response;
  }
  const context = vm.createContext({
    browser: { storage: { local: { get: async () => storage, set: async value => Object.assign(storage, value) } }, runtime: {
      onMessage: { addListener(fn) { listener = fn; } },
      async sendMessage(msg) {
        if (msg.type === "cgx-progress") progress.push(msg.percent);
        if (msg.type === "cgx-download-status") { tracking = msg; return confirmed ? { ok: true, complete: true } : { unavailable: true }; }
      },
    } },
    location: new URL("https://chatgpt.com/c/fixture1"), fetch, crypto: webcrypto,
    TextEncoder, TextDecoder, URLSearchParams, Blob, Uint8Array: Bytes, AbortController, btoa, atob,
    URL: class extends URL { static createObjectURL(blob) { archive = blob; return "blob:https://chatgpt.com/mock"; } },
    document: { cookie: "", querySelectorAll: () => [], body: { appendChild() {} },
      createElement: () => ({ click() { filename = this.download; }, remove() {} }) },
    addEventListener() {}, setInterval, clearInterval,
    setTimeout(fn, ms) { return ms === 30000 ? setTimeout(fn, ms).unref() : setTimeout(fn, ms); },
  });
  for (const file of ["lib/marked.umd.js", "src/zip.js", "src/render.js", "src/content.js"])
    vm.runInContext(fs.readFileSync(path.join(__dirname, "..", file), "utf8"), context, { filename: file });
  const result = await new Promise(resolve => listener({
    type: history ? "cgx-export-all" : "cgx-export-current",
    options: { format, html: format === "html", embeddedMd: true, conversationLimit: 1, ...options },
  }, {}, resolve));
  assert.equal(result.ok, true, result.error);
  return { result, filename, requests, writes, storage, pending: context.CGX_core.pendingDeletion(), tracking, progress, bytes: Buffer.from(await archive.arrayBuffer()) };
}

test("same-origin assets survive restricted buffer methods in HTML and JEX (#4)", async () => {
  const images = Array.from({ length: 7 }, (_, i) =>
    i === 5 ? { type: "image/png", data: png } : { type: "image/webp", data: webp });
  const extensions = "zip md json json json json json md patch jex log md md patch jpl txt txt".split(" ");
  const files = extensions.map((ext, i) => ({
    name: "sample-" + i + "." + ext,
    type: ({ zip: "application/zip", md: "text/markdown", json: "application/json", txt: "text/plain" })[ext] || "application/octet-stream",
    data: i === 0 ? zip : Buffer.from(JSON.stringify({ index: i })),
  }));
  for (const format of ["html", "jex"]) {
    const { result, bytes, progress, filename, tracking } = await exportFixture({ images, files, format, restricted: true });
    assert.deepEqual([result.imageFailures, result.fileFailures], [0, 0]);
    assert.ok(bytes.includes(png));
    assert.equal(bytes.toString("latin1").split("WEBPVP8 ").length - 1, 6);
    for (const f of files) assert.ok(bytes.includes(f.data), f.name);
    assert.ok(filename.endsWith("test-日本語." + (format === "html" ? "zip" : "jex")));
    assert.equal(tracking.blobUrl, "blob:https://chatgpt.com/mock");
    assert.equal(progress.at(-1), 100);
    if (format === "jex") {
      assert.equal(bytes.toString("latin1").match(/resources\/[a-f0-9]{32}\./g).length, 24);
      assert.deepEqual(progress.slice(-3), [97, 99, 100]);
    } else {
      assert.equal(bytes.toString("utf8").match(/"signature_valid": true/g).length, 8);
      assert.ok(bytes.includes(Buffer.from('src="images/img-001.webp"')));
    }
  }
});

test("version numbers do not replace ZIP extensions in links or attachment metadata", async () => {
  for (const options of [
    { sandbox: true },
    { files: [{ name: "XXX_v1.1", type: "application/octet-stream", data: zip }] },
    { files: [{ name: "XXX_v1.1.zip", type: "application/zip", data: zip }] },
  ]) {
    const { bytes } = await exportFixture(options);
    assert.ok(bytes.includes(Buffer.from('href="files/001-XXX_v1.1.zip"')));
    assert.ok(!bytes.includes(Buffer.from(".zip.zip")));
  }
});

test("invalid WebP, error pages and incorrect sizes remain failures after HTTP 200", async () => {
  const { result } = await exportFixture({
    images: [{ type: "image/webp", data: Buffer.from("invalid") }, { type: "text/html", data: Buffer.from("<html>") }],
    files: [{ name: "archive.zip", data: zip, type: "application/zip", size: 99 }],
  });
  const failed = result.diagnostics.events.filter(e => e.event.endsWith(".candidate.failed"));
  assert.deepEqual(Array.from(failed, e => e.details.error_code),
    ["download_signature_mismatch", "download_content_type_mismatch", "download_size_mismatch"]);
  assert.ok(failed.every(e => e.details.http_status === 200 && e.details.stage === "validate"));
});

test("long filenames keep their suffix and Office containers keep their format", async () => {
  const office = Buffer.alloc(46);
  office.writeUInt32LE(0x02014b50);
  office.writeUInt16LE("word/document.xml".length, 28);
  const { bytes, result } = await exportFixture({ restricted: true, files: [
    { name: "a".repeat(200) + ".zip", type: "application/zip", data: zip },
    { name: "report.bin", type: "application/zip",
      data: Buffer.concat([Buffer.from("PK\x03\x04"), office, Buffer.from("word/document.xml")]) },
  ] });
  assert.equal(result.fileFailures, 0);
  assert.ok(bytes.includes(Buffer.from("files/001-" + "a".repeat(176) + ".zip")));
  assert.ok(bytes.includes(Buffer.from("files/002-report.docx")));
});

test("sandbox fallback preserves conversation, message and decoded path after 404 (#3)", async () => {
  const { result, requests, bytes } = await exportFixture({
    text: "[Get ZIP](sandbox:/mnt/data/report%20(1)_v1.1.zip)", missingId: true,
    intercept(url) {
      if (url.pathname.endsWith("/download_from_sandbox/v2")) return new Response(null, { status: 404 });
      if (url.pathname.endsWith("/interpreter/download")) return Response.json({ download_url: "/signed" });
      if (url.pathname === "/signed") return new Response(zip, { headers: { "content-type": "application/zip" } });
    },
  });
  assert.equal(result.fileFailures, 0);
  const fallback = requests.find(u => u.pathname === "/backend-api/conversation/fixture1/interpreter/download");
  assert.ok(fallback);
  assert.equal(fallback.searchParams.get("message_id"), "turn");
  assert.equal(fallback.searchParams.get("sandbox_path"), "/mnt/data/report (1)_v1.1.zip");
  assert.ok(bytes.includes(Buffer.from("files/001-report (1)_v1.1.zip")));
});

test("transient media errors and truncated transfers retry only the asset", async () => {
  let tries = 0;
  const { result, bytes } = await exportFixture({
    images: [{ data: webp, type: "image/webp" }],
    intercept(url) {
      if (url.pathname !== "/asset/img0") return;
      if (++tries === 1) return new Response(null, { status: 503 });
      if (tries === 2) return new Response(webp.subarray(0, 15), { headers: { "content-length": String(webp.length) } });
    },
  });
  assert.equal(tries, 3);
  assert.equal(result.imageFailures, 0);
  assert.ok(bytes.includes(webp));
  assert.ok(bytes.includes(Buffer.from('"attempts": 3')));
});

test("a partial HTTP response never passes as a complete file, even with a valid signature", async () => {
  let tries = 0;
  const { result } = await exportFixture({
    images: [{ data: png, type: "image/png" }],
    intercept(url) {
      if (url.pathname !== "/asset/img0") return;
      tries++;
      return new Response(png, { status: 206, headers: { "content-type": "image/png" } });
    },
  });
  assert.equal(tries, 3);
  assert.equal(result.imageFailures, 1);
  assert.equal(result.diagnostics.events.find(e => e.event.endsWith("candidate.failed")).details.error_code, "incomplete_transfer");
});

test("decoded media size can differ from compressed Content-Length", async () => {
  const { result } = await exportFixture({
    images: [{ data: png, type: "image/png" }],
    intercept(url) {
      if (url.pathname === "/asset/img0") return new Response(png, {
        headers: { "content-type": "image/png", "content-length": "10", "content-encoding": "gzip" },
      });
    },
  });
  assert.equal(result.imageFailures, 0);
});

for (const format of ["html", "jex"]) {
  test(format + " history with missing media cannot trigger deletion or mark the backup complete", async () => {
    const { result, pending, storage, writes } = await exportFixture({
      history: true, format, images: [{ type: "image/webp", data: png }],
      files: [{ type: "application/zip", name: "lost.zip", data: png }],
      options: { autoDeleteAfterExport: true },
    });
    assert.equal(result.imageFailures, 1);
    assert.equal(result.fileFailures, 1);
    assert.equal(result.failedIds[0].partial, true);
    assert.deepEqual(writes, []);
    assert.equal(pending, null);
    assert.equal(storage["cgx-export-index"]?.["mock:fixture1"], undefined);
  });
}

test("unconfirmed downloads stay out of incremental state and deletion review", async () => {
  const { pending, storage, writes } = await exportFixture({
    history: true, confirmed: false, options: { autoDeleteAfterExport: true },
  });
  assert.deepEqual(writes, []);
  assert.equal(pending, null);
  assert.equal(storage["cgx-export-index"], undefined);
});

test("a complete verified backup remains available for review", async () => {
  const { pending, storage, writes } = await exportFixture({ history: true });
  assert.deepEqual(writes, []);
  assert.equal(pending.count, 1);
  assert.ok(storage["cgx-export-index"]["mock:fixture1"].fingerprint);
});

test("SVG captions survive in saved Markdown and JEX images (#1)", async () => {
  const text = '<svg viewBox="0 0 340 90" onload="unsafe()"><rect width="300" height="70" fill="#287c9c"/><text x="170" y="50">POCO-back-up</text></svg>';
  for (const format of ["md", "jex"]) {
    const { bytes } = await exportFixture({ text, format });
    const data = bytes.toString("utf8");
    assert.ok(data.includes('<svg xmlns="http://www.w3.org/2000/svg"'));
    assert.ok(data.includes('<text x="170" y="50">POCO-back-up</text>'));
    assert.doesNotMatch(data, /onload=|CGXSVG0Z/);
    if (format === "md") assert.match(data, /!\[Diagram\]\(images\/diagram-001\.svg\)/);
    else assert.match(data, /!\[Diagram\]\(:\/[a-f0-9]{32}\)/);
  }
});

test("metadata-only WebP uploads are included once as images", async () => {
  const { bytes, result } = await exportFixture({ files: [{ type: "image/webp", data: webp, name: "photo.webp" }] });
  assert.equal(result.imageFailures, 0);
  assert.ok(bytes.includes(Buffer.from('src="images/img-001.webp"')));
  assert.equal(bytes.toString("latin1").split("WEBPVP8 ").length - 1, 1);
});

test("permanent sandbox failures stay visible without disclosing query parameters", async () => {
  const { result, requests } = await exportFixture({
    text: "[File](sandbox:/mnt/data/private-name.zip)",
    intercept(url) {
      if (url.searchParams.has("sandbox_path")) return new Response(null, { status: 404 });
    },
  });
  assert.equal(result.fileFailures, 1);
  assert.equal(new Set(requests.filter(u => u.searchParams.has("sandbox_path")).map(u => u.pathname)).size, 3);
  assert.doesNotMatch(JSON.stringify(result.diagnostics), /private-name/);
});
