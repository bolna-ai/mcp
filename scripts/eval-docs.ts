// Scores docs search against a question set.
//
//   npx tsx scripts/eval-docs.ts                       # live docs, current search
//   npx tsx scripts/eval-docs.ts --verbose             # also list every miss
//   npx tsx scripts/eval-docs.ts --save-snapshot s.json  # freeze the docs for repeatable runs
//   npx tsx scripts/eval-docs.ts --snapshot s.json     # score against a frozen copy
//   npx tsx scripts/eval-docs.ts --baseline scripts/_baseline-docs.ts   # score another backend
//   npx tsx scripts/eval-docs.ts --mintlify            # score Mintlify's hosted docs search instead
//
// Questions are JSON lines in evals/docs-questions.jsonl:
//   {"q": "how do I stop interruptions", "expect": ["troubleshooting/agent-interrupts-users"], "type": "natural"}
// `expect` lists page paths below /docs; any of them counts as right. `type` is
// a free label used to break results down (natural, paraphrase, identifier,
// typo, hinglish...). A question with an empty `expect` is a no-answer check:
// it is left out of the hit rates and reported on its own.

import { readFileSync, writeFileSync } from "node:fs";
import { getDocsData } from "../src/tools/docs";
import { buildSectionIndex, docPath, parseSections, searchDocs } from "../src/lib/docs-search";
import type { DocEntry, DocsData } from "../src/lib/docs-search";

interface Question {
  q: string;
  expect: string[];
  type?: string;
}

interface Found {
  pages: string[]; // ranked page paths from `results`
  passagePages: string[]; // page paths of the passages, in order
  chars: number; // size of the response a caller would read
  ms: number;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

async function loadData(): Promise<DocsData> {
  const snapshot = arg("snapshot");
  if (snapshot) {
    const raw = JSON.parse(readFileSync(snapshot, "utf8")) as { entries: DocEntry[]; fullText: string };
    return { entries: raw.entries, sectionIndex: buildSectionIndex(parseSections(raw.fullText)) };
  }
  return getDocsData();
}

async function saveSnapshot(path: string): Promise<void> {
  const { entries } = await getDocsData();
  const fullText = await (await fetch("https://www.bolna.ai/docs/llms-full.txt")).text();
  writeFileSync(path, JSON.stringify({ entries, fullText }));
  console.log(`Saved ${entries.length} pages to ${path}`);
}

/**
 * Mintlify's hosted search, as exposed on the public docs MCP endpoint
 * (https://www.bolna.ai/docs/mcp, tool search_bolna_docs). Each hit comes back
 * as a text block with a `Page:` path; pages are taken in the order returned.
 * One request at a time with a short pause, since this is the live site.
 */
async function mintlifySearch(query: string): Promise<{ passages: { url: string }[]; results: DocEntry[]; raw: number }> {
  await new Promise((r) => setTimeout(r, 400));
  const res = await fetch("https://www.bolna.ai/docs/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "search_bolna_docs", arguments: { query } },
    }),
  });
  const body = await res.text();
  const data = body.split("\n").find((l) => l.startsWith("data: "));
  const json = data ? JSON.parse(data.slice(6)) : null;
  const blocks: string[] = (json?.result?.content ?? []).map((c: { text: string }) => c.text);
  const passages = blocks
    .map((b) => /^Page: (.+)$/m.exec(b)?.[1]?.trim())
    .filter((p): p is string => Boolean(p))
    .map((p) => ({ url: `https://www.bolna.ai/docs/${p.replace(/^\/+/, "")}` }));
  const seen = new Set<string>();
  const results: DocEntry[] = [];
  for (const p of passages) {
    if (seen.has(p.url)) continue;
    seen.add(p.url);
    results.push({ title: "", url: p.url, description: "" });
  }
  return { passages, results, raw: body.length };
}

const pct = (n: number, d: number) => (d ? `${((100 * n) / d).toFixed(0)}%` : "n/a");

async function main() {
  const save = arg("save-snapshot");
  if (save) {
    await saveSnapshot(save);
    return;
  }

  const questions: Question[] = readFileSync(arg("questions") ?? "evals/docs-questions.jsonl", "utf8")
    .split("\n")
    .filter((l) => l.trim() && !l.trim().startsWith("//"))
    .map((l) => JSON.parse(l));

  let search: (q: string) => Promise<Found>;
  const baselinePath = arg("baseline");
  if (flag("mintlify")) {
    search = async (q) => {
      const t = Date.now();
      const out = await mintlifySearch(q);
      return shape(out, Date.now() - t);
    };
  } else if (baselinePath) {
    const mod = await import(`../${baselinePath.replace(/^\.?\/?/, "").replace(/\.ts$/, "")}`);
    search = async (q) => {
      const t = Date.now();
      const out = await mod.baselineSearch(q, 8);
      return shape(out, Date.now() - t);
    };
  } else {
    const data = await loadData();
    search = async (q) => {
      const t = Date.now();
      const out = searchDocs(data, q, { limit: 8 });
      return shape(out, Date.now() - t);
    };
  }

  function shape(out: { passages: { url: string }[]; results: DocEntry[] }, ms: number): Found {
    return {
      pages: out.results.map((r) => docPath(r.url)),
      passagePages: out.passages.map((p) => docPath(p.url)),
      chars: JSON.stringify(out).length,
      ms,
    };
  }

  const rows = [];
  for (const question of questions) {
    const found = await search(question.q);
    const expect = question.expect.map((e) => e.replace(/^\/?(docs\/)?/, ""));
    const rank = found.pages.findIndex((p) => expect.includes(p));
    const passageRank = found.passagePages.findIndex((p) => expect.includes(p));
    rows.push({ question, expect, found, rank, passageRank });
  }

  const scored = rows.filter((r) => r.expect.length > 0);
  const hit = (k: number) => scored.filter((r) => r.rank >= 0 && r.rank < k).length;
  const mrr = scored.reduce((sum, r) => sum + (r.rank >= 0 ? 1 / (r.rank + 1) : 0), 0) / (scored.length || 1);
  // What an agent actually reads is mostly the passages, so score them separately.
  const passageHit = scored.filter((r) => r.passageRank >= 0).length;
  const passageHit1 = scored.filter((r) => r.passageRank === 0).length;
  const zero = rows.filter((r) => r.found.pages.length === 0 && r.found.passagePages.length === 0).length;
  const avgChars = Math.round(rows.reduce((s, r) => s + r.found.chars, 0) / (rows.length || 1));
  const sortedMs = rows.map((r) => r.found.ms).sort((a, b) => a - b);

  console.log(`\nQuestions: ${rows.length} (${scored.length} scored, ${rows.length - scored.length} no-answer)`);
  console.log(`Pages    hit@1 ${pct(hit(1), scored.length)}   hit@3 ${pct(hit(3), scored.length)}   hit@5 ${pct(hit(5), scored.length)}   MRR ${mrr.toFixed(3)}`);
  console.log(`Passages any ${pct(passageHit, scored.length)}   first ${pct(passageHit1, scored.length)}`);
  console.log(`Zero-result ${zero}   avg response ${avgChars} chars   p50 ${sortedMs[Math.floor(sortedMs.length / 2)]} ms   max ${sortedMs[sortedMs.length - 1]} ms`);

  const types = [...new Set(scored.map((r) => r.question.type ?? "untyped"))];
  console.log("\nBy type (hit@5 pages / passage any):");
  for (const type of types) {
    const group = scored.filter((r) => (r.question.type ?? "untyped") === type);
    const h5 = group.filter((r) => r.rank >= 0 && r.rank < 5).length;
    const ph = group.filter((r) => r.passageRank >= 0).length;
    console.log(`  ${type.padEnd(12)} ${String(group.length).padStart(3)} q   ${pct(h5, group.length).padStart(4)} / ${pct(ph, group.length)}`);
  }

  const dump = arg("dump");
  if (dump) {
    writeFileSync(
      dump,
      JSON.stringify(rows.map((r) => ({ q: r.question.q, rank: r.rank, passageRank: r.passageRank, pages: r.found.pages.slice(0, 5), passagePages: r.found.passagePages })), null, 1)
    );
  }

  const misses = scored.filter((r) => r.rank < 0 || r.rank >= 5);
  if (flag("verbose") || misses.length <= 12) {
    console.log(`\nMisses (not in top 5 pages): ${misses.length}`);
    for (const r of misses) {
      console.log(`  - ${r.question.q}`);
      console.log(`      wanted: ${r.expect.join(", ")}`);
      console.log(`      got:    ${r.found.pages.slice(0, 5).join(", ") || "(nothing)"}`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
