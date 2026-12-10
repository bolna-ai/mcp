import { z } from "zod";

// An agent's prompt as the v3 Agent API takes it: `composition_by_language`, a list of nodes per
// language code. Mirrors the API's node schema, so a bad node fails here with a field path.
const textNode = z.object({ type: z.literal("text"), text: z.string() }).strict();
const variableNode = z
  .object({
    type: z.literal("variable"),
    scope: z.enum(["agent_context", "execution", "system"]),
    name: z.string().min(1),
  })
  .strict();
const functionToolNode = z.object({ type: z.literal("function_tool"), name: z.string().min(1) }).strict();
const languageValueNode = z
  .object({ type: z.literal("language_value"), name: z.string().min(1), values: z.record(z.any()) })
  .strict();

export const promptNodeSchema = z.discriminatedUnion("type", [
  textNode,
  variableNode,
  functionToolNode,
  languageValueNode,
]);

export const compositionSchema = z
  .record(z.array(promptNodeSchema).min(1, "a language's prompt needs at least one node"))
  .refine((c) => Object.keys(c).length > 0, { message: "composition_by_language needs at least one language" })
  .describe(
    "The agent's prompt, keyed by language code (e.g. {\"en\": [...]}). Nodes: {type:'text', text}, " +
      "{type:'variable', scope:'agent_context'|'execution'|'system', name}, {type:'function_tool', name}, " +
      "{type:'language_value', name, values:{<lang>: text}}. One key for a single-language agent; with " +
      "multilingual_config enabled, exactly one key per language in it. Plain text with {{variables}} works as a " +
      "single text node. Sending it replaces the prompt in every language."
  );

export type Composition = z.infer<typeof compositionSchema>;
type PlainPrompts = Record<string, { system_prompt?: string } & Record<string, unknown>>;
type AgentConfig = Record<string, any>;

const firstTools = (agentConfig: AgentConfig) => agentConfig?.tasks?.[0]?.tools_config ?? {};

/** Graph agents aren't supported by the v3 Agent API, so they stay on /v2/agent. */
export const isGraphAgent = (agentConfig: AgentConfig) =>
  (agentConfig?.tasks ?? []).some((task: any) => task?.tools_config?.llm_agent?.agent_type === "graph_agent");

/**
 * Plain `agent_prompts` as a v3 create body's prompt: each language's prompt as one text node, which calls render
 * to exactly that text. Returns the agent_config without the per-language `system_prompt`s v3 refuses.
 *
 * Languages follow the dashboard editor: a multilingual agent gets one entry per language in its
 * multilingual_config, each with its own `system_prompt` or else the agent prompt (what calls fall back to);
 * any other agent gets one entry, under its transcriber language (default "en").
 */
export function compositionFromPlainPrompts(
  agentConfig: AgentConfig,
  agentPrompts: PlainPrompts
): { agent_config: AgentConfig; composition_by_language: Composition } {
  const agentPrompt = agentPrompts.task_1?.system_prompt ?? Object.values(agentPrompts)[0]?.system_prompt ?? "";
  const text = (value: string): Composition[string] => [{ type: "text", text: value }];
  const multilingual = firstTools(agentConfig).multilingual_config;
  const languages = multilingual?.enabled ? multilingual.languages : null;

  if (!languages || Object.keys(languages).length === 0) {
    const language = firstTools(agentConfig).transcriber?.language || "en";
    return { agent_config: agentConfig, composition_by_language: { [language]: text(agentPrompt) } };
  }

  const composition: Composition = {};
  const strippedLanguages: Record<string, unknown> = {};
  for (const [code, entry] of Object.entries<any>(languages)) {
    const { system_prompt, ...rest } = entry ?? {};
    composition[code] = text(system_prompt || agentPrompt);
    strippedLanguages[code] = rest;
  }
  const [firstTask, ...otherTasks] = agentConfig.tasks;
  const agent_config = {
    ...agentConfig,
    tasks: [
      {
        ...firstTask,
        tools_config: {
          ...firstTask.tools_config,
          multilingual_config: { ...multilingual, languages: strippedLanguages },
        },
      },
      ...otherTasks,
    ],
  };
  return { agent_config, composition_by_language: composition };
}
