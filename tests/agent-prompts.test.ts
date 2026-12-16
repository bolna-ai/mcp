import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";

type Received = { method: string; url: string; body: any };
const received: Received[] = [];
let bolnaApi: http.Server;
type Route = { POST: (req: Request) => Promise<Response> };
let full: Route;
let rpcId = 0;
// What the stand-in answers a GET with: the agent get_agent reads.
let agentOnGet: Record<string, unknown> = { composition_by_language: null };

before(async () => {
  // Stand-in for api.bolna.ai that records each request's method, path and JSON body.
  bolnaApi = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      received.push({ method: req.method ?? "", url: req.url ?? "", body: raw ? JSON.parse(raw) : undefined });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.method === "GET" ? agentOnGet : { agent_id: "new-agent", status: "created" }));
    });
  });
  await new Promise<void>((resolve) => bolnaApi.listen(0, "127.0.0.1", resolve));
  process.env.BOLNA_BASE_URL = `http://127.0.0.1:${(bolnaApi.address() as AddressInfo).port}`;

  // Imported after BOLNA_BASE_URL is set: bolna-client reads it at load time.
  const { createBolnaMcpRoute } = await import("../src/lib/mcp-route");
  full = createBolnaMcpRoute({ basePath: "/api" });
});

after(() => {
  bolnaApi.close();
});

async function call(name: string, args: Record<string, unknown>) {
  received.length = 0;
  const res = await full.POST(
    new Request("http://localhost/api/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer bn-test-key",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
    })
  );
  const text = await res.text();
  const data = text.split("\n").find((line) => line.startsWith("data: "));
  const parsed = JSON.parse(data ? data.slice("data: ".length) : text);
  return { result: parsed.result, requests: [...received] };
}

const task = (toolsConfig: Record<string, unknown> = {}) => ({
  task_type: "conversation",
  toolchain: { execution: "parallel", pipelines: [["transcriber", "llm", "synthesizer"]] },
  tools_config: {
    llm_agent: { agent_type: "simple_llm_agent", llm_config: {} },
    synthesizer: {},
    transcriber: { language: "hi" },
    input: {},
    output: {},
    ...toolsConfig,
  },
});

const ID = "3fa85f64-5717-4562-b3fc-2c963f66afa6";

test("create_agent turns a plain prompt into a one-node composition under the agent's language, on /v3/agent", async () => {
  const { result, requests } = await call("create_agent", {
    agent_config: { agent_name: "Support", tasks: [task()] },
    agent_prompts: { task_1: { system_prompt: "Greet {{customer_name}}." } },
  });
  assert.notEqual(result.isError, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.method, "POST");
  assert.equal(requests[0]!.url, "/v3/agent");
  assert.deepEqual(requests[0]!.body.composition_by_language, {
    hi: [{ type: "text", text: "Greet {{customer_name}}." }],
  });
  assert.equal(requests[0]!.body.agent_prompts, undefined);
  assert.equal(requests[0]!.body.creation_source, "mcp");
});

test("create_agent gives a multilingual agent one prompt per language and drops their system_prompt", async () => {
  const multilingual_config = {
    enabled: true,
    active_language: "en",
    languages: { en: { agent_name: "Ava" }, hi: { system_prompt: "Hindi prompt.", agent_name: "Asha" } },
  };
  const { requests } = await call("create_agent", {
    agent_config: { agent_name: "Support", tasks: [task({ multilingual_config })] },
    agent_prompts: { task_1: { system_prompt: "English prompt." } },
  });
  assert.equal(requests[0]!.url, "/v3/agent");
  assert.deepEqual(requests[0]!.body.composition_by_language, {
    en: [{ type: "text", text: "English prompt." }],
    hi: [{ type: "text", text: "Hindi prompt." }],
  });
  assert.deepEqual(requests[0]!.body.agent_config.tasks[0].tools_config.multilingual_config.languages, {
    en: { agent_name: "Ava" },
    hi: { agent_name: "Asha" },
  });
});

test("create_agent sends a given composition as it is", async () => {
  const composition_by_language = {
    en: [
      { type: "text", text: "Hello " },
      { type: "variable", scope: "agent_context", name: "customer_name" },
    ],
  };
  const { requests } = await call("create_agent", {
    agent_config: { agent_name: "Support", tasks: [task()] },
    composition_by_language,
  });
  assert.equal(requests[0]!.url, "/v3/agent");
  assert.deepEqual(requests[0]!.body.composition_by_language, composition_by_language);
});

test("create_agent drops per-language system_prompts v3 refuses when given a composition", async () => {
  const multilingual_config = {
    enabled: false,
    languages: { en: { system_prompt: "Old English.", agent_name: "Ava" }, hi: { system_prompt: "Old Hindi." } },
  };
  const composition_by_language = { en: [{ type: "text", text: "English." }] };
  const { requests } = await call("create_agent", {
    agent_config: { agent_name: "Support", tasks: [task({ multilingual_config })] },
    composition_by_language,
  });
  assert.equal(requests[0]!.url, "/v3/agent");
  assert.deepEqual(requests[0]!.body.composition_by_language, composition_by_language);
  assert.deepEqual(requests[0]!.body.agent_config.tasks[0].tools_config.multilingual_config, {
    enabled: false,
    languages: { en: { agent_name: "Ava" }, hi: {} },
  });
});

test("create_agent keeps graph agents on /v2/agent with their plain prompts", async () => {
  const graphTask = task({ llm_agent: { agent_type: "graph_agent", llm_config: {} } });
  const { requests } = await call("create_agent", {
    agent_config: { agent_name: "Flow", tasks: [graphTask] },
    agent_prompts: { task_1: { system_prompt: "Graph." } },
  });
  assert.equal(requests[0]!.url, "/v2/agent");
  assert.deepEqual(requests[0]!.body.agent_prompts, { task_1: { system_prompt: "Graph." } });
  assert.equal(requests[0]!.body.composition_by_language, undefined);
});

test("create_agent refuses both prompt forms, or neither, without calling the API", async () => {
  for (const prompt of [
    {},
    {
      agent_prompts: { task_1: { system_prompt: "A" } },
      composition_by_language: { en: [{ type: "text", text: "A" }] },
    },
  ]) {
    const { result, requests } = await call("create_agent", {
      agent_config: { agent_name: "Support", tasks: [task()] },
      ...prompt,
    });
    assert.equal(result.isError, true);
    assert.equal(requests.length, 0);
  }
});

test("update_agent sends a composition to PATCH /v3/agent/{id}", async () => {
  const composition_by_language = { en: [{ type: "text", text: "New prompt." }] };
  const { requests } = await call("update_agent", {
    agent_id: ID,
    agent_config: { agent_name: "Renamed" },
    composition_by_language,
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.method, "PATCH");
  assert.equal(requests[0]!.url, `/v3/agent/${ID}`);
  assert.deepEqual(requests[0]!.body, { agent_config: { agent_name: "Renamed" }, composition_by_language });
});

test("create_agent refuses other tasks' prompts and an empty prompt without calling the API", async () => {
  for (const agent_prompts of [
    { task_1: { system_prompt: "Talk." }, task_2: { system_prompt: "Extract the order id." } },
    { task_2: { system_prompt: "Extract the order id." } },
    { task_1: { system_prompt: "   " } },
  ]) {
    const { result, requests } = await call("create_agent", {
      agent_config: { agent_name: "Support", tasks: [task()] },
      agent_prompts,
    });
    assert.equal(result.isError, true, JSON.stringify(agent_prompts));
    assert.equal(requests.length, 0);
  }
});

test("update_agent sends plain prompts to PATCH /v2/agent/{id} when the agent's prompt is plain text", async () => {
  for (const composition_by_language of [null, { en: [{ type: "text", text: "Old." }] }]) {
    agentOnGet = { composition_by_language };
    const { result, requests } = await call("update_agent", {
      agent_id: ID,
      agent_prompts: { task_1: { system_prompt: "Plain." } },
    });
    assert.notEqual(result.isError, true);
    assert.deepEqual(
      requests.map((r) => `${r.method} ${r.url}`),
      [`GET /v2/agent/${ID}`, `PATCH /v2/agent/${ID}`]
    );
    assert.deepEqual(requests[1]!.body, { agent_prompts: { task_1: { system_prompt: "Plain." } } });
  }
});

test("update_agent refuses plain prompts on an agent with a rich prompt, without patching it", async () => {
  agentOnGet = {
    composition_by_language: {
      en: [{ type: "text", text: "Hello " }, { type: "variable", scope: "agent_context", name: "customer_name" }],
    },
  };
  const { result, requests } = await call("update_agent", {
    agent_id: ID,
    agent_prompts: { task_1: { system_prompt: "Plain." } },
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /composition_by_language/);
  assert.deepEqual(requests.map((r) => `${r.method} ${r.url}`), [`GET /v2/agent/${ID}`]);
});

test("a composition read with get_agent goes back through update_agent unchanged", async () => {
  // Every node type with the fields the API returns, including a variable path and a list value.
  const composition_by_language = {
    en: [
      { type: "text", text: "You are Ava. Greet " },
      { type: "variable", scope: "agent_context", name: "customer_name" },
      { type: "text", text: ", owing " },
      { type: "variable", scope: "execution", name: "prior.loans.0.amount" },
      { type: "text", text: ". Today is " },
      { type: "variable", scope: "system", name: "current_date" },
      { type: "text", text: ". To transfer, use " },
      { type: "function_tool", name: "transfer_call" },
      { type: "text", text: ". Speak " },
      { type: "language_value", name: "tone", values: { en: "politely", hi: "vinamrata se", ta: ["one", "two"] } },
    ],
  };
  agentOnGet = { id: ID, api_version: "v3", agent_name: "Ava", composition_by_language };
  const read = await call("get_agent", { agent_id: ID });
  const fromGet = JSON.parse(read.result.content[0].text).composition_by_language;

  const { result, requests } = await call("update_agent", { agent_id: ID, composition_by_language: fromGet });
  assert.notEqual(result.isError, true, result.content?.[0]?.text);
  assert.equal(requests[0]!.url, `/v3/agent/${ID}`);
  assert.deepEqual(requests[0]!.body.composition_by_language, composition_by_language);
});

test("update_agent refuses a composition and plain prompts together", async () => {
  const { result, requests } = await call("update_agent", {
    agent_id: ID,
    agent_prompts: { task_1: { system_prompt: "Plain." } },
    composition_by_language: { en: [{ type: "text", text: "Rich." }] },
  });
  assert.equal(result.isError, true);
  assert.equal(requests.length, 0);
});

test("update_agent rejects an invalid node before calling the API", async () => {
  const { result, requests } = await call("update_agent", {
    agent_id: ID,
    composition_by_language: { en: [{ type: "variable", scope: "nowhere", name: "x" }] },
  });
  assert.equal(result?.isError ?? true, true);
  assert.equal(requests.length, 0);
});
