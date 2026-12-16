import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { bolnaFetch } from "../lib/bolna-client";
import { toErrorResult } from "../lib/errors";
import { getApiKey } from "../lib/auth";
import { apiKeyOverrideSchema, workflowContactSchema, workflowIdSchema } from "./schemas";
import { loadDraft, nextExpectedRevision, saveDraftAndValidate } from "../lib/workflow-draft";

const jsonResult = (data: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data) }],
});

// A node graph (nodes/cases/entry_node_id) with 9+ node types (start, agent,
// extraction, api, callback, time, retry, aisensy_whatsapp, end), each with
// its own config shape and branching logic (cases[].when supports "always"
// or a cmp/left/right comparison against var/const operands). Faithfully
// modeling every node type here would be as brittle as it is verbose, so
// only the top-level shape is fixed; individual nodes pass through as-is —
// same rationale as agentConfigSchema's tasks/tools_config in write.ts.
const workflowDefinitionSchema = z
  .object({
    entry_node_id: z.string(),
    on_no_match: z.string().optional(),
    nodes: z.array(z.record(z.any())),
  })
  .passthrough();

// Passthrough so an unknown key reaches the engine's 422 instead of being silently stripped.
const workflowSettingsPatchSchema = z
  .object({
    webhook: z
      .object({
        url: z
          .string()
          .url()
          .optional()
          .describe(
            "Receiver URL. Must be https on port 443 or 8443, and its host must not be a private, loopback, link-local or carrier-NAT IP address; redirects are not followed. Pointing it at a different host or port drops the stored headers, so send them again in the same call. Required when turning the webhook on."
          ),
        headers: z
          .record(z.string().nullable())
          .optional()
          .describe(
            "Headers sent with every delivery, merged name by name onto the stored ones: a string sets that header, null removes it, an omitted header keeps its current value unless url moves to a different host or port. Names must be unique ignoring case; Host, Content-Length, Transfer-Encoding, Connection and any x-internal* name are reserved."
          ),
      })
      .passthrough()
      .nullable()
      .optional()
      .describe("The execution webhook. null turns it off, removing the URL and every header."),
  })
  .passthrough();

export function registerWorkflowsTools(server: McpServer) {
  server.registerTool(
    "create_workflow",
    {
      title: "Create workflow",
      description:
        "Creates a new (empty, unpublished) workflow. Returns its ID. Use save_workflow_draft to add the node graph, then validate_workflow and publish_workflow before running it.",
      inputSchema: {
        name: z.string().min(1).max(120, "name must be 120 characters or fewer"),
        api_key: apiKeyOverrideSchema(),
      },
      annotations: { title: "Create workflow", readOnlyHint: false, destructiveHint: false },
    },
    async ({ name, api_key }, extra) => {
      const apiKey = getApiKey(extra as any, api_key);
      try {
        // Stamped "mcp" (not caller-configurable) so Bolna can attribute workflows
        // created through this MCP server. Top-level key, same contract as agents.
        const result = await bolnaFetch("/workflows", apiKey, {
          method: "POST",
          body: { name, creation_source: "mcp" },
        });
        return jsonResult(result);
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  server.registerTool(
    "list_workflows",
    {
      title: "List workflows",
      description: "Lists workflows in the account, optionally filtered by name. Paginated.",
      inputSchema: {
        name: z.string().optional().describe("Case-insensitive substring filter on the workflow name"),
        limit: z.number().int().min(1).max(100).optional().default(20),
        offset: z.number().int().min(0).optional().default(0),
        api_key: apiKeyOverrideSchema(),
      },
      annotations: { title: "List workflows", readOnlyHint: true, openWorldHint: true },
    },
    async ({ name, limit, offset, api_key }, extra) => {
      const apiKey = getApiKey(extra as any, api_key);
      try {
        const result = await bolnaFetch("/workflows", apiKey, { query: { name, limit, offset } });
        return jsonResult(result);
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  server.registerTool(
    "get_workflow",
    {
      title: "Get workflow",
      description:
        "Retrieves a workflow's status, its settings (the execution webhook URL and headers, with every header value masked as \"**********\"), and its full version history (draft metadata and every published version, each with campaign/contact outcome totals). Use list_workflows first to find a workflow ID.",
      inputSchema: { workflow_id: workflowIdSchema, api_key: apiKeyOverrideSchema() },
      annotations: { title: "Get workflow", readOnlyHint: true, openWorldHint: true },
    },
    async ({ workflow_id, api_key }, extra) => {
      const apiKey = getApiKey(extra as any, api_key);
      try {
        const result = await bolnaFetch(`/workflows/${encodeURIComponent(workflow_id)}`, apiKey);
        return jsonResult(result);
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  server.registerTool(
    "rename_workflow",
    {
      title: "Rename workflow",
      description: "Renames an existing workflow.",
      inputSchema: {
        workflow_id: workflowIdSchema,
        name: z.string().min(1).max(120, "name must be 120 characters or fewer"),
        api_key: apiKeyOverrideSchema(),
      },
      annotations: { title: "Rename workflow", readOnlyHint: false, destructiveHint: true },
    },
    async ({ workflow_id, name, api_key }, extra) => {
      const apiKey = getApiKey(extra as any, api_key);
      try {
        const result = await bolnaFetch(`/workflows/${encodeURIComponent(workflow_id)}`, apiKey, {
          method: "PATCH",
          body: { name },
        });
        return jsonResult(result);
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  server.registerTool(
    "update_workflow_settings",
    {
      title: "Update workflow settings",
      description:
        "Changes a workflow's live settings. A change takes effect at once, including for executions already running, and is not tied to a published version. settings is an RFC 7396 JSON merge patch: omitted keys stay as they are and null removes a key. The only section is webhook, the execution webhook: one POST per contact execution when it finishes, with event \"execution.terminal\", execution_id, workflow_id, workflow_version, campaign_id, reference_id, status (completed | failed | cancelled | aborted), termination_reason (the end node's label, or internal_error | required_variable_missing | cancelled | campaign_aborted | zombie | terminated), outcome, occurred_at, and trail (every node attempt in order; an agent node's outputs include call.agent_version_id and call.agent_version_name, the version that ran, and a node with version_split also records the picked arm's id as input version_split.agent_version_id). Setting webhook.url turns it on; {\"webhook\": null} turns it off. Header values are write-only: the response and get_workflow show each as \"**********\". Omit a header to keep its value, since sending the mask back is rejected; a url on a different host or port drops every stored header instead. Call test_workflow_webhook afterwards to check the receiver.",
      inputSchema: {
        workflow_id: workflowIdSchema,
        settings: workflowSettingsPatchSchema,
        api_key: apiKeyOverrideSchema(),
      },
      annotations: { title: "Update workflow settings", readOnlyHint: false, destructiveHint: true },
    },
    async ({ workflow_id, settings, api_key }, extra) => {
      const apiKey = getApiKey(extra as any, api_key);
      try {
        const result = await bolnaFetch(`/workflows/${encodeURIComponent(workflow_id)}`, apiKey, {
          method: "PATCH",
          body: { settings },
        });
        return jsonResult(result);
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  server.registerTool(
    "test_workflow_webhook",
    {
      title: "Test workflow webhook",
      description:
        "Sends one sample execution webhook to the workflow's saved webhook URL right now and reports how the receiver answered. The sample has the real payload shape, with a trail walked along the latest published version's first-case path so it carries this workflow's own node ids and extraction fields; reference_id SAMPLE-0001 and an all-zero campaign_id mark it as a sample. result.delivered is true only for a 2xx; otherwise error_type is http_error (see http_status and response_body) or unreachable (DNS, connect, TLS or timeout). Fails with 409 if no webhook is set (use update_workflow_settings) and 422 if the workflow has never been published.",
      inputSchema: { workflow_id: workflowIdSchema, api_key: apiKeyOverrideSchema() },
      annotations: { title: "Test workflow webhook", readOnlyHint: false, destructiveHint: false },
    },
    async ({ workflow_id, api_key }, extra) => {
      const apiKey = getApiKey(extra as any, api_key);
      try {
        const result = await bolnaFetch(`/workflows/${encodeURIComponent(workflow_id)}/webhook:test`, apiKey, {
          method: "POST",
          body: {},
        });
        return jsonResult(result);
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  server.registerTool(
    "delete_workflow",
    {
      title: "Delete workflow",
      description: "Permanently deletes a workflow, including its draft and all published versions.",
      inputSchema: { workflow_id: workflowIdSchema, api_key: apiKeyOverrideSchema() },
      annotations: { title: "Delete workflow", readOnlyHint: false, destructiveHint: true },
    },
    async ({ workflow_id, api_key }, extra) => {
      const apiKey = getApiKey(extra as any, api_key);
      try {
        const result = await bolnaFetch(`/workflows/${encodeURIComponent(workflow_id)}`, apiKey, {
          method: "DELETE",
        });
        return jsonResult(result ?? { status: "deleted" });
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  server.registerTool(
    "get_workflow_draft",
    {
      title: "Get workflow draft",
      description:
        "Retrieves a workflow's current editable draft definition (node graph) and its revision number, the expected_revision the next save_workflow_draft must send. Right after a publish there is no draft until the next save creates one from the latest published version, so this then returns that version's definition with revision 0, draft_exists false and based_on_version; saving with expected_revision 0 works. For small edits use patch_workflow_draft instead of resending the whole definition.",
      inputSchema: { workflow_id: workflowIdSchema, api_key: apiKeyOverrideSchema() },
      annotations: { title: "Get workflow draft", readOnlyHint: true, openWorldHint: true },
    },
    async ({ workflow_id, api_key }, extra) => {
      const apiKey = getApiKey(extra as any, api_key);
      try {
        return jsonResult(await loadDraft(workflow_id, apiKey));
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  server.registerTool(
    "save_workflow_draft",
    {
      title: "Save workflow draft",
      description:
        "Overwrites a workflow's draft node graph, then runs validate_workflow on it. Returns the new revision (send it as expected_revision next time) and the validate issues, so errors such as more than 250 start fields (size_cap) show at save rather than at publish; the draft is saved even when issues has errors. expected_revision must match the draft's current revision (from get_workflow_draft or the previous save; 0 right after a publish) or the call fails with a 409 revision conflict, so call get_workflow_draft first if unsure. To change a few nodes, cases or values, use patch_workflow_draft instead of resending everything. Use list_workflow_node_types to see available node types and their config fields. A callback node pauses the execution until your system POSTs to its URL; it must route callback.status == \"timeout\" with a case or its own on_no_match, and `status` is reserved as a payload_map name. An agent node can split its calls across saved versions of its own agent with config.version_split: {\"arms\": [{\"agent_version_id\": \"<id>\", \"weight\": 50}, {\"agent_version_id\": \"<id>\", \"weight\": 50}], \"sticky\": true}. arms takes 2 or more versions of the node's agent_id, each one listed by list_agent_versions and each named version once, even through two different ids of it, with whole-number weights of 1-99 totalling 100; calls follow the weights approximately. Fewer than 2 arms, an arm with no version, a bad weight, a repeated id or a total other than 100 is one invalid_definition at config.version_split naming only the first bad arm by position and letter (e.g. \"A/B arm 2 (B) needs a version\", \"A/B arm 3 (C): weight must be a whole number from 1 to 99\"), so validate again after each fix. An id list_agent_versions doesn't list fails with unknown_agent_version (\"A/B arm 3 (C): agent version '<id>' not found\") and two arms running one named version with invalid_definition (\"A/B arms 1 (A) and 2 (B) both run version 'v1'\"), both at the arm's config.version_split.arms[<i>].agent_version_id. sticky (default true) keeps a contact on one version at this node across retries and repeat visits; false picks again on every visit. Omit version_split for a plain agent node. An arm follows its version by name, so edits saved into that version apply and a rename is fine; deleting a version returns 409 while a workflow call that has been accepted but hasn't connected yet is waiting on it, or while an unfinished A/B batch uses it; after a delete, new calls on that arm run the live version and publish fails with unknown_agent_version until the arm is changed or the test is turned off. Each call uses the telephony provider, call time limit, voicemail setting and calling hours of the version that runs. Every agent node writes call.agent_version_id and call.agent_version_name, the version that ran; branch on the name, since each save gives a version a new id. A case's then can carry effects. An earlier node's outputs stay readable for the whole execution at node.<node_id>.* (e.g. node.<extraction_node_id>.extraction.<field>), so read those directly; effects are for what node.* cannot hold: a counter, a flag, or a value whose producing node depends on the path taken.The dashboard editor cannot write effects, so author them here: {\"set_value\": {\"state.<name>\": <operand>}}, or {\"state.<name>\": {\"value\": <operand>, \"type\": \"number\"}} to coerce first (string, number, integer, boolean, timestamp, phone, email, url, json, timezone; integer rounds half away from zero, so 45.5 is 46). An api or agent node's config.variables entry typed timestamp can add \"timezone\": \"Asia/Kolkata\" (an exact IANA name) to send it in that zone with its offset, e.g. 2026-11-30T21:28:46+05:30; a timezone on any other type is an invalid_definition. An operand is {\"var\": \"<namespace>.<path>\"}, {\"const\": ...} or {\"op\": \"+\" | \"-\" | \"*\" | \"/\", \"args\": [...]}. state.* survives every later call, retry and wait and is never reset; read it back as {\"var\": \"state.<name>\"} in conditions, config.variables, recipient, and a time or retry node's at. Targets are a single segment. Only the matched case's effects run, and on_no_match runs none. A case's when sees state as it was before that case's own effects, so \"fewer than 3 calls after this one\" on a case that increments state.dials_today is written dials_today < 2. A case holds up to 10 effects, run in list order, but the assignments inside one set_value are unordered. A value that does not resolve is skipped with a timeline warning, so set a counter's starting value on a start-node case before incrementing it, and type numeric state as number. For time, system.* carries the same variables an agent prompt gets, read when the node is evaluated: current_hour, current_minute, current_day, current_month, current_year (ints), current_weekday (lowercase), current_date and current_time (display strings, not for comparisons) and timezone, plus current_timestamp (now) and current_day_start (local midnight), both Unix seconds. Local time is in each contact's own zone: declare one start field with type \"timezone\" (any name; its values must be exact, case-sensitive IANA names such as \"Asia/Kolkata\", or the upload row fails with invalid_field_type), falling back to definition.defaults.timezone for a blank value. Reading any local-time variable requires defaults.timezone or that field marked required. After 7 PM is system.current_hour >= 19; to wait until a computed time (10 AM tomorrow: system.current_day_start + 122400), set_value it typed timestamp into state.* and use that as a time node's at (an untyped number cannot be waited on, so the node moves on at once; publish warns numeric_at). A retry node's config is {target_node_id, attempts}: attempts is a list of 1-10 entries, one per retry in order, each exactly like a time node's config: {\"delay\": {\"days\", \"hours\", \"minutes\"}} or {\"at\": <ISO datetime with offset, or {\"var\": ...}>, \"timezone\": <IANA zone, only with a variable at, used to read a naive value>}; the target runs at most len(attempts) + 1 times. An api node's config.rate_limit_per_second (above 0, up to 100, fractions allowed: 0.5 is one request every 2 seconds) spaces that node's requests evenly across every execution of the workflow; requests over the rate wait their turn instead of failing. The spacing is measured where the request leaves, not where it lands, so set it below the endpoint's hard limit. Omit it for no limit. Full reference: search_docs \"workflow conditions and variables\".",
      inputSchema: {
        workflow_id: workflowIdSchema,
        expected_revision: z.number().int().min(0),
        definition: workflowDefinitionSchema,
        api_key: apiKeyOverrideSchema(),
      },
      annotations: { title: "Save workflow draft", readOnlyHint: false, destructiveHint: true },
    },
    async ({ workflow_id, expected_revision, definition, api_key }, extra) => {
      const apiKey = getApiKey(extra as any, api_key);
      try {
        return jsonResult(await saveDraftAndValidate(workflow_id, apiKey, expected_revision, definition));
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  server.registerTool(
    "validate_workflow",
    {
      title: "Validate workflow",
      description:
        "Checks a workflow's saved draft for errors (e.g. dangling case targets, unbounded cycles, unknown agent references, or unknown_agent_version for an A/B test arm whose version the agent doesn't list, e.g. a deleted one) before publishing. Errors block publish_workflow; warnings don't. unmapped_agent_variable warns about a prompt variable the agent node doesn't map; on a node with version_split it covers every version in the test and names the version that uses it. Save the draft first with save_workflow_draft.",
      inputSchema: { workflow_id: workflowIdSchema, api_key: apiKeyOverrideSchema() },
      annotations: { title: "Validate workflow", readOnlyHint: true, openWorldHint: true },
    },
    async ({ workflow_id, api_key }, extra) => {
      const apiKey = getApiKey(extra as any, api_key);
      try {
        const result = await bolnaFetch(`/workflows/${encodeURIComponent(workflow_id)}/validate`, apiKey, {
          method: "POST",
          body: {},
        });
        return jsonResult(result);
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  server.registerTool(
    "publish_workflow",
    {
      title: "Publish workflow",
      description:
        "Freezes a workflow's current draft as a new immutable published version, which run_workflow and new campaigns then use. Fails if the draft has unresolved validation errors (run validate_workflow first) or is identical to the latest published version. Returns the version plus next_expected_revision, the revision the next save_workflow_draft must send (0: publishing consumes the draft, and the next save starts a new one from this version).",
      inputSchema: { workflow_id: workflowIdSchema, api_key: apiKeyOverrideSchema() },
      annotations: { title: "Publish workflow", readOnlyHint: false, destructiveHint: true },
    },
    async ({ workflow_id, api_key }, extra) => {
      const apiKey = getApiKey(extra as any, api_key);
      try {
        const result = await bolnaFetch<Record<string, unknown>>(
          `/workflows/${encodeURIComponent(workflow_id)}/publish`,
          apiKey,
          { method: "POST", body: {} }
        );
        let next_expected_revision: number | null = null;
        try {
          next_expected_revision = await nextExpectedRevision(workflow_id, apiKey);
        } catch {
          // The publish already succeeded; get_workflow_draft can recover the revision.
        }
        return jsonResult({ ...result, next_expected_revision });
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  server.registerTool(
    "get_workflow_version",
    {
      title: "Get workflow version",
      description: "Retrieves a specific published version of a workflow, including its full node graph.",
      inputSchema: {
        workflow_id: workflowIdSchema,
        version: z.number().int().min(1),
        api_key: apiKeyOverrideSchema(),
      },
      annotations: { title: "Get workflow version", readOnlyHint: true, openWorldHint: true },
    },
    async ({ workflow_id, version, api_key }, extra) => {
      const apiKey = getApiKey(extra as any, api_key);
      try {
        const result = await bolnaFetch(
          `/workflows/${encodeURIComponent(workflow_id)}/versions/${version}`,
          apiKey
        );
        return jsonResult(result);
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  server.registerTool(
    "run_workflow",
    {
      title: "Run workflow",
      description:
        "Runs a single contact through a workflow's latest published version, creating a real execution (and an implicit single-contact campaign) immediately. Fields the start node declares may be passed flat at the top level or nested under custom_fields; undeclared fields are rejected. Reusing the same reference_id returns the existing execution instead of starting a new one.",
      inputSchema: {
        workflow_id: workflowIdSchema,
        contact: workflowContactSchema,
        api_key: apiKeyOverrideSchema(),
      },
      annotations: { title: "Run workflow", readOnlyHint: false, destructiveHint: true },
    },
    async ({ workflow_id, contact, api_key }, extra) => {
      const apiKey = getApiKey(extra as any, api_key);
      try {
        const result = await bolnaFetch(`/workflows/${encodeURIComponent(workflow_id)}/run`, apiKey, {
          method: "POST",
          body: contact,
          // A query parameter, not a body field: any other top-level body key here is a custom field. Stamped "mcp"
          // (not caller-configurable) so Bolna can tell which runs came through the MCP.
          query: { creation_source: "mcp" },
        });
        return jsonResult(result);
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  server.registerTool(
    "list_workflow_node_types",
    {
      title: "List workflow node types",
      description:
        "Lists every node type the workflow engine supports (start, agent, extraction, api, callback, time, retry, aisensy_whatsapp, end), with each one's config parameters, bounds, and defaults, plus the variable namespaces and the set_value effect (its shape is in the save_workflow_draft description). Use this before authoring a workflow definition for save_workflow_draft.",
      inputSchema: { api_key: apiKeyOverrideSchema() },
      annotations: { title: "List workflow node types", readOnlyHint: true, openWorldHint: true },
    },
    async ({ api_key }, extra) => {
      const apiKey = getApiKey(extra as any, api_key);
      try {
        const result = await bolnaFetch("/workflow-node-types", apiKey);
        return jsonResult(result);
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  server.registerTool(
    "get_workflow_callback",
    {
      title: "Get workflow callback",
      description:
        "Returns the callback URL and signing secret for a workflow's callback node, which your system POSTs to in order to resume executions waiting at that node; optionally the last payload received there (kept 30 minutes). Rotation stays a dashboard action.",
      inputSchema: {
        workflow_id: workflowIdSchema,
        node_id: z
          .string()
          .min(1, "node_id is required")
          .describe("The callback node's id in the workflow definition (from get_workflow_draft)"),
        include_last: z
          .boolean()
          .optional()
          .default(false)
          .describe("Also return the last payload this node's URL received, kept for 30 minutes"),
        api_key: apiKeyOverrideSchema(),
      },
      annotations: { title: "Get workflow callback", readOnlyHint: true, openWorldHint: true },
    },
    async ({ workflow_id, node_id, include_last, api_key }, extra) => {
      const apiKey = getApiKey(extra as any, api_key);
      const path = `/workflows/${encodeURIComponent(workflow_id)}/nodes/${encodeURIComponent(node_id)}/callback`;
      try {
        const endpoint = await bolnaFetch(path, apiKey);
        if (!include_last) return jsonResult({ endpoint });
        const last = await bolnaFetch(`${path}:last`, apiKey);
        return jsonResult({ endpoint, last });
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );
}
