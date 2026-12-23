import { context, trace, SpanKind, SpanStatusCode, type Span } from "@opentelemetry/api";
import { SamplingDecision, type ReadableSpan, type Sampler, type SamplingResult, type SpanProcessor } from "@opentelemetry/sdk-trace-base";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { clientName } from "./mcp-call-context";

const tracer = trace.getTracer("bolna-mcp");

// JSON-RPC codes for caller mistakes (bad params, unknown tool). The OTel MCP convention says
// these are not server errors, so they must not inflate the error rate.
const CALLER_ERRORS = new Set([-32700, -32600, -32601, -32602, -32002]);

type Handler = (...args: any[]) => any;

// Everything an MCP span may carry. Spans are created with exactly these keys (see wrap and
// recordEscapingError), and a test fails if a new key appears here without a deliberate change.
export const MCP_SPAN_ATTRIBUTES = [
  "mcp.method.name",
  "gen_ai.tool.name",
  "gen_ai.prompt.name",
  "gen_ai.operation.name",
  "app.mcp.surface",
  "network.transport",
  "app.mcp.client",
  "error.type",
  "rpc.status_code",
  "http.response.status_code",
  "app.mcp.error.reason",
  "app.mcp.error.code",
] as const;

const PLAIN_NAME = /^[a-z0-9_]{1,64}$/;
const NOT_RECORDED: SamplingResult = { decision: SamplingDecision.NOT_RECORD };
const RECORDED: SamplingResult = { decision: SamplingDecision.RECORD_AND_SAMPLED };

/**
 * Lets only MCP tool and prompt spans exist. Next.js request spans and every outgoing fetch span
 * (their URLs carry ids, phone numbers and query strings) are never recorded, so they cannot be
 * exported, and the collector on the other side does not have to redact them.
 */
export const mcpOnlySampler: Sampler = {
  shouldSample(_context, _traceId, _spanName, _spanKind, attributes) {
    const method = attributes?.["mcp.method.name"];
    const nameKey = method === "tools/call" ? "gen_ai.tool.name" : method === "prompts/get" ? "gen_ai.prompt.name" : undefined;
    if (!nameKey) return NOT_RECORDED;
    const name = attributes?.[nameKey];
    return typeof name === "string" && PLAIN_NAME.test(name) ? RECORDED : NOT_RECORDED;
  },
  toString: () => "McpOnlySampler",
};

// Why a call failed, as a fixed label. This is what we record instead of the error text: the text comes
// from the Bolna API body or the caller's own input, so it can hold phone numbers, names or keys.
function reasonFor(status: number): string {
  if (status === 400) return "bad_request";
  if (status === 401) return "unauthorized";
  if (status === 402) return "payment_required";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 408) return "timeout";
  if (status === 409) return "conflict";
  if (status === 422) return "invalid_input";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "upstream_error";
  return "upstream_other";
}

interface Failure { reason: string; status?: number; code?: string }

// Errors from fetch() itself (network, DNS, timeout, a body that dies mid-read): no HTTP answer.
const unreachable = new WeakSet<object>();
export function markUnreachable(err: unknown): void {
  if (err && typeof err === "object") unreachable.add(err);
}

/**
 * Names the failure by the error that actually leaves the tool, never by an earlier one the tool handled.
 * Duck-typed on name, so this file does not import errors.ts (which calls it). No message is read.
 */
function classify(err: unknown): Failure {
  const e = err as { name?: unknown; status?: unknown; code?: unknown } | null;
  if (e && e.name === "MissingApiKeyError") return { reason: "missing_api_key" };
  if (e && e.name === "BolnaApiError" && typeof e.status === "number") {
    // The code is chosen by Bolna, not the caller, but keep it to a plain token anyway.
    const code = typeof e.code === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(e.code) ? e.code : undefined;
    return { reason: reasonFor(e.status), status: e.status, code };
  }
  if (e && typeof e === "object" && unreachable.has(e)) return { reason: "upstream_unreachable" };
  return { reason: "other" };
}

// Held until the result is known, then written only if the call failed.
const failures = new WeakMap<object, Failure>();

/** Called by toErrorResult with the error that is about to be returned to the caller. */
export function recordEscapingError(err: unknown): void {
  const span = trace.getActiveSpan();
  if (!span || !span.isRecording()) return;
  failures.set(span, classify(err));
}

function applyFailure(span: Span): void {
  const f = failures.get(span) ?? { reason: "other" };
  span.setAttribute("app.mcp.error.reason", f.reason);
  if (f.status !== undefined) span.setAttribute("http.response.status_code", f.status);
  if (f.code) span.setAttribute("app.mcp.error.code", f.code);
}

// Only these client apps are named on a span; the rest are "other". A User-Agent is caller-controlled, so a
// plain-looking token can still be a phone number or a customer name.
const KNOWN_CLIENTS = ["claude", "cursor", "codex", "openai", "chatgpt", "vscode", "visual-studio-code", "windsurf", "cline", "continue", "zed", "goose", "gemini", "opencode", "mcp-remote", "n8n", "postman", "curl", "node", "python", "undici"];
function knownClient(client: string | undefined): string | undefined {
  if (!client) return undefined;
  return KNOWN_CLIENTS.find((k) => client === k || client.startsWith(k + "-") || client.startsWith(k + "_")) ? client : "other";
}

/**
 * Defence in depth for what @vercel/otel adds on its own (on Vercel it copies http.user_agent, http.referer,
 * vercel.request_id and the host onto the first span of a trace). Runs before the exporting processor and removes
 * every attribute that is not on MCP_SPAN_ATTRIBUTES.
 */
export class AllowlistSpanProcessor implements SpanProcessor {
  private allowed = new Set<string>(MCP_SPAN_ATTRIBUTES);
  onStart(): void {}
  onEnd(span: ReadableSpan): void {
    const attrs = span.attributes as Record<string, unknown>;
    for (const key of Object.keys(attrs)) if (!this.allowed.has(key)) delete attrs[key];
  }
  forceFlush(): Promise<void> { return Promise.resolve(); }
  shutdown(): Promise<void> { return Promise.resolve(); }
}

function wrap(method: "tools/call" | "prompts/get", name: string, surface: string, handler: Handler): Handler {
  // The SDK always passes `extra` as the LAST argument.
  return async (...args: any[]) => {
    const extra = args[args.length - 1] ?? {};
    const parent = context.active();
    const ua = extra.requestInfo?.headers?.["user-agent"];
    const client = knownClient(clientName(typeof ua === "string" ? ua : undefined));
    const span = tracer.startSpan(
      `${method} ${name}`,
      {
        kind: SpanKind.SERVER,
        // Every call is its own trace. A caller's traceparent / tracestate is never joined (tracestate is free text),
        // and two calls in one trace would end each other early inside @vercel/otel.
        root: true,
        // Names only. Never arguments or results: api_key, phone numbers and transcripts would leak.
        attributes: {
          "mcp.method.name": method,
          [method === "tools/call" ? "gen_ai.tool.name" : "gen_ai.prompt.name"]: name,
          ...(method === "tools/call" ? { "gen_ai.operation.name": "execute_tool" } : {}),
          "app.mcp.surface": surface,
          "network.transport": "tcp",
          ...(client ? { "app.mcp.client": client } : {}),
        },
      },
      parent
    );
    try {
      // Active span while the handler runs, so its fetch calls become child spans.
      const result = await context.with(trace.setSpan(parent, span), () => handler(...args));
      if (result?.isError) {
        span.setAttribute("error.type", "tool_error");
        applyFailure(span);
        span.setStatus({ code: SpanStatusCode.ERROR });
      }
      return result;
    } catch (err: any) {
      const code = typeof err?.code === "number" ? err.code : undefined;
      if (code !== undefined) span.setAttribute("rpc.status_code", String(code));
      if (code === undefined || !CALLER_ERRORS.has(code)) {
        const name = typeof err?.name === "string" && /^[A-Za-z0-9_.]{1,64}$/.test(err.name) ? err.name : "_OTHER";
        span.setAttribute("error.type", code !== undefined ? String(code) : name);
        failures.set(span, classify(err));
        applyFailure(span);
        // No message: it can contain customer data.
        span.setStatus({ code: SpanStatusCode.ERROR });
      }
      throw err;
    } finally {
      span.end();
    }
  };
}

/**
 * Gives every tool call and prompt get a span, without touching any tool file. Replaces
 * registerTool / registerPrompt on the server, so it must run before registerAllTools.
 */
export function instrumentMcpServer(server: McpServer, surface: string) {
  const s = server as any;
  const registerTool = s.registerTool.bind(server);
  s.registerTool = (name: string, config: unknown, cb: Handler, ...rest: unknown[]) =>
    registerTool(name, config, wrap("tools/call", name, surface, cb), ...rest);
  const registerPrompt = s.registerPrompt.bind(server);
  s.registerPrompt = (name: string, config: unknown, cb: Handler, ...rest: unknown[]) =>
    registerPrompt(name, config, wrap("prompts/get", name, surface, cb), ...rest);
}
