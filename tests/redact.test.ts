import assert from "node:assert/strict";
import { test } from "node:test";
import { bodyPreview, redactSecrets } from "../src/lib/redact";

test("redacts the api_key argument of a tool call", () => {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    method: "tools/call",
    params: { name: "get_agent", arguments: { agent_id: "a1", api_key: "sa-1234567890abcdef" } },
  });
  const out = redactSecrets(body);
  assert.ok(!out.includes("sa-1234567890abcdef"));
  assert.ok(out.includes('"api_key":"[redacted]"'));
  assert.ok(out.includes('"agent_id":"a1"'));
});

test("redacts bare bn- and sa- keys anywhere in the body", () => {
  const out = redactSecrets("note: bn-abcDEF123_456 and sa-xyz98765 inside text");
  assert.ok(!out.includes("abcDEF123_456"));
  assert.ok(!out.includes("xyz98765"));
});

test("leaves ordinary text alone", () => {
  const body = '{"jsonrpc":"2.0","method":"tools/list","note":"base-line"}';
  assert.equal(redactSecrets(body), body);
});

test("a key straddling the 500 character cut is not left half visible", () => {
  const key = "bn-" + "k".repeat(40);
  const body = "x".repeat(490) + key;
  const out = bodyPreview(body, 500);
  assert.ok(!out.includes("bn-k"));
  assert.ok(!/k{4,}/.test(out));
});
