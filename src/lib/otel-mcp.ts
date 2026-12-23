import { context, propagation, trace, SpanKind, SpanStatusCode, type Context, type Span } from "@opentelemetry/api";
import { SamplingDecision, type Sampler, type SamplingResult } from "@opentelemetry/sdk-trace-base";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { clientName } from "./mcp-call-context";

const tracer = trace.getTracer("bolna-mcp");

// JSON-RPC codes for caller mistakes (bad params, unknown tool). The OTel MCP convention says
// these are not server errors, so they must not inflate the error rate.
const CALLER_ERRORS = new Set([-32700, -32600, -32601, -32602, -32002]);

type Handler = (...args: any[]) => any;

// Everything an MCP span may carry. Spans are created with exactly these keys (see wrap and
// recordUpstreamError), and a test fails if a new key appears here without a deliberate change.
export const MCP_SPAN_ATTRIBUTES = [
  "mcp.method.name",
  "gen_ai.tool.name",
  "gen_ai.prompt.name",
  "gen_ai.operation.name",
  "app.mcp.surface",
  "network.transport",
  "app.mcp.client",
  "jsonrpc.request.id",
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
// Held until the call's result is known: a tool may recover from an upstream error (for example a 404 on a
// lookup it can do without) and still succeed, and then the span must carry no error labels.
const failures = new WeakMap<object, Failure>();

function noteFailure(f: Failure): void {
  const span = trace.getActiveSpan();
  if (!span || !span.isRecording()) return;
  failures.set(span, f);
}

/**
 * Called where the Bolna API answers with an error. Remembers the HTTP status, a fixed reason and the API's
 * short machine code for the active tool span. Never the message or the body.
 */
export function recordUpstreamError(status: number, code?: string): void {
  // The code is chosen by Bolna, not the caller, but keep it to a plain token anyway.
  noteFailure({ reason: reasonFor(status), status, code: code && /^[A-Za-z0-9_.-]{1,64}$/.test(code) ? code : undefined });
}

/** For failures with no API answer: "missing_api_key" or "upstream_unreachable" (network error, no response). */
export function recordFailureReason(reason: "missing_api_key" | "upstream_unreachable"): void {
  noteFailure({ reason });
}

function applyFailure(span: Span): void {
  const f = failures.get(span);
  // Failed with no recorded cause: the tool itself rejected the call.
  span.setAttribute("app.mcp.error.reason", f?.reason ?? "other");
  if (f?.status !== undefined) span.setAttribute("http.response.status_code", f.status);
  if (f?.code) span.setAttribute("app.mcp.error.code", f.code);
}

// If the client sent W3C traceparent in params._meta, continue the client's trace. Only traceparent is read:
// tracestate is free text from the caller and would be exported with the span.
function parentFrom(meta?: Record<string, unknown>): Context {
  const traceparent = typeof meta?.traceparent === "string" ? meta.traceparent : undefined;
  if (!traceparent) return context.active();
  return propagation.extract(context.active(), { traceparent }, {
    keys: (c) => Object.keys(c),
    get: (c, k) => (c as Record<string, string>)[k],
  });
}

function wrap(method: "tools/call" | "prompts/get", name: string, surface: string, handler: Handler): Handler {
  // The SDK always passes `extra` as the LAST argument.
  return async (...args: any[]) => {
    const extra = args[args.length - 1] ?? {};
    const parent = parentFrom(extra._meta);
    const ua = extra.requestInfo?.headers?.["user-agent"];
    const client = clientName(typeof ua === "string" ? ua : undefined);
    const span = tracer.startSpan(
      `${method} ${name}`,
      {
        kind: SpanKind.SERVER,
        // Names only. Never arguments or results: api_key, phone numbers and transcripts would leak.
        attributes: {
          "mcp.method.name": method,
          [method === "tools/call" ? "gen_ai.tool.name" : "gen_ai.prompt.name"]: name,
          ...(method === "tools/call" ? { "gen_ai.operation.name": "execute_tool" } : {}),
          "app.mcp.surface": surface,
          "network.transport": "tcp",
          ...(client ? { "app.mcp.client": client } : {}),
          ...(safeRequestId(extra.requestId) ? { "jsonrpc.request.id": safeRequestId(extra.requestId) } : {}),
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
        if (name === "MissingApiKeyError") failures.set(span, { reason: "missing_api_key" });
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

// The JSON-RPC id is chosen by the caller, so it is untrusted input: keep only short, plain ids.
function safeRequestId(id: unknown): string | undefined {
  const v = String(id ?? "");
  return /^[A-Za-z0-9_-]{1,24}$/.test(v) && !/^(bn|sa|sk)-/.test(v) ? v : undefined;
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
