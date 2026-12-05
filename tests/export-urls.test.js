const assert = require("node:assert/strict");
const test = require("node:test");

globalThis.marked = require("../lib/marked.umd.js");
require("../src/render.js");

function renderConversation(text, { role = "assistant", references = [] } = {}) {
  const message = {
    id: "message",
    author: { role },
    content: { content_type: "text", parts: [text] },
    metadata: { content_references: references },
  };
  const conversation = { title: "URL policy", current_node: message.id, mapping: { [message.id]: { message } } };
  const turns = CGX.buildTurns(conversation, CGX.createContext());
  return { html: CGX.toHtml(conversation, turns), markdown: CGX.toMarkdown(conversation, turns) };
}

test("unsafe Markdown destinations have no href or src in generated HTML", () => {
  const { html } = renderConversation([
    "[**Script link label**](javascript:)",
    "[Entity link label](blocked&colon;target)",
    "[Numeric entity link label](blocked&#58;target)",
    "[Encoded link label](blocked%3Atarget)",
    "[Reference link label][blocked]",
    "![Image alt text](data:,ignored)",
    "\n[blocked]: file:///unavailable",
  ].join("\n\n"));

  assert.doesNotMatch(html, /\b(?:href|src)="/);
  assert.match(html, /<strong>Script link label<\/strong>/);
  assert.match(html, /Reference link label/);
  assert.match(html, /Image alt text/);
});

test("HTML export and Markdown question cards preserve supported destinations", () => {
  const markdown = [
    "[Source](https://example.test/article?q=a%20b&utm-source=chatgpt.com#top)",
    "[Email](mailto:contact@example.test)",
    "[Phone](tel:+33123456789)",
    "[Attachment](../files/my%20file.pdf)",
    "[Back to top](#top)",
    "![Chart](images/chart.png)",
    "[Blocked](unavailable:target)",
  ].join("\n\n");

  for (const html of [renderConversation(markdown).html, renderConversation(markdown, { role: "user" }).markdown]) {
    assert.match(html, /href="https:\/\/example\.test\/article\?q=a%20b#top"/);
    assert.match(html, /href="mailto:contact@example\.test"/);
    assert.match(html, /href="tel:\+33123456789"/);
    assert.match(html, /href="\.\.\/files\/my%20file\.pdf"/);
    assert.match(html, /href="#top"/);
    assert.match(html, /src="images\/chart\.png"/);
    assert.doesNotMatch(html, /href="unavailable:/);
  }
});

test("generated citations, product cards, and galleries check metadata URLs", () => {
  const cite = "\uE200cite\uE202cite\uE201";
  const product = "\uE200product\uE202product\uE201";
  const image = "\uE200image\uE202image\uE201";
  const { html, markdown } = renderConversation([cite, product, image].join("\n\n"), {
    references: [
      { type: "web_result", matched_text: cite, items: [{ url: "file:///blocked", title: "Blocked citation" }] },
      { type: "product", matched_text: product, items: [{ url: "unavailable:target", title: "Visible product" }] },
      { type: "image_group", matched_text: image, images: [{ url: "blocked%3Atarget", image_url: "https://example.test/photo.png" }] },
    ],
  });

  assert.match(html, /class="product"/);
  assert.match(html, /class="gallery"/);
  assert.match(markdown, /Visible product/);
  assert.doesNotMatch(html + markdown, /file:\/\/\/blocked|unavailable:target|blocked%3Atarget/);
});

test("archive URLs reject obfuscated and protocol-relative destinations", () => {
  for (const url of ["blocked&#x3a;target", "blocked%253atarget", "blo\tcked:target", "//example.test/file", "\\\\example.test\\file"]) {
    assert.equal(CGX.isSafeExportUrl(url), false, url);
  }
});
