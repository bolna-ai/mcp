import { test } from "node:test";
import assert from "node:assert/strict";
import { trace } from "@opentelemetry/api";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { AllowlistSpanProcessor, mcpOnlySampler, MCP_SPAN_ATTRIBUTES } from "../src/lib/otel-mcp";

// Simulates a Vercel request: @vercel/otel reads this global and copies the raw request headers onto the first span.
(globalThis as any)[Symbol.for("@vercel/request-context")] = {
  get: () => ({
    headers: {
      host: "mcp.bolna.ai",
      "user-agent": "919999000111/1.0 (customer phone)",
      referer: "https://example.com/?token=secret",
      "x-vercel-id": "bom1::abc-123",
      "x-matched-path": "/api/mcp",
    },
    waitUntil: () => {},
  }),
};

test("through registerOTel on Vercel, no attribute outside the allowlist reaches the exporter", async () => {
  const { registerOTel } = await import("@vercel/otel");
  const exporter = new InMemorySpanExporter();
  registerOTel({
    serviceName: "bolna-mcp",
    traceSampler: mcpOnlySampler,
    spanProcessors: [new AllowlistSpanProcessor(), new SimpleSpanProcessor(exporter)],
  });
  const span = trace.getTracer("bolna-mcp").startSpan("tools/call get_agent", {
    kind: 1,
    root: true,
    attributes: { "mcp.method.name": "tools/call", "gen_ai.tool.name": "get_agent" },
  });
  span.end();
  const [exported] = exporter.getFinishedSpans();
  assert.ok(exported, "the span was exported");
  const allowed = new Set<string>(MCP_SPAN_ATTRIBUTES);
  for (const key of Object.keys(exported.attributes)) assert.ok(allowed.has(key), `unexpected attribute: ${key}`);
  assert.ok(!JSON.stringify(exported.attributes).includes("919999000111"));
  assert.ok(!JSON.stringify(exported.attributes).includes("secret"));
});
