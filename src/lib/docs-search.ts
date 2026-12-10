// Pure search and page-shaping logic for the Bolna docs tools. No network,
// no MCP types: src/tools/docs.ts fetches the docs and calls into this, and
// scripts/eval-docs.ts scores it against a question set.

export const DOCS_HOST = "www.bolna.ai";
export const DOCS_PATH_PREFIX = "/docs";

export interface DocEntry {
  title: string;
  url: string;
  description: string;
}

export interface DocSection {
  title: string;
  heading: string;
  url: string;
  text: string;
  termCounts: Map<string, number>;
  length: number;
}

export interface SectionIndex {
  sections: DocSection[];
  docFrequency: Map<string, number>;
  averageLength: number;
}

export interface DocsData {
  entries: DocEntry[];
  sectionIndex: SectionIndex | null;
}

export interface Passage {
  title: string;
  heading?: string;
  url: string;
  /** Deep link to the section, for citing. */
  section_url?: string;
  text: string;
  /** True when the section continues past `text`; fetch it with get_doc + section. */
  truncated?: boolean;
}

export interface SearchOptions {
  /** Max pages in `results`. */
  limit?: number;
  /** Restrict to pages under this path prefix, e.g. "agent-setup". */
  area?: string;
  maxPassages?: number;
}

export interface SearchOutput {
  passages: Passage[];
  results: DocEntry[];
  /** Query words that matched nothing and were corrected to a near neighbour. */
  corrected?: Record<string, string>;
  /** Present when nothing matched: where to look instead. */
  hint?: string;
  topScore: number;
}

// ---------------------------------------------------------------------------
// URLs
// ---------------------------------------------------------------------------

/** `/docs/path.md` -> `/docs/path`: the page a person opens. */
export function toPageUrl(url: string): string {
  return url.replace(/\.mdx?$/, "");
}

/** Path below /docs, no extension: `https://www.bolna.ai/docs/a/b.md` -> `a/b`. */
export function docPath(url: string): string {
  try {
    return new URL(url).pathname
      .replace(DOCS_PATH_PREFIX, "")
      .replace(/^\/+|\/+$/g, "")
      .replace(/\.mdx?$/, "");
  } catch {
    return url;
  }
}

/** GitHub-style heading slug, which is what Mintlify uses for anchors. */
export function slugify(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[`*_~]/g, "")
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-");
}

// ---------------------------------------------------------------------------
// Tokens, stemming, synonyms
// ---------------------------------------------------------------------------

const STOPWORDS = new Set(
  "a an and are as at be by can do does for from how i in is it my of on or the this to what when where which with you your".split(
    " "
  )
);

/**
 * Light stemming so "messages", "interrupting" and "called" meet their base
 * forms. Short words are kept whole ("sms", "bed").
 */
export function normalizeWord(word: string): string {
  let w = word;
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  if (w.length > 5 && w.endsWith("ing")) return w.slice(0, -3);
  if (w.length > 5 && w.endsWith("ed")) return w.slice(0, -2);
  return w;
}

/** Words people write both ways; one spelling, so "hang up" finds "hangup". */
const SPLIT_WORDS: [RegExp, string][] = [
  [/\bhang up\b/g, "hangup"],
  [/\bvoice mail\b/g, "voicemail"],
  [/\bweb hook(s?)\b/g, "webhook$1"],
  [/\bhand off\b/g, "handoff"],
  [/\bcall back\b/g, "callback"],
  [/\bagent id\b/g, "agent_id"],
];

function joinSplitWords(lower: string): string {
  let out = lower;
  for (const [re, to] of SPLIT_WORDS) out = out.replace(re, to);
  return out;
}

/**
 * Words plus identifier compounds. `incremental_delay` yields `incremental`,
 * `delay` and the whole `incremental_delay`: the compound is rare, so an exact
 * field-name query lands on the pages that define it.
 */
export function tokenize(text: string): string[] {
  // "agent's" is the word "agent", not "agent" and "s".
  const lower = joinSplitWords(text.toLowerCase().replace(/['’]s\b/g, ""));
  const tokens: string[] = [];
  for (const word of lower.match(/[a-z0-9]+/g) ?? []) {
    if (!STOPWORDS.has(word)) tokens.push(normalizeWord(word));
  }
  for (const compound of lower.match(/[a-z0-9]+(?:[_-][a-z0-9]+)+/g) ?? []) {
    tokens.push(compound);
  }
  return tokens;
}

/**
 * Groups of phrases that mean the same thing in these docs. A query that
 * contains every word of any phrase also searches the rest of the group, at
 * a lower weight. Keep phrases specific: a generic word here would pull every
 * query toward one topic.
 */
const SYNONYM_GROUPS: string[][] = [
  ["hangup", "end call", "disconnect call", "terminate call"],
  ["voicemail", "answering machine", "machine detection"],
  ["transfer", "handoff", "escalate", "forward call", "human agent", "live agent"],
  ["interrupt", "interruption", "barge in", "talk over", "cuts off", "speaking over"],
  ["latency", "slow", "lag", "laggy", "response time"],
  ["knowledge base", "kb", "rag", "faq"],
  ["webhook", "callback url"],
  ["phone number", "caller id", "virtual number"],
  ["batch", "campaign", "bulk calling", "bulk calls", "csv upload"],
  ["sip trunk", "sip trunking", "byot", "bring your own telephony"],
  ["tts", "text to speech", "synthesizer"],
  ["asr", "stt", "speech to text", "transcriber", "transcription"],
  ["dtmf", "keypad", "touch tone", "ivr", "press digit"],
  ["pricing", "price", "cost", "billing", "credits", "per minute"],
  ["disposition", "extract", "extraction", "extracted data", "structured data"],
  ["outbound", "dial out", "outgoing"],
  ["inbound", "incoming", "receive calls"],
  ["multilingual", "hinglish", "code switching", "language switching"],
  ["function calling", "tool calling", "custom function", "function tool"],
  ["retry", "redial", "unanswered", "no answer"],
  ["silence", "idle timeout", "user inactive", "user not speaking"],
  ["troubleshoot", "debug", "not working", "failing"],
  ["whatsapp", "aisensy"],
  ["concurrency", "concurrent", "simultaneous", "at once", "same time", "parallel calls"],
  ["call length", "call duration", "max duration", "maximum duration", "time limit"],
  ["template", "prebuilt", "pre built", "starter agent"],
  ["api key", "api token", "bearer token", "authentication"],
  ["pronunciation", "mispronounce", "pronounce"],
];

const SYNONYM_WEIGHT = 0.4;
const CORRECTION_WEIGHT = 0.8;

const compiledGroups = SYNONYM_GROUPS.map((group) =>
  group.map((phrase) => tokenize(phrase).filter((t) => !t.includes("_") && !t.includes("-")))
);

export type TermWeights = Map<string, number>;

function containsRun(sequence: string[], run: string[]): boolean {
  if (run.length === 0 || run.length > sequence.length) return false;
  for (let i = 0; i + run.length <= sequence.length; i++) {
    if (run.every((token, j) => sequence[i + j] === token)) return true;
  }
  return false;
}

/**
 * Query terms at weight 1, plus synonyms at a lower weight. A phrase triggers
 * its group only when its words appear next to each other in the query, so
 * "end" and "call" far apart in a sentence don't read as "end call".
 */
export function expandQuery(query: string): TermWeights {
  const tokens = tokenize(query);
  const ordered = tokens.filter((t) => !t.includes("_") && !t.includes("-"));
  const weights: TermWeights = new Map([...new Set(tokens)].map((t) => [t, 1]));
  for (const group of compiledGroups) {
    if (!group.some((phrase) => containsRun(ordered, phrase))) continue;
    for (const phrase of group) {
      for (const token of phrase) {
        if (!weights.has(token)) weights.set(token, SYNONYM_WEIGHT);
      }
    }
  }
  return weights;
}

// ---------------------------------------------------------------------------
// Section index (BM25)
// ---------------------------------------------------------------------------

const TITLE_TERM_WEIGHT = 2;
const HEADING_TERM_WEIGHT = 3;
const BM25_K1 = 1.2;
const BM25_B = 0.75;
// Link lists at the end of pages repeat other pages' titles, so they match
// queries well but answer nothing.
const LINK_LIST_HEADING_RE = /^(next steps|related|see also|what's next|learn more|further reading)\b/i;

function cleanMarkdown(text: string): string {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Parses llms-full.txt: `# Title` + `Source: <url>` blocks, split at `##`/`###`. */
export function parseSections(fullText: string): DocSection[] {
  const sections: DocSection[] = [];
  const lines = fullText.split("\n");
  let page: { title: string; url: string } | null = null;
  let heading = "";
  let body: string[] = [];
  let inFence = false;

  const flush = () => {
    if (!page) return;
    const text = cleanMarkdown(body.join("\n"));
    body = [];
    if (!text || LINK_LIST_HEADING_RE.test(heading)) return;
    const termCounts = new Map<string, number>();
    const add = (words: string[], weight: number) => {
      for (const word of words) termCounts.set(word, (termCounts.get(word) ?? 0) + weight);
    };
    add(tokenize(text), 1);
    add(tokenize(page.title), TITLE_TERM_WEIGHT);
    add(tokenize(heading), HEADING_TERM_WEIGHT);
    let length = 0;
    for (const count of termCounts.values()) length += count;
    sections.push({ title: page.title, heading, url: page.url, text, termCounts, length });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const sourceUrl = /^Source: (https:\/\/www\.bolna\.ai\/docs\/\S+)/.exec(lines[i + 1] ?? "")?.[1];
    // A page starts at `# Title` followed by its Source line; a bare `# ` line
    // inside a page (e.g. in a quoted example) is just content.
    if (!inFence && line.startsWith("# ") && sourceUrl) {
      flush();
      page = { title: line.slice(2).trim(), url: toPageUrl(sourceUrl) };
      heading = "";
      i++;
      continue;
    }
    // A `##` line inside a code fence is code, not a heading.
    if (!inFence && /^#{2,3} /.test(line)) {
      flush();
      heading = line.replace(/^#+ /, "").trim();
      continue;
    }
    body.push(line);
  }
  flush();
  return sections;
}

export function buildSectionIndex(sections: DocSection[]): SectionIndex {
  const docFrequency = new Map<string, number>();
  let totalLength = 0;
  for (const section of sections) {
    totalLength += section.length;
    for (const term of section.termCounts.keys()) {
      docFrequency.set(term, (docFrequency.get(term) ?? 0) + 1);
    }
  }
  return {
    sections,
    docFrequency,
    averageLength: sections.length ? totalLength / sections.length : 1,
  };
}

function scoreSection(section: DocSection, terms: TermWeights, index: SectionIndex): number {
  const n = index.sections.length;
  const norm = 1 - BM25_B + (BM25_B * section.length) / index.averageLength;
  let score = 0;
  for (const [term, weight] of terms) {
    const tf = section.termCounts.get(term);
    if (!tf) continue;
    const df = index.docFrequency.get(term) ?? 0;
    const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
    score += weight * ((idf * tf * (BM25_K1 + 1)) / (tf + BM25_K1 * norm));
  }
  return score;
}

// ---------------------------------------------------------------------------
// Which part of the docs a query is probably about
// ---------------------------------------------------------------------------

// The API reference is ~30% of the pages and repeats every field name, so it
// outranks the guides on plain-language questions. It stays at full weight
// when the query reads like an API question.
const API_INTENT = new Set(
  "api endpoint request response payload curl post get put patch delete rest http header body parameter param schema json sdk".split(
    " "
  )
);
const CHANGELOG_INTENT = new Set("changelog release new update version added deprecate deprecated deprecation".split(" "));
const GUIDE_AREAS = new Set([
  "agent-setup",
  "agent-templates",
  "concepts",
  "customizations",
  "workflows",
  "tool-calling",
  "graph-agent",
  "prompting",
  "troubleshooting",
  "post-call",
  "outbound",
  "inbound",
  "knowledge-base",
  "production",
  "get-started",
  "quickstarts",
  "sip-trunking",
]);

/**
 * Builds the multiplier for a page given what the query is about. Plain-language queries
 * favour guides over the API reference, the changelog and third-party
 * tutorials; a query that names one of those (or reads like an API question)
 * gets it back at full weight.
 */
export function makePathWeigher(queryTokens: Set<string>): (url: string) => number {
  const tokens = [...queryTokens];
  const mentions = (words: Set<string>) => tokens.some((t) => words.has(t));
  const apiIntent = mentions(API_INTENT) || tokens.some((t) => t.includes("_"));
  const changelogIntent = mentions(CHANGELOG_INTENT);
  const tutorialIntent = queryTokens.has("tutorial");
  const cache = new Map<string, number>();

  return (url: string) => {
    const hit = cache.get(url);
    if (hit !== undefined) return hit;
    const path = docPath(url);
    const area = path.split("/")[0] ?? "";
    let weight: number;
    if (area === "api-reference") {
      weight = apiIntent ? 1 : 0.75;
    } else if (area === "changelog") {
      weight = changelogIntent ? 1 : 0.6;
    } else if (area === "tutorials" || path.includes("/tutorials/")) {
      const named = tokenize(path.replace(/[/-]/g, " ")).some((t) => queryTokens.has(t) && t !== "tutorial");
      weight = named || tutorialIntent ? 1 : 0.7;
    } else {
      weight = GUIDE_AREAS.has(area) ? 1.15 : 1;
    }
    cache.set(url, weight);
    return weight;
  };
}

/**
 * Pages to rank above everything else on a topic: the native feature, ahead of
 * third-party tutorials whose titles repeat the query ("send WhatsApp after a
 * call with Make.com"). Kept from the original search; the path weights above
 * cover the general case.
 */
const SEARCH_BOOSTS: { path: string; terms: string[]; factor: number }[] = [
  { path: "workflows/aisensy-whatsapp", terms: ["whatsapp", "aisensy", "wa"], factor: 3 },
  { path: "workflows/introduction", terms: ["whatsapp", "workflow", "workflows"], factor: 1.5 },
];

export function boostFactor(url: string, queryWords: string[]): number {
  const path = docPath(url);
  let factor = 1;
  for (const boost of SEARCH_BOOSTS) {
    if (boost.path === path && boost.terms.some((term) => queryWords.includes(term))) factor *= boost.factor;
  }
  return factor;
}

// ---------------------------------------------------------------------------
// Typos
// ---------------------------------------------------------------------------

/** Edit distance up to `max`; returns max + 1 as soon as it is exceeded. */
function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const v = Math.min((prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
      cur.push(v);
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length] ?? max + 1;
}

/**
 * A query word that appears nowhere in the docs is probably a typo: swap in the
 * most common word within one edit (two for long words).
 */
function correctTypos(terms: TermWeights, index: SectionIndex): Record<string, string> {
  // No prototype: a query word like "__proto__" must be a plain key.
  const corrected: Record<string, string> = Object.create(null);
  let vocabulary: string[] | null = null;
  for (const [term] of [...terms]) {
    if (term.length < 5 || term.includes("_") || term.includes("-") || index.docFrequency.has(term)) continue;
    vocabulary ??= [...index.docFrequency.keys()].filter((t) => !t.includes("_") && !t.includes("-"));
    const max = term.length > 8 ? 2 : 1;
    let best: string | null = null;
    let bestDf = 0;
    for (const candidate of vocabulary) {
      if (editDistance(term, candidate, max) > max) continue;
      const df = index.docFrequency.get(candidate) ?? 0;
      if (df > bestDf) {
        best = candidate;
        bestDf = df;
      }
    }
    if (best && !terms.has(best)) {
      terms.set(best, CORRECTION_WEIGHT);
      corrected[term] = best;
    }
  }
  return corrected;
}

// ---------------------------------------------------------------------------
// Passages
// ---------------------------------------------------------------------------

export const MAX_PASSAGES = 4;
export const MAX_PASSAGES_PER_PAGE = 2;
export const PASSAGE_CHARS = 1400;
/** Cap on all passage text in one response, so one search can't flood a context window. */
export const TOTAL_PASSAGE_CHARS = 5000;

/** Paragraph-level blocks; a fenced code block or a table is never split. */
export function splitBlocks(text: string): string[] {
  const blocks: string[] = [];
  let cur: string[] = [];
  let inFence = false;
  const flush = () => {
    const block = cur.join("\n").trim();
    if (block) blocks.push(block);
    cur = [];
  };
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      if (!inFence) flush();
      inFence = !inFence;
      cur.push(line);
      if (!inFence) flush();
      continue;
    }
    if (!inFence && line.trim() === "") {
      flush();
      continue;
    }
    cur.push(line);
  }
  flush();
  return blocks;
}

/**
 * The part of a section to show: the blocks that mention the query most, with
 * their neighbours, in original order, never cut mid-block. A block bigger
 * than the budget on its own is cut at a line break.
 */
export function pickPassageText(
  text: string,
  terms: TermWeights,
  budget: number
): { text: string; truncated: boolean } {
  if (text.length <= budget) return { text, truncated: false };
  const blocks = splitBlocks(text);
  const scores = blocks.map((block) => {
    const counts = new Set(tokenize(block));
    let s = 0;
    for (const [term, weight] of terms) if (counts.has(term)) s += weight;
    return s;
  });
  let start = 0;
  for (let i = 1; i < blocks.length; i++) if ((scores[i] ?? 0) > (scores[start] ?? 0)) start = i;

  const chosen = new Set<number>([start]);
  let used = (blocks[start] ?? "").length;
  let lo = start - 1;
  let hi = start + 1;
  // Grow outward, preferring whichever neighbour matches the query better.
  while (lo >= 0 || hi < blocks.length) {
    const loScore = lo >= 0 ? (scores[lo] ?? 0) : -1;
    const hiScore = hi < blocks.length ? (scores[hi] ?? 0) : -1;
    const takeHi = hiScore >= loScore;
    const idx = takeHi ? hi : lo;
    const len = (blocks[idx] ?? "").length + 2;
    if (used + len > budget) break;
    chosen.add(idx);
    used += len;
    if (takeHi) hi++;
    else lo--;
  }
  let picked = [...chosen].sort((a, b) => a - b).map((i) => blocks[i] ?? "").join("\n\n");
  if (picked.length > budget) {
    const cut = picked.slice(0, budget);
    const lineBreak = cut.lastIndexOf("\n");
    picked = cut.slice(0, lineBreak > budget / 2 ? lineBreak : budget);
  }
  return { text: picked, truncated: true };
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

const META_TITLE_WEIGHT = 3;
const META_URL_WEIGHT = 2;
const META_DESCRIPTION_WEIGHT = 1;

function scoreEntry(entry: DocEntry, terms: TermWeights): number {
  const title = new Set(tokenize(entry.title));
  const url = new Set(tokenize(docPath(entry.url).replace(/\//g, " ").replace(/-/g, " ")));
  const description = new Set(tokenize(entry.description));
  let score = 0;
  for (const [term, weight] of terms) {
    if (title.has(term)) score += META_TITLE_WEIGHT * weight;
    if (url.has(term)) score += META_URL_WEIGHT * weight;
    if (description.has(term)) score += META_DESCRIPTION_WEIGHT * weight;
  }
  return score;
}

function inArea(url: string, area: string | undefined): boolean {
  if (!area) return true;
  const path = docPath(url);
  return path === area || path.startsWith(`${area}/`);
}

export function normalizeArea(area: string | undefined): string | undefined {
  const cleaned = area?.trim().replace(/^\/+|\/+$/g, "").replace(/^docs\//, "");
  return cleaned ? cleaned.toLowerCase() : undefined;
}

export function searchDocs(data: DocsData, query: string, options: SearchOptions = {}): SearchOutput {
  const limit = options.limit ?? 8;
  const maxPassages = options.maxPassages ?? MAX_PASSAGES;
  const area = normalizeArea(options.area);
  const terms = expandQuery(query);
  const index = data.sectionIndex;
  const corrected = index ? correctTypos(terms, index) : {};
  const queryTokens = new Set(terms.keys());
  const queryWords = query.toLowerCase().split(/\s+/).filter(Boolean);

  const pathWeightOf = makePathWeigher(queryTokens);
  const weightOf = (url: string) => pathWeightOf(url) * boostFactor(url, queryWords);

  // Section scores, best first.
  const ranked = index
    ? index.sections
        .filter((s) => inArea(s.url, area))
        .map((section) => ({ section, score: scoreSection(section, terms, index) * weightOf(section.url) }))
        .filter((r) => r.score > 0)
        .sort((a, b) => b.score - a.score)
    : [];

  // Pages: the best section on the page plus how well title, URL and
  // description match, each scaled to 0..1 so neither swamps the other.
  const bestByPage = new Map<string, number>();
  for (const { section, score } of ranked) {
    if (!bestByPage.has(section.url)) bestByPage.set(section.url, score);
  }
  const maxSection = Math.max(0, ...bestByPage.values());
  const metaScored = data.entries
    .filter((e) => inArea(e.url, area))
    .map((entry) => ({ entry, meta: scoreEntry(entry, terms) * weightOf(entry.url) }));
  const maxMeta = Math.max(0, ...metaScored.map((m) => m.meta));
  const scoredPages = metaScored
    .map(({ entry, meta }) => {
      const section = bestByPage.get(entry.url) ?? 0;
      const score =
        (maxSection ? 0.65 * (section / maxSection) : 0) + (maxMeta ? 0.35 * (meta / maxMeta) : 0);
      return { entry, score: index ? score : maxMeta ? meta / maxMeta : 0 };
    })
    .filter((p) => p.score > 0)
    .sort((a, b) => b.score - a.score);
  const pages = scoredPages.slice(0, limit).map((p) => p.entry);

  // Passages come from the best pages first: a section's own score says how
  // well its text matches, the page's score adds whether the page as a whole
  // (title, URL, description) is about the query. Without that, a short
  // "overview" page that lists every topic beats the page that is about it.
  const pageScore = new Map(scoredPages.map((p) => [p.entry.url, p.score]));
  const bySectionThenPage = maxSection
    ? [...ranked]
        .map((r) => ({ ...r, composite: 0.6 * (r.score / maxSection) + 0.4 * (pageScore.get(r.section.url) ?? 0) }))
        .sort((a, b) => b.composite - a.composite)
    : ranked.map((r) => ({ ...r, composite: r.score }));

  // Passages: at most two per page, within a character budget.
  const perPage = new Map<string, number>();
  const passages: Passage[] = [];
  let remaining = TOTAL_PASSAGE_CHARS;
  for (const { section } of bySectionThenPage) {
    if (passages.length >= maxPassages) break;
    const taken = perPage.get(section.url) ?? 0;
    if (taken >= MAX_PASSAGES_PER_PAGE) continue;
    const budget = Math.min(PASSAGE_CHARS, passages.length === 0 ? PASSAGE_CHARS : remaining);
    if (budget < 300) break;
    const picked = pickPassageText(section.text, terms, budget);
    perPage.set(section.url, taken + 1);
    remaining -= picked.text.length;
    passages.push({
      title: section.title,
      heading: section.heading || undefined,
      url: section.url,
      section_url: section.heading ? `${section.url}#${slugify(section.heading)}` : undefined,
      text: picked.text,
      truncated: picked.truncated || undefined,
    });
  }

  const topScore = ranked[0]?.score ?? 0;
  const output: SearchOutput = { passages, results: pages, topScore };
  if (Object.keys(corrected).length > 0) output.corrected = corrected;
  if (passages.length === 0 && pages.length === 0) {
    output.hint = area
      ? `No matches under "${area}". Try again without area, or with different words.`
      : "No matches. Try fewer or different words, a field name like `incremental_delay`, or a product area like `agent-setup`, `outbound` or `sip-trunking`.";
  }
  return output;
}

// ---------------------------------------------------------------------------
// Page shaping for get_doc
// ---------------------------------------------------------------------------

export interface Heading {
  level: number;
  text: string;
  slug: string;
  /** Offset of the heading line in the markdown. */
  start: number;
}

/** `##` and `###` headings outside code fences. */
export function listHeadings(markdown: string): Heading[] {
  const headings: Heading[] = [];
  let inFence = false;
  let offset = 0;
  for (const line of markdown.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const m = !inFence ? /^(#{2,3}) (.+)$/.exec(line) : null;
    if (m) {
      const text = (m[2] ?? "").trim();
      headings.push({ level: (m[1] ?? "").length, text, slug: slugify(text), start: offset });
    }
    offset += line.length + 1;
  }
  return headings;
}

/**
 * One section of a page, from its heading to the next heading at the same or a
 * higher level. Matches a slug exactly first, then the heading text ignoring
 * case, then a heading that contains the words.
 */
export function extractSection(
  markdown: string,
  wanted: string
): { text: string; heading: Heading } | { error: string; headings: Heading[] } {
  const headings = listHeadings(markdown);
  const key = wanted.trim().replace(/^#/, "");
  const slug = slugify(key);
  const lower = key.toLowerCase();
  const found =
    headings.find((h) => h.slug === slug) ??
    headings.find((h) => h.text.toLowerCase() === lower) ??
    headings.find((h) => h.text.toLowerCase().includes(lower) || h.slug.includes(slug));
  if (!found) return { error: `No section matching "${wanted}" on this page.`, headings };
  const idx = headings.indexOf(found);
  const next = headings.slice(idx + 1).find((h) => h.level <= found.level);
  return { text: markdown.slice(found.start, next ? next.start : undefined).trimEnd(), heading: found };
}

/** Outline lines for a page, for a model deciding which section to fetch. */
export function outline(headings: Heading[]): string {
  return headings.map((h) => `${h.level === 3 ? "  " : ""}- ${h.text} (section: ${h.slug})`).join("\n");
}

/**
 * A slice of `markdown` of about `maxChars` from `offset`, ending at a block
 * boundary rather than mid-sentence or mid-code-block.
 */
export function slicePage(
  markdown: string,
  offset: number,
  maxChars: number
): { text: string; start: number; end: number; total: number } {
  const total = markdown.length;
  const start = Math.min(Math.max(0, offset), total);
  if (total - start <= maxChars) return { text: markdown.slice(start), start, end: total, total };

  const window = markdown.slice(start, start + maxChars);
  // Prefer to end after a blank line outside a code fence, else at a line break.
  let end = -1;
  let inFence = false;
  let pos = 0;
  for (const line of window.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    pos += line.length + 1;
    if (!inFence && line.trim() === "" && pos <= window.length) end = pos;
  }
  if (end < maxChars / 2) {
    const lineBreak = window.lastIndexOf("\n");
    end = lineBreak > maxChars / 2 ? lineBreak + 1 : window.length;
  }
  return { text: window.slice(0, end), start, end: start + end, total };
}

/** The closest page titles and paths to a missing or guessed page. */
export function suggestPages(entries: DocEntry[], input: string, count = 3): DocEntry[] {
  const terms = new Map(tokenize(input.replace(/[/.-]+/g, " ")).map((t) => [t, 1]));
  if (terms.size === 0) return [];
  return entries
    .map((entry) => ({ entry, score: scoreEntry(entry, terms) }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, count)
    .map((r) => r.entry);
}
