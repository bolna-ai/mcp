import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  DOCS_HOST,
  DOCS_PATH_PREFIX,
  buildSectionIndex,
  docPath,
  extractSection,
  listHeadings,
  normalizeArea,
  outline,
  parseSections,
  searchDocs,
  slicePage,
  suggestPages,
  toPageUrl,
  type DocEntry,
  type DocsData,
} from "../lib/docs-search";

// Bolna's docs run on Mintlify: llms.txt lists every page as
// `- [Title](https://www.bolna.ai/docs/path.md): Description`, and every
// page URL with a `.md` suffix returns raw markdown (confirmed live
// 2026-07-31: content-type: text/markdown). search_docs parses those indexes
// for lookup; get_doc fetches a single page's markdown. Both are read-only
// and don't touch a Bolna account, so no API key is involved.
//
// Ranking, passages and page slicing live in ../lib/docs-search so they can be
// tested and scored without a network (scripts/eval-docs.ts).
//
// Every page has two URLs, and they are not interchangeable:
//   - `/docs/path.md`  -> text/markdown, the raw source. For machines.
//   - `/docs/path`     -> text/html, the published page. For people.
// search_docs results get read back to a human (in Ask Bolna, in Claude
// Desktop), and a `.md` link is a dead end there: it renders as unstyled
// markdown with no nav, search or images. So the index stores the page
// form, and get_doc converts back to `.md` when it fetches.
const LLMS_TXT_URL = `https://${DOCS_HOST}${DOCS_PATH_PREFIX}/llms.txt`;
// llms-full.txt (~2.4MB) carries the text of every page, including the tabs
// llms.txt collapses into sub-indexes, as `# Title` + `Source: <page url>`
// blocks.
const LLMS_FULL_TXT_URL = `https://${DOCS_HOST}${DOCS_PATH_PREFIX}/llms-full.txt`;

// The index rarely changes; cache it in memory for the life of the
// serverless instance instead of refetching 2.4MB on every search.
const INDEX_TTL_MS = 10 * 60 * 1000;
const STALE_RETRY_MS = 60 * 1000;

// Mintlify only inlines part of the site in llms.txt; whole tabs are
// collapsed into `- [Voice Agents (156 pages)](.../_llms/voice-agents.txt)`
// sub-indexes (seen live 2026-10-12). Those must be followed, or every page
// behind them — workflows, AiSensy, graph agents — is invisible to search.
const SUB_INDEX_RE = /\/_llms\/[^/]+\.txt$/;
const MAX_SUB_INDEXES = 20;

// Upstream limits. Without them a hung or oversized response would hold a
// serverless invocation (and its memory) open until the platform kills it.
const FETCH_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_CHARS = 8 * 1024 * 1024;

/**
 * fetch() restricted to the docs host: times out, and refuses to hand back a
 * response that a redirect moved to another host.
 */
async function fetchDocs(url: string): Promise<Response> {
  const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (res.url) {
    const finalHost = new URL(res.url).hostname;
    if (finalHost !== DOCS_HOST && finalHost !== "bolna.ai") {
      throw new Error(`Bolna docs request was redirected to another host (${finalHost}).`);
    }
  }
  return res;
}

async function readText(res: Response): Promise<string> {
  const length = Number(res.headers?.get("content-length") ?? 0);
  if (length > MAX_RESPONSE_CHARS * 4) throw new Error("Bolna docs response is too large.");
  const text = await res.text();
  if (text.length > MAX_RESPONSE_CHARS) throw new Error("Bolna docs response is too large.");
  return text;
}

async function fetchText(url: string): Promise<string> {
  const res = await fetchDocs(url);
  if (!res.ok) {
    throw new Error(`Failed to fetch Bolna docs (HTTP ${res.status}): ${url}`);
  }
  return readText(res);
}

async function fetchEntries(): Promise<DocEntry[]> {
  const entries: DocEntry[] = [];
  const seenPages = new Set<string>();
  const seenIndexes = new Set<string>([LLMS_TXT_URL]);
  const lineRe = /^-\s*\[([^\]]+)\]\(([^)]+)\):\s*(.*)$/;

  const parse = (text: string): string[] => {
    const subIndexes: string[] = [];
    for (const line of text.split("\n")) {
      const match = lineRe.exec(line.trim());
      if (!match) continue;
      const [, title, url, description] = match;
      if (!title || !url) continue;
      if (SUB_INDEX_RE.test(url)) {
        if (!seenIndexes.has(url) && seenIndexes.size <= MAX_SUB_INDEXES) {
          seenIndexes.add(url);
          subIndexes.push(url);
        }
        continue;
      }
      const pageUrl = toPageUrl(url);
      if (seenPages.has(pageUrl)) continue;
      seenPages.add(pageUrl);
      entries.push({ title, url: pageUrl, description: description ?? "" });
    }
    return subIndexes;
  };

  let pending = parse(await fetchText(LLMS_TXT_URL));
  while (pending.length > 0) {
    // A broken sub-index shouldn't take down search over the rest.
    const texts = await Promise.all(pending.map((url) => fetchText(url).catch(() => "")));
    pending = texts.flatMap(parse);
  }
  return entries;
}

let cachedData: { data: DocsData; fetchedAt: number } | null = null;
let inflight: Promise<DocsData> | null = null;

async function refreshDocsData(): Promise<DocsData> {
  // Passages are an addition: if llms-full.txt can't be fetched, search still
  // answers with the page list.
  const [entries, sectionIndex] = await Promise.all([
    fetchEntries(),
    fetchText(LLMS_FULL_TXT_URL)
      .then((text) => buildSectionIndex(parseSections(text)))
      .catch(() => null),
  ]);
  const data: DocsData = { entries, sectionIndex };
  cachedData = { data, fetchedAt: Date.now() };
  return data;
}

/**
 * The docs index, fetched at most once per TTL per instance. Concurrent callers
 * on a cold instance share one fetch instead of each downloading 2.4MB, and a
 * failed refresh falls back to the last good copy instead of failing search.
 */
export async function getDocsData(): Promise<DocsData> {
  if (cachedData && Date.now() - cachedData.fetchedAt < INDEX_TTL_MS) return cachedData.data;
  inflight ??= refreshDocsData()
    .catch((err) => {
      if (!cachedData) throw err;
      // Keep serving the last good copy, and wait a minute before trying the
      // upstream again instead of retrying (and waiting) on every search.
      cachedData.fetchedAt = Date.now() - INDEX_TTL_MS + STALE_RETRY_MS;
      return cachedData.data;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

// ---------------------------------------------------------------------------
// get_doc
// ---------------------------------------------------------------------------

const PAGE_CACHE_MAX = 40;
const pageCache = new Map<string, { text: string; fetchedAt: number }>();

/**
 * Resolves user input (a bare topic, a /docs path, or a page URL from
 * search_docs, optionally with a `#section`) to a fetchable Bolna docs .md URL.
 * Only ever targets www.bolna.ai/docs/* — never an arbitrary host, to avoid
 * this becoming an open URL fetcher.
 *
 * Accepts either URL form: search_docs hands out the extension-less page URL,
 * but callers still pass `.md` links from older results, bookmarks or a guess,
 * and both must fetch the same page.
 */
export function resolveDocUrl(input: string): { url: string; fragment?: string } {
  let path = input.trim();
  let fragment: string | undefined;

  if (path.startsWith("http://") || path.startsWith("https://")) {
    const parsed = new URL(path);
    if (parsed.hostname !== DOCS_HOST && parsed.hostname !== "bolna.ai") {
      throw new Error(`Only Bolna documentation pages (${DOCS_HOST}) can be fetched with this tool.`);
    }
    path = parsed.pathname;
    fragment = parsed.hash.replace(/^#/, "") || undefined;
  } else {
    const hash = path.indexOf("#");
    if (hash >= 0) {
      fragment = path.slice(hash + 1) || undefined;
      path = path.slice(0, hash);
    }
    path = path.split("?")[0] ?? path;
  }

  if (!path.startsWith("/")) path = `/${path}`;
  if (!path.startsWith(DOCS_PATH_PREFIX)) path = `${DOCS_PATH_PREFIX}${path}`;
  path = `${toPageUrl(path.replace(/\/+$/, ""))}.md`;

  // Dot segments (`/docs/../../x`, or `%2e%2e`) are resolved by fetch(), which
  // would walk out of /docs to any other path on the host. Resolve them here
  // and require the result to still sit under /docs/.
  let resolved: URL;
  try {
    resolved = new URL(`https://${DOCS_HOST}${path}`);
  } catch {
    throw new Error("That isn't a valid Bolna documentation path.");
  }
  if (resolved.hostname !== DOCS_HOST || !resolved.pathname.startsWith(`${DOCS_PATH_PREFIX}/`)) {
    throw new Error(`Only pages under ${DOCS_HOST}${DOCS_PATH_PREFIX}/ can be fetched with this tool.`);
  }

  return { url: resolved.href, fragment };
}

async function fetchPage(url: string): Promise<{ ok: true; text: string } | { ok: false; status: number }> {
  const hit = pageCache.get(url);
  if (hit && Date.now() - hit.fetchedAt < INDEX_TTL_MS) return { ok: true, text: hit.text };
  const res = await fetchDocs(url);
  if (!res.ok) return { ok: false, status: res.status };
  const text = await readText(res);
  pageCache.set(url, { text, fetchedAt: Date.now() });
  if (pageCache.size > PAGE_CACHE_MAX) {
    const oldest = pageCache.keys().next().value;
    if (oldest) pageCache.delete(oldest);
  }
  return { ok: true, text };
}

const DEFAULT_PAGE_CHARS = 12000;
const MAX_PAGE_CHARS = 40000;

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

/**
 * People paste things into search boxes. Before a query is logged, mask what
 * looks like a credential, an email address or a phone number.
 */
export function redactQuery(query: string): string {
  return query
    .replace(/\b(?:bn|sa|sk|pk|rk|xox[abp]|ghp|gho|eyJ)[-_A-Za-z0-9.]{8,}/g, "[key]")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "[key]")
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, "[email]")
    .replace(/\+?\d[\d\s().-]{7,}\d/g, "[number]")
    .replace(/[\r\n\t]+/g, " ");
}

/**
 * One line per search with counts, scores and timings, so zero-result and
 * low-score searches can be spotted. The query text is left out unless
 * DOCS_LOG_QUERIES=1; then it is masked (see redactQuery) and cut to 120
 * characters. Skipped over stdio, where stdout is the protocol channel.
 */
function logSearch(fields: Record<string, unknown>): void {
  if (process.env.BOLNA_MCP_TRANSPORT === "stdio") return;
  const { query, ...rest } = fields;
  const text = typeof query === "string" && process.env.DOCS_LOG_QUERIES === "1" ? redactQuery(query).slice(0, 120) : undefined;
  console.log("[docs] search", { ...rest, query: text });
}

const jsonResult = (data: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data) }],
});

const textResult = (text: string) => ({
  content: [{ type: "text" as const, text }],
});

const errorResult = (text: string) => ({
  content: [{ type: "text" as const, text }],
  isError: true as const,
});

export function registerDocsTools(server: McpServer) {
  server.registerTool(
    "search_docs",
    {
      title: "Search Bolna documentation",
      description:
        "Searches the Bolna documentation. Returns `passages` — the best-matching sections of the docs, each with its page title, a `section_url` to cite, and the text — usually enough to answer from directly, and `results`, the matching pages with their descriptions. Link users straight to the URLs. A passage with `truncated: true` continues past what is shown: fetch it with get_doc using the page `url` and the passage's `heading` as `section`. Use get_doc for a whole page only when you need all of it. Optional `area` limits the search to one part of the docs, for example `agent-setup`, `outbound`, `sip-trunking`, `tool-calling`, `troubleshooting` or `api-reference`. Plain-language questions favour guides over the API reference; include words like `endpoint` or `request` to search the API reference. Results are the closest matches, not proof the docs answer the question: if the passages don't actually answer it, say the docs don't cover it instead of guessing or answering from unrelated text.",
      inputSchema: {
        query: z.string().min(1, "query is required").max(500),
        limit: z.number().int().min(1).max(20).optional().default(8),
        area: z
          .string()
          .max(100)
          .regex(/^[A-Za-z0-9/_-]*$/, "area is a docs path prefix such as agent-setup")
          .optional(),
      },
      annotations: { title: "Search Bolna documentation", readOnlyHint: true, openWorldHint: true },
    },
    async ({ query, limit, area }) => {
      const started = Date.now();
      try {
        const data = await getDocsData();
        const out = searchDocs(data, query, { limit, area });
        const { topScore, ...response } = out;
        logSearch({
          query,
          area: normalizeArea(area),
          passages: out.passages.length,
          results: out.results.length,
          topScore: Number(topScore.toFixed(2)),
          zero: out.passages.length === 0 && out.results.length === 0,
          corrected: out.corrected,
          ms: Date.now() - started,
        });
        return jsonResult({ query, ...response });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : "Failed to search Bolna documentation.");
      }
    }
  );

  server.registerTool(
    "get_doc",
    {
      title: "Get Bolna documentation page",
      description:
        "Fetches a Bolna documentation page as markdown, given a URL or path from search_docs (or a guessed /docs path). Pass `section` (a heading or its anchor, e.g. a passage's `heading`, or a `#anchor` on the URL) to get just that section instead of the whole page. Long pages are returned in parts of up to `max_chars` (default 12000): when a response says it was cut, call again with the `offset` it gives, or use `section`. Use search_docs first if the exact page is unknown. If the page doesn't answer the question, say so rather than guessing.",
      inputSchema: {
        url: z.string().min(1, "url is required"),
        section: z.string().min(1).max(200).optional(),
        offset: z.number().int().min(0).optional().default(0),
        max_chars: z.number().int().min(1000).max(MAX_PAGE_CHARS).optional().default(DEFAULT_PAGE_CHARS),
      },
      annotations: { title: "Get Bolna documentation page", readOnlyHint: true, openWorldHint: true },
    },
    async ({ url, section, offset, max_chars }) => {
      let resolved: { url: string; fragment?: string };
      try {
        resolved = resolveDocUrl(url);
      } catch (err) {
        return errorResult((err as Error).message);
      }

      try {
        const page = await fetchPage(resolved.url);
        if (!page.ok) {
          let message = `Doc page not found (HTTP ${page.status}): ${resolved.url}.`;
          try {
            const { entries } = await getDocsData();
            const close = suggestPages(entries, docPath(resolved.url));
            if (close.length > 0) {
              message += ` Closest pages:\n${close.map((e) => `- ${e.title}: ${e.url}`).join("\n")}`;
            }
          } catch {
            // The suggestions are a courtesy; the 404 is the answer.
          }
          return errorResult(`${message}\nUse search_docs to find the correct URL.`);
        }

        let markdown = page.text;
        const wanted = section ?? resolved.fragment;
        if (wanted) {
          const found = extractSection(markdown, wanted);
          if ("error" in found) {
            return errorResult(`${found.error} Sections on this page:\n${outline(found.headings)}`);
          }
          markdown = found.text;
        }

        const slice = slicePage(markdown, offset, max_chars);
        if (slice.start >= slice.total && slice.total > 0) {
          return errorResult(`offset ${offset} is past the end (${slice.total} characters).`);
        }
        let body = slice.text;
        if (slice.end < slice.total) {
          body +=
            `\n\n---\n[Showing characters ${slice.start}–${slice.end} of ${slice.total}. ` +
            `Call get_doc again with offset=${slice.end}${wanted ? " and the same section" : ""} for the rest.]`;
          if (!wanted) {
            body += `\n\nSections on this page (pass one as \`section\`):\n${outline(listHeadings(page.text))}`;
          }
        }
        return textResult(body);
      } catch (err) {
        return errorResult(
          `Failed to fetch Bolna documentation page: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  );
}
