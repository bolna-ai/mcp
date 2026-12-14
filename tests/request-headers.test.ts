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

async function rpc(route: Route, basePath: string, method: string, params: Record<string, unknown> = {}) {
  const res = await route.POST(
    new Request(`http://localhost${basePath}/mcp`, {
      method: "POST",
      headers: {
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

async function call(route: Route, basePath: string, name: string, args: Record<string, unknown>) {
  received.length = 0;
  const res = await rpc(route, basePath, "tools/call", { name, arguments: args });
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
