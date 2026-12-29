const assert = require("node:assert/strict");
const test = require("node:test");

globalThis.marked = require("../lib/marked.umd.js");
require("../src/render.js");

function render(content, role = "assistant", options = {}) {
  const message = { id: "turn", author: { role }, content };
  const conversation = { title: "Rich content", current_node: message.id, mapping: { [message.id]: { message } } };
  const turns = CGX.buildTurns(conversation, CGX.createContext(), null, options);
  return {
    html: CGX.toHtml(conversation, turns),
    markdown: CGX.sanitizeMarkdownLinks(CGX.toMarkdown(conversation, turns, options)),
  };
}

const response = (text) => render({ content_type: "text", parts: [text] });

test("preprocessing and archive link filtering preserve literal code", () => {
  const fenced = [
    "````html",
    "<box>Keep the original markup</box>  ",
    "<svg><text x=\"5\" y=\"15\">Example</text></svg>",
    "[temporary](https://cdn.openai.com/file)",
    "",
    "",
    "<CodeBlock language=\"html\">Example</CodeBlock>",
    "````",
  ].join("\n");
  const source = [
    fenced,
    'Inline ` <box>Demo</box> [file](https://example.test?utm-source=chatgpt.com) `.',
    '[live](https://example.test?utm-source=chatgpt.com)',
  ].join("\n\n");
  const { markdown, html } = response(source);

  assert.ok(markdown.includes(fenced));
  assert.match(markdown, /\[live\]\(https:\/\/example\.test\)/);
  assert.match(html, /&lt;box&gt;Keep the original markup&lt;\/box&gt; {2}\n/);
  assert.match(html, /&lt;svg&gt;&lt;text/);
  assert.match(html, /&lt;CodeBlock language=&quot;html&quot;&gt;Example/);
  assert.match(html, /<code>&lt;box&gt;Demo&lt;\/box&gt; \[file\]\(https:\/\/example\.test\?utm-source=chatgpt\.com\)<\/code>/);
  assert.doesNotMatch(html, /href="https:\/\/cdn\.openai\.com/);
});

test("indented code and fenced code in quotes and lists stay literal", () => {
  const indented = "    <box>Indent</box>  \r\n    <row>Second line</row>";
  const quoted = "> ~~~html\n> <box>Quote</box>\n> ~~~";
  const list = "- ~~~html\n  <box>Item</box>\n  ~~~";
  const { markdown, html } = response([indented, quoted, list].join("\n\n"));

  for (const block of [indented, quoted, list]) assert.ok(markdown.includes(block), block);
  assert.match(html, /<pre><code>&lt;box&gt;Indent&lt;\/box&gt; {2}\n&lt;row&gt;Second line&lt;\/row&gt;/);
  assert.match(html, /<blockquote>\s*<pre><code class="language-html">&lt;box&gt;Quote&lt;\/box&gt;/);
  assert.match(html, /<li><pre><code class="language-html">&lt;box&gt;Item&lt;\/box&gt;/);
});

test("tab indentation, nested lists, and unfinished quoted fences use the renderer's Markdown rules", () => {
  const tabbed = "\t<box>First line</box>  \r\n\t<row>Second line</row>";
  const nested = "- Parent\n  - Child\n    ~~~html\n    <box>Inside the list</box>\n    ~~~";
  const quoted = ">     <box>Inside the quote</box>\n>     <row>Second quoted line</row>";
  const unfinished = "> ~~~html\n> <box>Unfinished example</box>";
  const { markdown, html } = response([tabbed, nested, quoted, unfinished].join("\n\n"));

  for (const block of [tabbed, nested, quoted, unfinished]) assert.ok(markdown.includes(block), block);
  assert.match(html, /<pre><code>&lt;box&gt;First line&lt;\/box&gt; {2}\n&lt;row&gt;Second line&lt;\/row&gt;/);
  assert.match(html, /<pre><code class="language-html">&lt;box&gt;Inside the list&lt;\/box&gt;/);
  assert.match(html, /<pre><code>&lt;box&gt;Inside the quote&lt;\/box&gt;/);
  assert.match(html, /<pre><code class="language-html">&lt;box&gt;Unfinished example&lt;\/box&gt;/);
});

test("pure Markdown question cards keep code blocks below the question", () => {
  const indented = "    <box>Indented user code</box>  ";
  const quoted = "> ~~~html\n> <row>Quoted user code</row>\n> ~~~";
  const text = ["Keep the `inline example` in the question.", indented, quoted].join("\n\n");
  const { markdown } = render({ content_type: "text", parts: [text] }, "user", { mdHtml: false });

  assert.match(markdown, /\| \*\*Keep the `inline example` in the question\.\*\* \|/);
  assert.ok(markdown.includes(indented + "\n\n" + quoted));
  assert.match(marked.parse(markdown), /<pre><code>&lt;box&gt;Indented user code&lt;\/box&gt; {2}/);
});

test("table cells retain inline code containing escaped pipes", () => {
  const table = "| Markup | Other |\n| --- | --- |\n| `<box>a\\|b</box>` | Other |";
  const { markdown, html } = response(table);
  assert.ok(markdown.includes(table));
  assert.match(html, /<td><code>&lt;box&gt;a\|b&lt;\/box&gt;<\/code><\/td>/);
});

test("serialized code components and tool code use fences longer than their contents", () => {
  const code = 'const fence = "````";\n\n  const score = 75;';
  const component = response(`<CodeBlock language="typescript">\n${code}\n</CodeBlock>`);
  const tool = render({ content_type: "code", language: "typescript", text: code }, "tool");

  for (const output of [component, tool]) {
    assert.ok(output.markdown.includes("`````typescript\n" + code + "\n`````"));
    assert.match(output.html, /<pre><code class="language-typescript">const fence = &quot;````&quot;;/);
    assert.doesNotMatch(output.html, /&lt;CodeBlock/);
  }
});

test("literal bar-chart data becomes SVG and a Markdown table", () => {
  const { markdown, html } = response(`<Chart content={{
    chartType:'bar', title:'Daily totals', xKey:'day',
    series:[{dataKey:'paid',label:'Paid'},{dataKey:'refund',label:'Refund'}],
    data:[{day:'Mon',paid:12,refund:-3},{day:'Tue | Wed',paid:18,refund:0}],
    meta:{footer:'Counts are net & final'},
  }}/>\n\n[Source](https://example.test/report?utm_source=chatgpt.com&v=1)`);

  assert.match(html, /<svg role="img" aria-label="Daily totals"/);
  assert.match(html, /<title>Mon: Refund -3<\/title>/);
  assert.match(html, /<title>Tue \| Wed: Paid 18<\/title>/);
  assert.match(html, /Counts are net &amp; final/);
  assert.match(html, /href="https:\/\/example\.test\/report\?v=1"/);
  assert.match(markdown, /\| day \| Paid \| Refund \|\n\| --- \| ---: \| ---: \|\n\| Mon \| 12 \| -3 \|\n\| Tue \\\| Wed \| 18 \| 0 \|/);
  assert.doesNotMatch(html + markdown, /CGXCHART|\butm_source=/);
});

test("chart labels remain text and unsupported chart content stays visible", () => {
  const source = '<Chart content={{chartType:"bar",title:"Cost > benefit",xKey:"name",series:[{dataKey:"n"}],data:[{name:"<em>label</em>",n:0}]}}/>';
  const unsupported = '<Chart content={{chartType:"line",data:[]}}/>';
  const literal = "```text\nCGXT0Z CGXCHART0Z\n" + source + "\n```";
  const { markdown, html } = response([source, unsupported, "Regular prose with {2 + 3}.", literal].join("\n\n"));

  assert.match(html, /aria-label="Cost &gt; benefit"/);
  assert.match(html, /&lt;em&gt;label&lt;\/em&gt;/);
  assert.doesNotMatch(html, /<em>label<\/em>/);
  assert.equal((html.match(/<figure class="bar-chart">/g) || []).length, 1);
  assert.match(html, /<code class="language-text">CGXT0Z CGXCHART0Z/);
  assert.match(markdown, /\| &lt;em&gt;label&lt;\/em&gt; \| 0 \|/);
  assert.ok(markdown.includes(unsupported));
  assert.ok(markdown.includes("Regular prose with {2 + 3}."));
  assert.ok(markdown.includes(literal));
});

test("unmatched backticks outside a chart and extra component attributes do not hide the chart", () => {
  const source = '<Chart key="chart-1" content={{chartType:"bar",xKey:"day",series:[{dataKey:"n"}],data:[{day:"Monday",n:4}]}} size="medium" />';
  const { markdown, html } = response(["A literal backtick ` here.", source, "A second literal backtick ` here."].join("\n\n"));
  assert.match(html, /<svg role="img" aria-label="Bar chart"/);
  assert.match(markdown, /\| Monday \| 4 \|/);
  assert.match(markdown, /A literal backtick ` here\./);
});

test("inline SVG diagrams keep their text elements", () => {
  const svg = '<svg viewBox="0 0 340 90" width="100%">\n  <rect x="20" y="10" width="300" height="70" rx="8" fill="#287c9c" />\n  <text x="170" y="50" font-size="16" text-anchor="middle" fill="#ffffff">POCO-back-up</text>\n</svg>';
  const { markdown, html } = response([svg, "<text>Rich card text</text> stays stripped"].join("\n\n"));
  assert.match(html, /<text x="170" y="50" font-size="16" text-anchor="middle" fill="#ffffff">POCO-back-up<\/text>/);
  assert.match(markdown, /\[Diagram available in the HTML export\.\]/);
  assert.doesNotMatch(html, /<text>Rich card text/);
});

test("attachment extraction diagnostics count candidates and items missing download references", () => {
  const message = {
    id: "message-id",
    author: { role: "user" },
    content: {
      content_type: "multimodal_text",
      parts: [
        { content_type: "image_asset_pointer", asset_pointer: "file-service://image-id" },
        { content_type: "file_asset_pointer", asset_pointer: "file-service://document-id", name: "report.pdf" },
        { content_type: "file_asset_pointer", name: "missing-reference.pdf" },
      ],
    },
    metadata: { attachments: [{ name: "metadata-only.pdf" }, { file_id: "metadata-file-id", name: "metadata-file.pdf" }] },
  };
  const conversation = { current_node: message.id, mapping: { [message.id]: { message } } };
  const context = CGX.createContext();
  CGX.buildTurns(conversation, context);

  assert.deepEqual(context.diagnostics, {
    image_parts_seen: 1,
    image_parts_without_asset_id: 0,
    file_parts_seen: 2,
    file_parts_without_candidates: 1,
    metadata_attachments_seen: 2,
    metadata_attachments_without_candidates: 1,
  });
  assert.equal(context.images.length, 1);
  assert.equal(context.files.length, 2);
});

test("conversation filenames preserve Unicode scripts and safe path boundaries", () => {
  const slug = title => CGX.safeName({ title }).replace(/^sans-date_/, "");
  assert.equal(slug("Été / Привет мир!"), "ete-привет-мир");
  assert.equal(slug("한글 日本語 中文 हिन्दी العَرَبِيَّة"), "한글-日本語-中文-हिन्दी-العَرَبِيَّة");
  assert.equal(slug("Йога .. / résumé"), "йога-resume");
  assert.equal(slug("../🗃️"), "sans-titre");
  assert.equal(slug("a".repeat(59) + "𠮷日"), "a".repeat(59) + "𠮷");
});

test("metadata adds a fallback without duplicating an existing image", () => {
  const message = {
    id: "turn", author: { role: "user" },
    content: { content_type: "multimodal_text", parts: [{ content_type: "image_asset_pointer", asset_pointer: "file-service://img1" }] },
    metadata: { attachments: [{ id: "img1", mime_type: "image/webp", url: "https://example.test/one.webp" }] },
  };
  const ctx = CGX.createContext();
  const turns = CGX.buildTurns({ current_node: "turn", mapping: { turn: { message } } }, ctx);
  assert.equal(ctx.images.length, 1);
  assert.deepEqual(ctx.images[0].candidates, ["asset:img1", "https://example.test/one.webp"]);
  assert.equal(turns[0].md.join("").match(/CGXIMG0Z/g).length, 1);
});

test("long supplementary Unicode titles fit an archive filename with all suffixes", () => {
  const stem = CGX.safeName({ title: "𠮷".repeat(90) });
  assert.ok(Buffer.byteLength(stem + "_12345678.modern.joplin.md") <= 255);
  assert.ok(stem.endsWith("𠮷"));
});
