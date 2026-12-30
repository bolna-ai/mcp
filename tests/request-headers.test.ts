import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { version } from "../package.json";

const API_KEY = "bn-test-connection-key";

type Received = { url: string; method: string; headers: http.IncomingHttpHeaders; body: string };
const received: Received[] = [];
let bolnaApi: http.Server;
type Route = { POST: (req: Request) => Promise<Response> };
let full: Route;
let connector: Route;
let rpcId = 0;

before(async () => {
  // Stand-in for api.bolna.ai that records each request's headers.
  bolnaApi = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      received.push({
        url: req.url ?? "",
        method: req.method ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.url?.includes("batches") ? [] : { id: "ok" }));
    });
  });
  await new Promise<void>((resolve) => bolnaApi.listen(0, "127.0.0.1", resolve));
  process.env.BOLNA_BASE_URL = `http://127.0.0.1:${(bolnaApi.address() as AddressInfo).port}`;

  // Imported after BOLNA_BASE_URL is set: bolna-client reads it at load time.
  const { createBolnaMcpRoute } = await import("../src/lib/mcp-route");
  const { restrictToDirectorySurface, DIRECTORY_TOOLS } = await import("../src/tools/directory-surface");
  full = createBolnaMcpRoute({ basePath: "/api" });
  connector = createBolnaMcpRoute({
    basePath: "/api/connector",
    surface: "connector",
    configureServer: (server) => restrictToDirectorySurface(server, DIRECTORY_TOOLS),
  });
});

after(() => {
  bolnaApi.close();
});

async function rpc(
  route: Route,
  basePath: string,
  method: string,
  params: Record<string, unknown> = {},
  extraHeaders: Record<string, string> = {}
) {
  const res = await route.POST(
    new Request(`http://localhost${basePath}/mcp`, {
      method: "POST",
      headers: {
        ...extraHeaders,
        authorization: `Bearer ${API_KEY}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
    })
  );
  const text = await res.text();
  const data = text.split("\n").find((line) => line.startsWith("data: "));
  return JSON.parse(data ? data.slice("data: ".length) : text);
}

async function call(
  route: Route,
  basePath: string,
  name: string,
  args: Record<string, unknown>,
  extraHeaders: Record<string, string> = {}
) {
  received.length = 0;
  const res = await rpc(route, basePath, "tools/call", { name, arguments: args }, extraHeaders);
  return { res, requests: [...received] };
}

test("full surface still lists 126 tools and 5 prompts", async () => {
  assert.equal((await rpc(full, "/api", "tools/list")).result.tools.length, 126);
  assert.equal((await rpc(full, "/api", "prompts/list")).result.prompts.length, 5);
});

test("API calls from a tool carry the MCP user agent, tool and surface", async () => {
  const { res, requests } = await call(full, "/api", "get_agent", { agent_id: "agent-1" });
  assert.notEqual(res.result.isError, true);
  assert.equal(requests.length, 1);
  const h = requests[0]!.headers;
  assert.equal(h["user-agent"], `bolna-mcp/${version}`);
  assert.equal(h["x-bolna-mcp-tool"], "get_agent");
  assert.equal(h["x-bolna-mcp-surface"], "full");
  assert.equal(h["authorization"], `Bearer ${API_KEY}`);
  assert.equal(h["content-type"], "application/json");
});

test("API calls name the client app taken from the caller's user agent", async () => {
  const { requests } = await call(full, "/api", "get_agent", { agent_id: "agent-1" }, {
    "user-agent": "Claude-Code/2.1.0 (darwin; arm64)",
  });
  assert.equal(requests[0]!.headers["x-bolna-mcp-client"], "claude-code");
});

test("a tool with no input also names the client", async () => {
  const { requests } = await call(full, "/api", "list_agents", {}, { "user-agent": "cursor/0.50" });
  assert.equal(requests[0]!.headers["x-bolna-mcp-client"], "cursor");
});

test("no client header without a usable user agent", async () => {
  const none = await call(full, "/api", "get_agent", { agent_id: "agent-1" });
  assert.equal(none.requests[0]!.headers["x-bolna-mcp-client"], undefined);
  for (const bad of ["", "(weird)", "a".repeat(80), "bn-secretkey123 x", "<script>"]) {
    const { requests } = await call(full, "/api", "get_agent", { agent_id: "agent-1" }, { "user-agent": bad });
    const sent = requests[0]!.headers["x-bolna-mcp-client"];
    assert.equal(sent, undefined, `${bad} -> ${sent}`);
  }
});

test("initialize logs the client's name and version, sanitised, and nothing else", async () => {
  const lines: unknown[][] = [];
  const original = console.log;
  console.log = (...a: unknown[]) => void lines.push(a);
  try {
    await rpc(full, "/api", "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "Claude Code", version: "2.1.0", title: "bn-secret-should-not-appear" },
    });
  } finally {
    console.log = original;
  }
  const init = lines.find((l) => l[0] === "[mcp] initialize");
  assert.ok(init, "initialize line logged");
  assert.deepEqual(init![1], { surface: "/api", client: "claude-code", clientVersion: "2.1.0" });
  assert.ok(!JSON.stringify(lines).includes("secret-should-not-appear"));
});

test("clientName keeps only an app name", async () => {
  const { clientName } = await import("../src/lib/mcp-call-context");
  assert.equal(clientName("Claude-Code/2.1.0 (darwin)"), "claude-code");
  assert.equal(clientName("node"), "node");
  assert.equal(clientName("Mozilla/5.0 (X11)"), "mozilla");
  assert.equal(clientName(null), undefined);
  assert.equal(clientName("  "), undefined);
  assert.equal(clientName("a".repeat(41)), undefined);
  assert.equal(clientName("(only a comment)"), undefined);
  assert.equal(clientName("some@email.com/1"), undefined);
  for (const key of ["bn-abc123", "sa-abc123", "sk-abc123", "BN-ABC123/1.0"]) assert.equal(clientName(key), undefined, key);
});

test("concurrent tool calls each tag their own requests", async () => {
  received.length = 0;
  await Promise.all([
    rpc(full, "/api", "tools/call", { name: "get_agent", arguments: { agent_id: "a" } }),
    rpc(full, "/api", "tools/call", { name: "list_batches", arguments: { agent_id: "b" } }),
  ]);
  const byTool = new Map(received.map((r) => [r.headers["x-bolna-mcp-tool"], r.url]));
  assert.ok(byTool.get("get_agent")?.includes("/a"), JSON.stringify([...byTool]));
  assert.ok(byTool.get("list_batches")?.includes("/b"), JSON.stringify([...byTool]));
});

test("connector surface lists 9 tools and tags calls as connector", async () => {
  assert.equal((await rpc(connector, "/api/connector", "tools/list")).result.tools.length, 9);
  const { requests } = await call(connector, "/api/connector", "get_agent", { agent_id: "agent-1" });
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.headers["x-bolna-mcp-tool"], "get_agent");
  assert.equal(requests[0]!.headers["x-bolna-mcp-surface"], "connector");

  const blocked = await call(connector, "/api/connector", "list_trunk_calls", { trunk_id: "trunk-1" });
  assert.ok(blocked.res.error || blocked.res.result?.isError, "non-directory tool is not callable");
  assert.equal(blocked.requests.length, 0);
});

test("headers carry only names, never argument values", async () => {
  const phone = "+919999000111";
  const { requests } = await call(full, "/api", "list_trunk_calls", { trunk_id: "trunk-1", number: phone });
  assert.ok(requests.length >= 1);
  for (const { headers } of requests) {
    const mcpHeaders = JSON.stringify([headers["user-agent"], headers["x-bolna-mcp-tool"], headers["x-bolna-mcp-surface"]]);
    assert.ok(!mcpHeaders.includes("999900"), mcpHeaders);
  }
});

test("create_workflow stamps creation_source mcp in the request body", async () => {
  const { res, requests } = await call(full, "/api", "create_workflow", { name: "wf-1" });
  assert.notEqual(res.result.isError, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.method, "POST");
  assert.deepEqual(JSON.parse(requests[0]!.body), { name: "wf-1", creation_source: "mcp" });
});

test("create_workflow_campaign stamps creation_source mcp in the request body", async () => {
  const { res, requests } = await call(full, "/api", "create_workflow_campaign", {
    workflow_id: "11111111-1111-4111-8111-111111111111",
    name: "camp-1",
  });
  assert.notEqual(res.result.isError, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.method, "POST");
  assert.equal(JSON.parse(requests[0]!.body).creation_source, "mcp");
  assert.equal(JSON.parse(requests[0]!.body).name, "camp-1");
});

test("the model cannot override creation_source", async () => {
  const { requests } = await call(full, "/api", "create_workflow", { name: "wf-2", creation_source: "other" });
  assert.equal(requests.length, 1);
  assert.equal(JSON.parse(requests[0]!.body).creation_source, "mcp");
});

test("duplicate_workflow stamps creation_source mcp in the request body", async () => {
  const { res, requests } = await call(full, "/api", "duplicate_workflow", {
    workflow_id: "11111111-1111-4111-8111-111111111111",
    name: "copy-1",
  });
  assert.notEqual(res.result.isError, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.method, "POST");
  assert.ok(requests[0]!.url.includes("/workflows:import"), requests[0]!.url);
  assert.deepEqual(JSON.parse(requests[0]!.body), {
    source_workflow_id: "11111111-1111-4111-8111-111111111111",
    name: "copy-1",
    creation_source: "mcp",
  });
});

// ── creation_source on every other resource the MCP creates ───────────────────
// Body-borne for the JSON creates, a form field for the knowledge base, and a query parameter for workflow runs and
// entry uploads (their body keys are custom fields). The model can never set it: the tool schemas drop unknown keys and
// the stamp goes last.

const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";

const bodyCreates: Array<{ tool: string; args: Record<string, unknown>; path: string }> = [
  {
    tool: "start_outbound_call",
    args: { agent_id: "agent-1", recipient_phone_number: "+919999000111" },
    path: "/call",
  },
  { tool: "buy_phone_number", args: { country: "US", phone_number: "+15550001111" }, path: "/phone-numbers/buy" },
  {
    tool: "create_disposition",
    args: { agent_id: "agent-1", name: "d", question: "q", is_subjective: true },
    path: "/dispositions/",
  },
  {
    tool: "create_extraction_category",
    args: { agent_id: "agent-1", name: "Sales", model: "gpt-4.1-mini" },
    path: "/agent/agent-1/extraction-categories",
  },
  { tool: "create_trunk", args: { name: "t" }, path: "/trunk/trunks" },
  { tool: "create_sub_account", args: { name: "s", min_concurrency: 1 }, path: "/sub-accounts/create" },
];

for (const { tool, args, path } of bodyCreates) {
  test(`${tool} stamps creation_source mcp in the request body`, async () => {
    const { res, requests } = await call(full, "/api", tool, args);
    assert.notEqual(res.result.isError, true, JSON.stringify(res));
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.method, "POST");
    assert.ok(requests[0]!.url.startsWith(path), requests[0]!.url);
    assert.equal(JSON.parse(requests[0]!.body).creation_source, "mcp");
  });

  test(`${tool} cannot be told to claim another source`, async () => {
    const { requests } = await call(full, "/api", tool, { ...args, creation_source: "dashboard" });
    assert.equal(requests.length, 1);
    assert.equal(JSON.parse(requests[0]!.body).creation_source, "mcp");
  });
}

test("bulk_create_dispositions stamps every item", async () => {
  const { res, requests } = await call(full, "/api", "bulk_create_dispositions", {
    agent_id: "agent-1",
    dispositions: [
      { name: "a", question: "q", is_subjective: true },
      { name: "b", question: "q", is_subjective: true },
    ],
  });
  assert.notEqual(res.result.isError, true, JSON.stringify(res));
  assert.equal(requests.length, 1);
  const body = JSON.parse(requests[0]!.body);
  assert.equal(body.dispositions.length, 2);
  assert.deepEqual(
    body.dispositions.map((d: { creation_source: string }) => d.creation_source),
    ["mcp", "mcp"]
  );
  assert.equal(body.creation_source, undefined);
});

test("create_knowledgebase stamps creation_source mcp as a form field", async () => {
  const { res, requests } = await call(full, "/api", "create_knowledgebase", { url: "https://example.com/docs" });
  assert.notEqual(res.result.isError, true, JSON.stringify(res));
  assert.equal(requests.length, 1);
  assert.match(requests[0]!.headers["content-type"] ?? "", /^multipart\/form-data/);
  assert.match(requests[0]!.body, /name="creation_source"\r\n\r\nmcp\r\n/);
});

test("run_workflow stamps creation_source mcp in the query, not the body", async () => {
  const { res, requests } = await call(full, "/api", "run_workflow", {
    workflow_id: UUID_A,
    contact: { reference_id: "r1", mobile_number: "+919999000111" },
  });
  assert.notEqual(res.result.isError, true, JSON.stringify(res));
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.method, "POST");
  assert.equal(new URL(requests[0]!.url, "http://x").pathname, `/workflows/${UUID_A}/run`);
  assert.equal(new URL(requests[0]!.url, "http://x").searchParams.get("creation_source"), "mcp");
  // the body is the contact and nothing more: a body key would be read as a custom field
  assert.deepEqual(JSON.parse(requests[0]!.body), { reference_id: "r1", mobile_number: "+919999000111" });
});

test("upload_workflow_campaign_entries stamps creation_source mcp in the query, not the entries", async () => {
  const entries = [{ reference_id: "r1", mobile_number: "+919999000111" }, { reference_id: "r2" }];
  const { res, requests } = await call(full, "/api", "upload_workflow_campaign_entries", {
    campaign_id: UUID_B,
    entries,
  });
  assert.notEqual(res.result.isError, true, JSON.stringify(res));
  assert.equal(requests.length, 1);
  assert.equal(new URL(requests[0]!.url, "http://x").pathname, `/workflow-campaigns/${UUID_B}/entries`);
  assert.equal(new URL(requests[0]!.url, "http://x").searchParams.get("creation_source"), "mcp");
  assert.deepEqual(JSON.parse(requests[0]!.body), entries);
});

test("a run or upload cannot be told to claim another source", async () => {
  const run = await call(full, "/api", "run_workflow", {
    workflow_id: UUID_A,
    contact: { reference_id: "r1", creation_source: "dashboard" },
  });
  assert.equal(new URL(run.requests[0]!.url, "http://x").searchParams.getAll("creation_source").join(), "mcp");
});

test("read-only tools never send creation_source", async () => {
  for (const [tool, args] of [
    ["get_agent", { agent_id: "agent-1" }],
    ["list_knowledgebases", {}],
    ["list_trunks", {}],
    ["list_sub_accounts", {}],
    ["list_phone_numbers", {}],
  ] as const) {
    const { requests } = await call(full, "/api", tool, args);
    assert.ok(requests.length >= 1, tool);
    for (const r of requests) {
      assert.ok(!r.url.includes("creation_source"), `${tool}: ${r.url}`);
      assert.ok(!r.body.includes("creation_source"), `${tool}: ${r.body}`);
    }
  }
});

test("create_trunk and update_trunk send transport tls and media_encryption", async () => {
  const secure = { transport: "tls", media_encryption: "sdes" };
  const created = await call(full, "/api", "create_trunk", { name: "t", ...secure });
  assert.notEqual(created.res.result.isError, true, JSON.stringify(created.res));
  assert.deepEqual(
    (({ transport, media_encryption }) => ({ transport, media_encryption }))(JSON.parse(created.requests[0]!.body)),
    secure
  );

  const updated = await call(full, "/api", "update_trunk", { trunk_id: "trunk-1", ...secure });
  assert.notEqual(updated.res.result.isError, true, JSON.stringify(updated.res));
  assert.equal(updated.requests[0]!.method, "PATCH");
  assert.deepEqual(JSON.parse(updated.requests[0]!.body), secure);
});
