// Next.js loads this once per function instance (cold start); later requests reuse it.
// Spans leave each request over OTLP; counting happens downstream (see the telemetry design doc).
// Kill switch: with no OTEL_EXPORTER_OTLP_ENDPOINT, no tracer provider is registered, the OTel API
// stays a no-op, and tool calls run exactly as before. Removing the variable and redeploying turns
// telemetry off. The sink and its credentials are env vars, so they change without a code change:
//   OTEL_EXPORTER_OTLP_ENDPOINT, OTEL_EXPORTER_OTLP_PROTOCOL, OTEL_EXPORTER_OTLP_HEADERS (Authorization=Bearer <token>)
import { registerOTel } from "@vercel/otel";
import { AllowlistSpanProcessor, mcpOnlySampler } from "./src/lib/otel-mcp";

export function register() {
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT) return;
  // The sampler keeps everything except MCP tool and prompt spans from existing (no fetch URLs, no request spans).
  // The allowlist processor runs before the exporting one ("auto") and strips attributes @vercel/otel adds itself
  // on Vercel (raw user agent, referer, request id, host).
  registerOTel({ serviceName: "bolna-mcp", traceSampler: mcpOnlySampler, spanProcessors: [new AllowlistSpanProcessor(), "auto"] });
}
