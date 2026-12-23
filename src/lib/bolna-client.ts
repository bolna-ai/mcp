import { BolnaApiError, MissingApiKeyError } from "./errors";
import { recordFailureReason, recordUpstreamError } from "./otel-mcp";
import { currentMcpCall } from "./mcp-call-context";
import { version } from "../../package.json";

const BOLNA_BASE_URL = process.env.BOLNA_BASE_URL || "https://api.bolna.ai";

interface BolnaRequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  /** When set, body is sent as multipart/form-data instead of JSON (e.g. batch creation, which takes a CSV file). */
  form?: FormData;
}

function buildUrl(path: string, query?: BolnaRequestOptions["query"]): string {
  const url = new URL(path, BOLNA_BASE_URL);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

/**
 * Identifies MCP traffic in the Bolna API's own request traces: which tool
 * made the call, from which surface and by which client app. Names only; never
 * arguments or caller identity.
 */
export function mcpRequestHeaders(): Record<string, string> {
  const headers: Record<string, string> = { "User-Agent": `bolna-mcp/${version}` };
  const call = currentMcpCall();
  if (call) {
    headers["X-Bolna-MCP-Tool"] = call.tool;
    headers["X-Bolna-MCP-Surface"] = call.surface;
    if (call.client) headers["X-Bolna-MCP-Client"] = call.client;
  }
  return headers;
}

/**
 * Fetches a Bolna API endpoint using the caller-supplied API key.
 * Logs only tool metadata elsewhere (never arguments) per §5's
 * no-conversation-data-collection rule; this function itself does no logging.
 */
export async function bolnaFetch<T = unknown>(
  path: string,
  apiKey: string | undefined,
  options: BolnaRequestOptions = {}
): Promise<T> {
  if (!apiKey) {
    recordFailureReason("missing_api_key");
    throw new MissingApiKeyError();
  }

  // For multipart requests, fetch must set its own Content-Type (with the
  // boundary) — setting it manually here would omit the boundary and break
  // the upload, so the header is only added for the JSON path.
  const headers: Record<string, string> = { ...mcpRequestHeaders(), Authorization: `Bearer ${apiKey}` };
  if (!options.form) headers["Content-Type"] = "application/json";

  let res: Response;
  try {
    res = await fetch(buildUrl(path, options.query), {
      method: options.method ?? "GET",
      headers,
      body: options.form ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined),
    });
  } catch (err) {
    // No answer from the API (network error, DNS, timeout). Label only; the error itself is rethrown untouched.
    recordFailureReason("upstream_unreachable");
    throw err;
  }

  const text = await res.text();
  let parsed: unknown = undefined;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }

  if (!res.ok) {
    const error = new BolnaApiError(
      res.status,
      parsed,
      res.headers.get("retry-after") ?? undefined
    );
    recordUpstreamError(res.status, error.code);
    throw error;
  }

  return parsed as T;
}
