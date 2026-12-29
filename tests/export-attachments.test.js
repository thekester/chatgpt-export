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
async function exportFixture({ images = [], files = [], format = "html", sandbox = false, restricted = false }) {
  let listener, archive, filename, tracking;
  const progress = [];
  const pageBuffers = new WeakSet();
  class Bytes extends Uint8Array {
    subarray(...args) {
      if (restricted && pageBuffers.has(this.buffer)) throw new Error("Restricted page buffer");
      return super.subarray(...args);
    }
  }
  const message = {
    id: "turn", author: { role: "assistant" },
    content: { content_type: "multimodal_text", parts: [
      sandbox ? "[XXX_v1.1](sandbox:/mnt/data/XXX_v1.1.zip)" : "Example",
      ...images.map((_, i) => ({ content_type: "image_asset_pointer", asset_pointer: "file-service://img" + i })),
    ] },
    metadata: { attachments: files.map(({ name, type, data, size }, i) => ({
      id: "file" + i, name, mime_type: type, file_size: size ?? data.length,
    })) },
  };
  const assets = new Map([...images.map((v, i) => ["img" + i, v]), ...files.map((v, i) => ["file" + i, v])]);
  async function fetch(url) {
    const { pathname, searchParams } = new URL(url, "https://chatgpt.com");
    const id = pathname.split("/").pop();
    if (pathname === "/api/auth/session") return Response.json({ account: { id: "mock" } });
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
    browser: { runtime: {
      onMessage: { addListener(fn) { listener = fn; } },
      async sendMessage(msg) {
        if (msg.type === "cgx-progress") progress.push(msg.percent);
        if (msg.type === "cgx-download-status") { tracking = msg; return { ok: true, complete: true }; }
      },
    } },
    location: new URL("https://chatgpt.com/c/fixture1"), fetch, crypto: webcrypto,
    TextEncoder, TextDecoder, URLSearchParams, Blob, Uint8Array: Bytes, AbortController, btoa, atob,
    URL: class extends URL { static createObjectURL(blob) { archive = blob; return "blob:https://chatgpt.com/mock"; } },
    document: { cookie: "", querySelectorAll: () => [], body: { appendChild() {} },
      createElement: () => ({ click() { filename = this.download; }, remove() {} }) },
    addEventListener() {}, setTimeout(fn, ms) { return setTimeout(fn, ms).unref(); },
  });
  for (const file of ["lib/marked.umd.js", "src/zip.js", "src/render.js", "src/content.js"])
    vm.runInContext(fs.readFileSync(path.join(__dirname, "..", file), "utf8"), context, { filename: file });
  const result = await new Promise(resolve => listener({
    type: "cgx-export-current", options: { format, html: format === "html", embeddedMd: true },
  }, {}, resolve));
  assert.equal(result.ok, true, result.error);
  return { result, filename, tracking, progress, bytes: Buffer.from(await archive.arrayBuffer()) };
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
