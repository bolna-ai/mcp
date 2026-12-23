import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { context, propagation, trace, SpanStatusCode, SpanKind } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { mcpOnlySampler, MCP_SPAN_ATTRIBUTES } from "../src/lib/otel-mcp";

const API_KEY = "bn-test-connection-key";
const exporter = new InMemorySpanExporter();
// @vercel/otel registers the W3C propagator in production; a bare test provider needs it set.
propagation.setGlobalPropagator(new W3CTraceContextPropagator());
// ...and so does the async context manager that makes the tool span "active" for code the handler calls.
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
// Same sampler as instrumentation.ts, so these tests see what production would export.
trace.setGlobalTracerProvider(new BasicTracerProvider({ sampler: mcpOnlySampler, spanProcessors: [new SimpleSpanProcessor(exporter)] }));

type Route = { POST: (req: Request) => Promise<Response> };
let bolnaApi: http.Server;
let full: Route;
let connector: Route;
let rpcId = 0;

before(async () => {
  // Stand-in for api.bolna.ai: 500 for agent "broken", 200 otherwise.
  bolnaApi = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const url = req.url ?? "";
      const status = url.includes("broken") ? 500 : url.includes("missing") ? 404 : url.includes("throttled") ? 429 : 200;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(
        JSON.stringify(
          status === 200
            ? { id: "ok" }
            : { detail: { code: status === 404 ? "AGENT_NOT_FOUND" : "SOME CODE with spaces", message: "customer data in an error body: +919999000111" } }
        )
      );
    });
  });
  await new Promise<void>((resolve) => bolnaApi.listen(0, "127.0.0.1", resolve));
  process.env.BOLNA_BASE_URL = `http://127.0.0.1:${(bolnaApi.address() as AddressInfo).port}`;

  const { createBolnaMcpRoute } = await import("../src/lib/mcp-route");
  const { restrictToDirectorySurface, DIRECTORY_TOOLS } = await import("../src/tools/directory-surface");
  full = createBolnaMcpRoute({ basePath: "/api" });
  connector = createBolnaMcpRoute({
    basePath: "/api/connector",
    surface: "connector",
    configureServer: (server) => restrictToDirectorySurface(server, DIRECTORY_TOOLS),
  });
});

after(() => bolnaApi.close());
beforeEach(() => exporter.reset());

async function rpc(route: Route, basePath: string, method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}, id: unknown = ++rpcId) {
  const res = await route.POST(
    new Request(`http://localhost${basePath}/mcp`, {
      method: "POST",
      headers: {
        ...headers,
        authorization: `Bearer ${API_KEY}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    })
  );
  const text = await res.text();
  const data = text.split("\n").find((line) => line.startsWith("data: "));
  return JSON.parse(data ? data.slice("data: ".length) : text);
}

const mcpSpans = () => exporter.getFinishedSpans().filter((s) => s.attributes["mcp.method.name"] !== undefined);

test("a tool call produces one SERVER span named method + tool, with the OTel MCP attributes", async () => {
  await rpc(full, "/api", "tools/call", { name: "get_agent", arguments: { agent_id: "agent-1" } });
  const spans = mcpSpans();
  assert.equal(spans.length, 1);
  const span = spans[0]!;
  assert.equal(span.name, "tools/call get_agent");
  assert.equal(span.kind, SpanKind.SERVER);
  assert.equal(span.attributes["mcp.method.name"], "tools/call");
  assert.equal(span.attributes["gen_ai.tool.name"], "get_agent");
  assert.equal(span.attributes["gen_ai.operation.name"], "execute_tool");
  assert.equal(span.attributes["app.mcp.surface"], "full");
  assert.notEqual(span.status.code, SpanStatusCode.ERROR);
});

test("spans never carry arguments, the api key, or error text", async () => {
  await rpc(full, "/api", "tools/call", { name: "get_agent", arguments: { agent_id: "agent-secret-123", api_key: "bn-override-key" } });
  await rpc(full, "/api", "tools/call", { name: "get_agent", arguments: { agent_id: "broken-agent-777" } });
  const dump = JSON.stringify(exporter.getFinishedSpans().map((s) => ({ n: s.name, a: s.attributes, st: s.status, ev: s.events })));
  for (const leaked of ["agent-secret-123", "bn-override-key", API_KEY, "broken-agent-777", "customer data in an error body"]) {
    assert.ok(!dump.includes(leaked), `span data contains ${leaked}`);
  }
});

test("a tool that returns isError marks the span as an error with error.type tool_error", async () => {
  const res = await rpc(full, "/api", "tools/call", { name: "get_agent", arguments: { agent_id: "broken-agent" } });
  assert.equal(res.result.isError, true);
  const span = mcpSpans()[0]!;
  assert.equal(span.attributes["error.type"], "tool_error");
  assert.equal(span.status.code, SpanStatusCode.ERROR);
  assert.equal(span.status.message, undefined, "no message: it can contain customer data");
});

test("a prompt get produces a prompts/get span", async () => {
  const list = await rpc(full, "/api", "prompts/list");
  const name = list.result.prompts[0].name as string;
  await rpc(full, "/api", "prompts/get", { name, arguments: {} });
  const span = mcpSpans().find((s) => s.attributes["mcp.method.name"] === "prompts/get");
  assert.ok(span, "prompts/get span exists");
  assert.equal(span!.attributes["gen_ai.prompt.name"], name);
});

test("the connector surface is labelled, and tools outside its allowlist produce no span", async () => {
  await rpc(connector, "/api/connector", "tools/call", { name: "get_agent", arguments: { agent_id: "agent-1" } });
  assert.equal(mcpSpans()[0]!.attributes["app.mcp.surface"], "connector");
  exporter.reset();
  await rpc(connector, "/api/connector", "tools/call", { name: "list_trunk_calls", arguments: { trunk_id: "t" } });
  assert.equal(mcpSpans().length, 0);
});

test("the client app name from the user agent is on the span, key-shaped values are not", async () => {
  await rpc(full, "/api", "tools/call", { name: "get_agent", arguments: { agent_id: "a" } }, { "user-agent": "claude-code/2.1.0 (darwin)" });
  assert.equal(mcpSpans()[0]!.attributes["app.mcp.client"], "claude-code");
  exporter.reset();
  await rpc(full, "/api", "tools/call", { name: "get_agent", arguments: { agent_id: "a" } }, { "user-agent": "bn-realkey123/1" });
  assert.equal(mcpSpans()[0]!.attributes["app.mcp.client"], undefined);
  // A plain-looking token is still caller-controlled: only known client apps are named, the rest are "other".
  for (const [ua, want] of [["cursor/0.50", "cursor"], ["codex-mcp-client/0.179.0", "codex-mcp-client"], ["919999000111/1.0", "other"], ["rahul-sharma/1", "other"]] as const) {
    exporter.reset();
    await rpc(full, "/api", "tools/call", { name: "get_agent", arguments: { agent_id: "a" } }, { "user-agent": ua });
    assert.equal(mcpSpans()[0]!.attributes["app.mcp.client"], want, ua);
  }
});

test("every call is its own root trace: a caller's traceparent is not joined", async () => {
  const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
  await rpc(full, "/api", "tools/call", {
    name: "get_agent",
    arguments: { agent_id: "a" },
    _meta: { traceparent: `00-${traceId}-00f067aa0ba902b7-01` },
  });
  const span = mcpSpans()[0]!;
  assert.notEqual(span.spanContext().traceId, traceId);
  assert.equal(span.parentSpanContext, undefined);
});

test("a caller mistake does not count as an error; a server fault does, without its message", async () => {
  const { instrumentMcpServer } = await import("../src/lib/otel-mcp");
  const handlers = new Map<string, (...a: unknown[]) => unknown>();
  const fake = {
    registerTool: (name: string, _c: unknown, cb: (...a: unknown[]) => unknown) => void handlers.set(name, cb),
    registerPrompt: (name: string, _c: unknown, cb: (...a: unknown[]) => unknown) => void handlers.set(name, cb),
  };
  instrumentMcpServer(fake as never, "full");
  fake.registerTool("bad_params", {}, () => {
    throw Object.assign(new Error("secret detail"), { code: -32602 });
  });
  fake.registerTool("boom", {}, () => {
    throw new TypeError("customer phone +919999000111");
  });
  await assert.rejects(() => handlers.get("bad_params")!({}, {}) as Promise<unknown>);
  await assert.rejects(() => handlers.get("boom")!({}, {}) as Promise<unknown>);
  const [bad, boom] = exporter.getFinishedSpans();
  assert.notEqual(bad!.status.code, SpanStatusCode.ERROR);
  assert.equal(bad!.attributes["rpc.status_code"], "-32602");
  assert.equal(boom!.status.code, SpanStatusCode.ERROR);
  assert.equal(boom!.attributes["error.type"], "TypeError");
  assert.ok(!JSON.stringify({ a: boom!.attributes, s: boom!.status, e: boom!.events }).includes("+919999000111"));
});

test("the caller's JSON-RPC id is never exported, whatever it looks like", async () => {
  for (const id of [7, "abc-12", 919999000111, "919999000111", "bn-secretsecretsecret"]) {
    exporter.reset();
    await rpc(full, "/api", "tools/call", { name: "get_agent", arguments: { agent_id: "agent-1" } }, {}, id);
    const span = mcpSpans()[0]!;
    assert.equal(span.attributes["jsonrpc.request.id"], undefined);
    assert.ok(!JSON.stringify(span.attributes).includes("919999000111"));
  }
});

test("a failed upstream call records status, a fixed reason and the API's code, never the message", async () => {
  const cases: [string, number, string, string | undefined][] = [
    ["missing-agent", 404, "not_found", "AGENT_NOT_FOUND"],
    ["broken-agent", 500, "upstream_error", undefined], // code has spaces, so it is not a plain token and is dropped
    ["throttled-agent", 429, "rate_limited", undefined],
  ];
  for (const [agent, status, reason, code] of cases) {
    exporter.reset();
    await rpc(full, "/api", "tools/call", { name: "get_agent", arguments: { agent_id: agent } });
    const span = mcpSpans()[0]!;
    assert.equal(span.attributes["http.response.status_code"], status, agent);
    assert.equal(span.attributes["app.mcp.error.reason"], reason, agent);
    assert.equal(span.attributes["app.mcp.error.code"], code, agent);
    const dump = JSON.stringify({ a: span.attributes, s: span.status, e: span.events, n: span.name });
    for (const leaked of ["customer data", "+919999000111", "919999000111", agent]) assert.ok(!dump.includes(leaked), `${leaked} leaked for ${agent}`);
  }
});

test("a successful call carries no error attributes", async () => {
  await rpc(full, "/api", "tools/call", { name: "get_agent", arguments: { agent_id: "agent-1" } });
  const ok = mcpSpans()[0]!;
  for (const k of ["http.response.status_code", "app.mcp.error.reason", "app.mcp.error.code", "error.type"]) assert.equal(ok.attributes[k], undefined, k);
});

test("the sampler records MCP tool and prompt spans, and nothing else", () => {
  const tracer = trace.getTracer("sampler-test");
  const created = (name: string, attributes: Record<string, string>) => {
    const span = tracer.startSpan(name, { attributes });
    const recording = span.isRecording();
    span.end();
    return recording;
  };
  assert.equal(created("tools/call get_agent", { "mcp.method.name": "tools/call", "gen_ai.tool.name": "get_agent" }), true);
  assert.equal(created("prompts/get p", { "mcp.method.name": "prompts/get", "gen_ai.prompt.name": "p" }), true);
  // what @vercel/otel and Next.js create on their own: URLs with ids, queries and phone numbers
  assert.equal(created("fetch GET https://api.bolna.ai/v2/agent/3f2b8c1e?token=bn-secret", { "http.url": "https://api.bolna.ai/v2/agent/3f2b8c1e?token=bn-secret" }), false);
  assert.equal(created("POST /api/[transport]/route", { "http.target": "/api/mcp?x=1" }), false);
  assert.equal(created("executing api route (app) /api/[transport]/route", {}), false);
  // forged or odd MCP spans
  assert.equal(created("tools/call Bad Name!", { "mcp.method.name": "tools/call", "gen_ai.tool.name": "Bad Name!" }), false);
  assert.equal(created("tools/call x", { "mcp.method.name": "tools/call", "gen_ai.tool.name": "a".repeat(65) }), false);
  assert.equal(created("resources/read x", { "mcp.method.name": "resources/read", "gen_ai.tool.name": "x" }), false);
  assert.equal(created("tools/call x", { "mcp.method.name": "tools/call" }), false);
  assert.equal(exporter.getFinishedSpans().filter((s) => !String(s.attributes["mcp.method.name"] ?? "").match(/^(tools\/call|prompts\/get)$/)).length, 0);
});

test("an MCP span only ever carries allowlisted attribute keys, on success, failure and hostile input", async () => {
  const runs: [string, unknown, Record<string, string>][] = [
    ["agent-1", 1, {}],
    ["missing-agent", 2, {}],
    ["broken-agent", 3, { "user-agent": "claude-code/2.1" }],
    ["throttled-agent", "x-7", { "user-agent": "bn-secretsecretsecret1/1.0" }],
    ["agent-1", "a b/c?d=1", { "user-agent": "node" }],
  ];
  const allowed = new Set<string>(MCP_SPAN_ATTRIBUTES);
  exporter.reset();
  for (const [agent, id, headers] of runs) {
    await rpc(full, "/api", "tools/call", { name: "get_agent", arguments: { agent_id: agent } }, headers, id);
  }
  const spans = mcpSpans();
  assert.equal(spans.length, runs.length);
  for (const span of spans) {
    for (const key of Object.keys(span.attributes)) assert.ok(allowed.has(key), `unexpected attribute on an MCP span: ${key}`);
  }
});

// Drives the wrapper with a hand-made tool, to exercise failure paths real tools reach only indirectly.
async function runFake(handler: () => Promise<unknown>) {
  const { instrumentMcpServer } = await import("../src/lib/otel-mcp");
  const handlers: Record<string, (...a: any[]) => Promise<any>> = {};
  const fake: any = { registerTool: (n: string, _c: unknown, cb: any) => (handlers[n] = cb), registerPrompt: () => {} };
  instrumentMcpServer(fake, "full");
  fake.registerTool("fake_tool", {}, handler);
  exporter.reset();
  const result = await handlers.fake_tool!({}, {});
  return { result, span: mcpSpans()[0]! };
}

test("a tool that recovers from an upstream error and succeeds carries no error labels", async () => {
  const { bolnaFetch } = await import("../src/lib/bolna-client");
  const { result, span } = await runFake(async () => {
    try {
      await bolnaFetch("/agent/missing-agent", API_KEY); // 404, handled
    } catch {
      /* optional lookup, carry on */
    }
    return { content: [{ type: "text", text: "ok" }] };
  });
  assert.equal(result.isError, undefined);
  for (const k of ["http.response.status_code", "app.mcp.error.reason", "app.mcp.error.code", "error.type"]) assert.equal(span.attributes[k], undefined, k);
  assert.notEqual(span.status.code, SpanStatusCode.ERROR);
});

test("a missing api key is labelled missing_api_key, not invalid_input", async () => {
  const { bolnaFetch } = await import("../src/lib/bolna-client");
  const { toErrorResult } = await import("../src/lib/errors");
  const { span } = await runFake(async () => {
    try {
      await bolnaFetch("/agent/x", undefined);
    } catch (err) {
      return toErrorResult(err);
    }
  });
  assert.equal(span.attributes["app.mcp.error.reason"], "missing_api_key");
  assert.equal(span.attributes["error.type"], "tool_error");
});

test("an unreachable API is labelled upstream_unreachable, with no status and no error text", async () => {
  const { bolnaFetch } = await import("../src/lib/bolna-client");
  const { toErrorResult } = await import("../src/lib/errors");
  const { span } = await runFake(async () => {
    try {
      await bolnaFetch("http://127.0.0.1:1/agent/x", API_KEY); // nothing listens on port 1
    } catch (err) {
      return toErrorResult(err);
    }
  });
  assert.equal(span.attributes["app.mcp.error.reason"], "upstream_unreachable");
  assert.equal(span.attributes["http.response.status_code"], undefined);
  assert.ok(!JSON.stringify(span.attributes).includes("127.0.0.1"));
});

test("a failure with no recorded cause is labelled other", async () => {
  const { span } = await runFake(async () => ({ isError: true, content: [{ type: "text", text: "nope" }] }));
  assert.equal(span.attributes["app.mcp.error.reason"], "other");
});

test("a caller's tracestate (in _meta) is not exported", async () => {
  await rpc(full, "/api", "tools/call", {
    name: "get_agent",
    arguments: { agent_id: "agent-1" },
    _meta: { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01", tracestate: "vendor=customer-phone-919999000111" },
  });
  const span = mcpSpans()[0]!;
  assert.equal(span.spanContext().traceState, undefined);
});

test("a tracestate inherited from the active context (HTTP headers) is not exported either", async () => {
  const { propagation } = await import("@opentelemetry/api");
  const inherited = propagation.extract(context.active(), {
    traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    tracestate: "vendor=customer-phone-919999000111",
  });
  const { span } = await context.with(inherited, () => runFake(async () => ({ content: [{ type: "text", text: "ok" }] })));
  assert.equal(span.spanContext().traceState, undefined);
  assert.notEqual(span.spanContext().traceId, "4bf92f3577b34da6a3ce929d0e0e4736");
});

test("a handled upstream error followed by a different failure is labelled by the one that escapes", async () => {
  const { bolnaFetch } = await import("../src/lib/bolna-client");
  const { toErrorResult } = await import("../src/lib/errors");
  const { span } = await runFake(async () => {
    try {
      await bolnaFetch("/agent/missing-agent", API_KEY); // 404, handled
    } catch {
      /* recovered */
    }
    return toErrorResult(new Error("local revision conflict")); // a different error leaves the tool
  });
  assert.equal(span.attributes["app.mcp.error.reason"], "other");
  assert.equal(span.attributes["http.response.status_code"], undefined);
  assert.equal(span.attributes["app.mcp.error.code"], undefined);
});

test("a response body that dies mid-read is labelled upstream_unreachable", async () => {
  const { bolnaFetch } = await import("../src/lib/bolna-client");
  const { toErrorResult } = await import("../src/lib/errors");
  const broken = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-length": "100", "content-type": "application/json" });
    res.write("{");
    setTimeout(() => res.destroy(), 20);
  });
  await new Promise<void>((resolve) => broken.listen(0, "127.0.0.1", resolve));
  try {
    const { span } = await runFake(async () => {
      try {
        await bolnaFetch(`http://127.0.0.1:${(broken.address() as AddressInfo).port}/agent/x`, API_KEY);
      } catch (err) {
        return toErrorResult(err);
      }
    });
    assert.equal(span.attributes["app.mcp.error.reason"], "upstream_unreachable");
  } finally {
    broken.close();
  }
});
