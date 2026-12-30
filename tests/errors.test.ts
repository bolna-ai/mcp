import assert from "node:assert/strict";
import { test } from "node:test";
import { UnexpectedResponseError, toErrorResult } from "../src/lib/errors";
import { asList } from "../src/tools/schemas";

test("asList throws UnexpectedResponseError on unexpected shapes", () => {
  assert.throws(
    () => asList({ status: "error", reason: "bad" }, "GET /v2/agent/all"),
    (err: unknown) =>
      err instanceof UnexpectedResponseError &&
      err.message.includes("GET /v2/agent/all")
  );
  assert.throws(
    () => asList("<html>gateway</html>", "GET /phone-numbers/all"),
    UnexpectedResponseError
  );
});

test("toErrorResult reports UnexpectedResponseError as contract drift, not a network failure", () => {
  let caught: unknown;
  try {
    asList({ unexpected: true }, "GET /v2/agent/all");
  } catch (err) {
    caught = err;
  }
  const result = toErrorResult(caught);
  assert.equal(result.isError, true);
  const text = result.content[0]?.text ?? "";
  assert.match(text, /GET \/v2\/agent\/all/);
  assert.doesNotMatch(text, /Failed to reach the Bolna API/);
});
