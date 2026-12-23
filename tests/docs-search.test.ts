import { test, before } from "node:test";
import assert from "node:assert/strict";
import {
  buildSectionIndex,
  expandQuery,
  extractSection,
  listHeadings,
  parseSections,
  pickPassageText,
  searchDocs,
  slicePage,
  slugify,
  splitBlocks,
  tokenize,
  type DocsData,
} from "../src/lib/docs-search";

const FULL = `# Bolna Docs

> intro

# Hang up calls
Source: https://www.bolna.ai/docs/outbound/hangup-calls

End the call when the conversation is over.

## Hangup after silence
Set the hangup timer so the agent ends the call after the user stops speaking.

## Hangup message
The agent can say a goodbye line before it disconnects.

# Voicemail handling
Source: https://www.bolna.ai/docs/agent-setup/call-tab

## Voicemail detection
Enable detection so the agent can recognise an answering machine and stop.

# Create agent
Source: https://www.bolna.ai/docs/api-reference/agent/create

The request body takes incremental_delay and hangup_after_silence.

## Request body
Send a POST request to the agents endpoint.

# What's new in October
Source: https://www.bolna.ai/docs/changelog/october-2026

Voicemail detection and hangup improvements shipped this month.

# Make.com hangup tutorial
Source: https://www.bolna.ai/docs/tutorials/make-com/overview

Use Make.com to hang up calls.

# Knowledge base
Source: https://www.bolna.ai/docs/knowledge-base/add-sources

## Add a PDF
Upload a PDF file to give your agent a knowledge base.
`;

const ENTRIES = [
  ["Hang up calls", "outbound/hangup-calls"],
  ["Voicemail handling", "agent-setup/call-tab"],
  ["Create agent", "api-reference/agent/create"],
  ["What's new in October", "changelog/october-2026"],
  ["Make.com hangup tutorial", "tutorials/make-com/overview"],
  ["Knowledge base", "knowledge-base/add-sources"],
].map(([title, path]) => ({ title: title!, url: `https://www.bolna.ai/docs/${path}`, description: "" }));

let data: DocsData;
before(() => {
  data = { entries: ENTRIES, sectionIndex: buildSectionIndex(parseSections(FULL)) };
});

const paths = (urls: { url: string }[]) => urls.map((u) => u.url.replace("https://www.bolna.ai/docs/", ""));

test("tokenize: plural and -ing forms meet, identifiers keep their whole form", () => {
  assert.deepEqual(tokenize("settings"), tokenize("setting"));
  assert.ok(tokenize("interrupting").includes("interrupt"));
  assert.ok(tokenize("what does incremental_delay do").includes("incremental_delay"));
  assert.ok(tokenize("hang up").includes("hangup"), "split spelling joins");
});

test("expandQuery: a phrase triggers synonyms only when its words are adjacent", () => {
  assert.ok(expandQuery("how do I end the call").has("disconnect"));
  assert.ok(!expandQuery("extract data after they end the long calls").has("disconnect"));
});

test("parseSections: a ## line inside a code fence is not a heading", () => {
  const sections = parseSections(
    "# Page\nSource: https://www.bolna.ai/docs/a/b\n\n## Real\ntext\n\n```md\n## not a heading\n```\n"
  );
  assert.equal(sections.length, 1);
  assert.equal(sections[0]?.heading, "Real");
});

test("splitBlocks keeps a fenced code block whole", () => {
  const blocks = splitBlocks("intro\n\n```json\n{\n\n  \"a\": 1\n}\n```\n\nafter");
  assert.equal(blocks.length, 3);
  assert.ok(blocks[1]?.startsWith("```json") && blocks[1].endsWith("```"));
});

test("pickPassageText prefers the block that matches and never cuts a code block", () => {
  const filler = "Unrelated filler sentence. ".repeat(30);
  const text = `${filler}\n\n${filler}\n\nSet the voicemail timer here.\n\n\`\`\`json\n{"voicemail": true}\n\`\`\`\n\n${filler}`;
  const picked = pickPassageText(text, expandQuery("voicemail"), 400);
  assert.ok(picked.truncated);
  assert.ok(picked.text.includes("voicemail timer"));
  const fences = picked.text.match(/```/g)?.length ?? 0;
  assert.equal(fences % 2, 0, "no half-open code fence");
  assert.ok(picked.text.length <= 400);
});

test("extractSection finds by slug or text and lists headings when missing", () => {
  const md = "intro\n\n## One\naaa\n\n### One point one\nbbb\n\n## Two\nccc\n";
  const one = extractSection(md, "one");
  assert.ok("text" in one && one.text.includes("aaa") && one.text.includes("bbb") && !one.text.includes("ccc"));
  const sub = extractSection(md, "#one-point-one");
  assert.ok("text" in sub && sub.text.startsWith("### One point one") && !sub.text.includes("aaa"));
  const missing = extractSection(md, "nope");
  assert.ok("error" in missing && missing.headings.length === 3);
  assert.equal(slugify("Hangup after silence!"), "hangup-after-silence");
});

test("slicePage: pieces rejoin to the original and end at block boundaries", () => {
  const md = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} ${"word ".repeat(20)}`).join("\n\n");
  let offset = 0;
  let rebuilt = "";
  let guard = 0;
  while (guard++ < 50) {
    const slice = slicePage(md, offset, 1000);
    rebuilt += slice.text;
    if (slice.end >= slice.total) break;
    assert.ok(slice.text.endsWith("\n\n") || slice.text.endsWith("\n"), "cut at a blank line");
    offset = slice.end;
  }
  assert.equal(rebuilt, md);
});

test("searchDocs: synonyms and split spellings find the page", () => {
  const out = searchDocs(data, "how do I hang up the call");
  assert.equal(paths(out.results)[0], "outbound/hangup-calls");
  assert.equal(out.passages[0]?.url.endsWith("outbound/hangup-calls"), true);
  const withHeading = out.passages.filter((p) => p.heading);
  assert.ok(withHeading.length > 0 && withHeading.every((p) => p.section_url?.includes("#")), "passages carry a section link");
});

test("searchDocs: guides beat the API reference and changelog on plain questions", () => {
  const plain = searchDocs(data, "voicemail detection");
  assert.equal(paths(plain.results)[0], "agent-setup/call-tab");
  const api = searchDocs(data, "create agent request body endpoint");
  assert.equal(paths(api.results)[0], "api-reference/agent/create");
});

test("searchDocs: an exact field name reaches the page that defines it", () => {
  const out = searchDocs(data, "incremental_delay");
  assert.equal(paths(out.results)[0], "api-reference/agent/create");
});

test("searchDocs: area limits results; typos are corrected; nothing found gives a hint", () => {
  const scoped = searchDocs(data, "voicemail", { area: "/docs/changelog/" });
  assert.deepEqual(paths(scoped.results), ["changelog/october-2026"]);

  const typo = searchDocs(data, "knowlege base upload");
  assert.equal(paths(typo.results)[0], "knowledge-base/add-sources");
  assert.equal(typo.corrected?.knowlege, "knowledge");

  const none = searchDocs(data, "zzzzqqqq");
  assert.equal(none.results.length + none.passages.length, 0);
  assert.ok(none.hint);
});

test("searchDocs: total passage text stays under the cap", () => {
  const big = `# Big\nSource: https://www.bolna.ai/docs/outbound/big\n\n## A\n${"hangup call word ".repeat(400)}\n\n## B\n${"hangup call word ".repeat(400)}\n`;
  const d: DocsData = {
    entries: [{ title: "Big", url: "https://www.bolna.ai/docs/outbound/big", description: "" }],
    sectionIndex: buildSectionIndex(parseSections(big)),
  };
  const out = searchDocs(d, "hangup call");
  const total = out.passages.reduce((n, p) => n + p.text.length, 0);
  assert.ok(total <= 5000, `got ${total}`);
  assert.ok(out.passages.every((p) => p.truncated));
});

test("listHeadings ignores fenced code and keeps offsets", () => {
  const md = "## A\n```\n## B\n```\n### C\n";
  assert.deepEqual(
    listHeadings(md).map((h) => h.text),
    ["A", "C"]
  );
});

// ---- the get_doc tool, against a fake docs site ----

type Handler = (args: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>;

const PAGES: Record<string, string> = {
  "https://www.bolna.ai/docs/small/page.md": "# Small\n\nJust a little page.\n",
  "https://www.bolna.ai/docs/long/page.md":
    "# Long\n\n" +
    Array.from({ length: 12 }, (_, i) => `## Part ${i}\n\n${"Sentence about part. ".repeat(60)}\n`).join("\n"),
};

async function loadTools(): Promise<Record<string, Handler>> {
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (PAGES[url]) return new Response(PAGES[url], { status: 200 });
    if (url.endsWith("/docs/llms.txt")) {
      return new Response("- [Small page](https://www.bolna.ai/docs/small/page.md): tiny\n- [Long page](https://www.bolna.ai/docs/long/page.md): lots\n- [Hang up calls](https://www.bolna.ai/docs/outbound/hangup-calls.md): end the call\n");
    }
    if (url.endsWith("/docs/llms-full.txt")) return new Response(FULL);
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  const tools: Record<string, Handler> = {};
  const { registerDocsTools } = await import("../src/tools/docs");
  registerDocsTools({
    registerTool: (name: string, _config: unknown, handler: Handler) => {
      tools[name] = handler;
    },
  } as never);
  return tools;
}

test("get_doc: a small page comes back as it was", async () => {
  const tools = await loadTools();
  const out = await tools.get_doc!({ url: "https://www.bolna.ai/docs/small/page", offset: 0, max_chars: 12000 });
  assert.equal(out.content[0]?.text, PAGES["https://www.bolna.ai/docs/small/page.md"]);
});

test("get_doc: a long page is cut with a way to continue and an outline", async () => {
  const tools = await loadTools();
  const first = await tools.get_doc!({ url: "long/page", offset: 0, max_chars: 3000 });
  const text = first.content[0]!.text;
  assert.match(text, /Showing characters 0–\d+ of \d+/);
  assert.match(text, /Part 11 \(section: part-11\)/);
  const next = /offset=(\d+)/.exec(text)![1]!;
  const second = await tools.get_doc!({ url: "long/page", offset: Number(next), max_chars: 3000 });
  assert.ok(second.content[0]!.text.length > 0);
});

test("get_doc: section by name or #anchor returns only that section", async () => {
  const tools = await loadTools();
  const byName = await tools.get_doc!({ url: "long/page", section: "Part 3", offset: 0, max_chars: 12000 });
  assert.ok(byName.content[0]!.text.startsWith("## Part 3"));
  assert.ok(!byName.content[0]!.text.includes("## Part 4"));
  const byAnchor = await tools.get_doc!({ url: "https://www.bolna.ai/docs/long/page#part-4", offset: 0, max_chars: 12000 });
  assert.ok(byAnchor.content[0]!.text.startsWith("## Part 4"));
  const missing = await tools.get_doc!({ url: "long/page", section: "nope", offset: 0, max_chars: 12000 });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0]!.text, /Part 0 \(section: part-0\)/);
});

test("get_doc: a missing page suggests close ones; other hosts are refused", async () => {
  const tools = await loadTools();
  const missing = await tools.get_doc!({ url: "hangup-call", offset: 0, max_chars: 12000 });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0]!.text, /HTTP 404/);
  assert.match(missing.content[0]!.text, /Hang up calls/);

  const other = await tools.get_doc!({ url: "https://example.com/docs/x", offset: 0, max_chars: 12000 });
  assert.equal(other.isError, true);
  assert.match(other.content[0]!.text, /Only Bolna documentation/);
});

test("search_docs tool: returns passages, honours area, and reports a hint on nothing", async () => {
  const tools = await loadTools();
  const out = JSON.parse((await tools.search_docs!({ query: "hang up the call", limit: 5 })).content[0]!.text);
  assert.ok(out.passages.length > 0);
  assert.equal(out.topScore, undefined, "internal score is not part of the response");
  const scoped = JSON.parse((await tools.search_docs!({ query: "hang up", limit: 5, area: "knowledge-base" })).content[0]!.text);
  assert.ok(scoped.results.every((r: { url: string }) => r.url.includes("/knowledge-base/")));
});

test("get_doc: paths cannot climb out of /docs, however they are spelled", async () => {
  const tools = await loadTools();
  const requested: string[] = [];
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: unknown) => {
    requested.push(String(input));
    return inner(input as never, init as never);
  }) as typeof fetch;
  for (const url of [
    "/docs/../../api/secret",
    "../../etc/passwd",
    "docs/%2e%2e/%2e%2e/admin",
    "https://www.bolna.ai/docs/../admin",
  ]) {
    const res = await tools.get_doc!({ url, offset: 0, max_chars: 12000 });
    assert.equal(res.isError, true, url);
  }
  assert.equal(requested.filter((u) => !u.includes("/docs/")).length, 0, requested.join(", "));
  // A normal path still works.
  const ok = await tools.get_doc!({ url: "small/page", offset: 0, max_chars: 12000 });
  assert.equal(ok.isError, undefined);
});

test("get_doc: a response that redirected to another host is refused", async () => {
  const tools = await loadTools();
  globalThis.fetch = (async () => {
    const res = new Response("# gotcha", { status: 200 });
    Object.defineProperty(res, "url", { value: "https://evil.example/docs/x.md" });
    return res;
  }) as typeof fetch;
  const res = await tools.get_doc!({ url: "redirected/page", offset: 0, max_chars: 12000 });
  assert.equal(res.isError, true);
  assert.match(res.content[0]!.text, /redirected to another host/);
});

test("redactQuery masks credentials, emails and phone numbers before they are logged", async () => {
  const { redactQuery } = await import("../src/tools/docs");
  const out = redactQuery("bn-abcdef1234567890 401 for me@example.com call +91 98765 43210\nfake [docs] line");
  assert.doesNotMatch(out, /bn-abcdef|me@example|98765|\n/);
  assert.match(out, /\[key\]/);
  assert.match(out, /\[email\]/);
  assert.match(out, /\[number\]/);
  assert.equal(redactQuery("how do I stop interruptions"), "how do I stop interruptions");
});

test("a failed refresh keeps serving the last good index and waits before retrying", async () => {
  const tools = await loadTools();
  await tools.search_docs!({ query: "hangup", limit: 3 }); // warm the cache
  let upstreamCalls = 0;
  globalThis.fetch = (async () => {
    upstreamCalls++;
    throw new Error("upstream down");
  }) as typeof fetch;
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 11 * 60 * 1000; // past the TTL
    const first = await tools.search_docs!({ query: "hangup", limit: 3 });
    assert.equal(first.isError, undefined);
    const callsAfterFirst = upstreamCalls;
    assert.ok(callsAfterFirst > 0);
    await tools.search_docs!({ query: "hangup", limit: 3 });
    assert.equal(upstreamCalls, callsAfterFirst, "no second retry inside the backoff window");
  } finally {
    Date.now = realNow;
  }
});

test("search logging leaves the query text out unless DOCS_LOG_QUERIES=1", async () => {
  const tools = await loadTools();
  const lines: string[] = [];
  const realLog = console.log;
  console.log = (...args: unknown[]) => void lines.push(args.map((a) => JSON.stringify(a)).join(" "));
  const saved = process.env.DOCS_LOG_QUERIES;
  try {
    delete process.env.DOCS_LOG_QUERIES;
    await tools.search_docs!({ query: "secret question about hangup", limit: 3 });
    assert.ok(lines.some((l) => l.includes("[docs] search")));
    assert.ok(!lines.join("\n").includes("secret question"), "query text must not be logged by default");

    lines.length = 0;
    process.env.DOCS_LOG_QUERIES = "1";
    await tools.search_docs!({ query: "secret question about hangup", limit: 3 });
    assert.ok(lines.join("\n").includes("secret question"));
  } finally {
    console.log = realLog;
    if (saved === undefined) delete process.env.DOCS_LOG_QUERIES;
    else process.env.DOCS_LOG_QUERIES = saved;
  }
});
