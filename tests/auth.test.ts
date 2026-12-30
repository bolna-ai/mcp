import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { clearVerifyCache, verifyToken } from "../src/lib/auth";

const originalFetch = globalThis.fetch;

function makeJwt(expSeconds: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ sub: "user-1", exp: expSeconds })).toString("base64url");
  return `${header}.${payload}.sig`;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearVerifyCache();
});

test("direct Bolna API keys bypass Supabase userinfo", async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error("should not be called");
  };
  const main = await verifyToken(new Request("https://mcp.bolna.ai/api/mcp"), "bn-test-key");
  const sub = await verifyToken(new Request("https://mcp.bolna.ai/api/mcp"), "sa-test-key");
  assert.equal(main?.clientId, "direct-api-key");
  assert.equal(sub?.clientId, "direct-api-key");
  assert.equal(calls, 0);
});

test("401 and 403 from Supabase userinfo return undefined without caching", async () => {
  for (const status of [401, 403]) {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return new Response("nope", { status });
    };
    const token = makeJwt(Math.floor(Date.now() / 1000) + 300);
    assert.equal(await verifyToken(new Request("https://mcp.bolna.ai/api/mcp"), token), undefined);
    assert.equal(await verifyToken(new Request("https://mcp.bolna.ai/api/mcp"), token), undefined);
    assert.equal(calls, 2);
  }
});

test("429, 500, and network errors throw instead of returning undefined", async () => {
  for (const status of [429, 500, 503]) {
    globalThis.fetch = async () => new Response("err", { status });
    await assert.rejects(
      () => verifyToken(new Request("https://mcp.bolna.ai/api/mcp"), `tok-${status}`),
      new RegExp(`HTTP ${status}`)
    );
  }

  globalThis.fetch = async () => {
    throw new TypeError("fetch failed");
  };
  await assert.rejects(
    () => verifyToken(new Request("https://mcp.bolna.ai/api/mcp"), "tok-net"),
    /Supabase auth unavailable/
  );
});

test("successful verification is cached across calls and skips expired tokens", async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({ sub: "u1", email: "a@b.co" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const valid = makeJwt(Math.floor(Date.now() / 1000) + 300);
  const first = await verifyToken(new Request("https://mcp.bolna.ai/api/mcp"), valid);
  const second = await verifyToken(new Request("https://mcp.bolna.ai/api/mcp"), valid);
  assert.equal(first?.clientId, "u1");
  assert.equal(second?.clientId, "u1");
  assert.equal(calls, 1);

  const expired = makeJwt(Math.floor(Date.now() / 1000) - 60);
  await verifyToken(new Request("https://mcp.bolna.ai/api/mcp"), expired);
  await verifyToken(new Request("https://mcp.bolna.ai/api/mcp"), expired);
  assert.equal(calls, 3);
});
