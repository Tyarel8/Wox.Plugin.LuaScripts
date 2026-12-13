// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export interface ToolDeps {
  listCommands: (query: string) => unknown[];
  runCommandTool: (command: string, input: unknown) => Promise<unknown>;
  runSnippetTool: (code: string, input: unknown) => Promise<unknown>;
}

export async function registerTools(api: Any, ctx: unknown, deps: ToolDeps): Promise<void> {
  if (typeof api.RegisterPluginTool !== "function") return;
  const tools: Array<{ name: string; description: string; input: Any; output: Any; annotations: Any; handler: Any }> = [
    {
      name: "list_lua_commands",
      description: "List custom commands defined by Lua scripts in this plugin.",
      input: {
        type: "object",
        properties: {
          query: { type: "string", description: "Optional filter matched against command name, aliases, and description" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          total: { type: "integer" },
          commands: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                aliases: { type: "array", items: { type: "string" } },
                description: { type: "string" },
                global: { type: "boolean" },
                script: { type: "string" },
                has_on_tool: { type: "boolean" },
              },
              required: ["name"],
            },
          },
        },
        required: ["total", "commands"],
      },
      annotations: { ReadOnly: true, Destructive: false, Idempotent: true, RequiresUI: false },
      handler: async (_ctx: unknown, option: Any) => {
        const q = String(option?.Arguments?.query ?? "");
        const commands = deps.listCommands(q) as Any[];
        return { Output: { total: commands.length, commands } };
      },
    },
    {
      name: "run_lua_command",
      description: "Run a Lua command's on_tool(input) hook and return its result.",
      input: {
        type: "object",
        properties: {
          command: { type: "string", minLength: 1, description: "Lua command name or alias" },
          input: { type: "object", description: "Object passed to the command's on_tool(input) hook" },
        },
        required: ["command"],
        additionalProperties: false,
      },
      output: { type: "object", additionalProperties: true },
      annotations: { ReadOnly: false, Destructive: false, Idempotent: false, RequiresUI: false },
      handler: async (_ctx: unknown, option: Any) => {
        const command = String(option?.Arguments?.command ?? "").trim();
        if (!command) return { Error: { Code: "INVALID_ARGUMENT", Message: "command (string) is required" } };
        try {
          const out = await deps.runCommandTool(command, option?.Arguments?.input ?? {});
          return { Output: wrapOutput(out) };
        } catch (e) {
          return { Error: { Code: "LUA_ERROR", Message: String(e) } };
        }
      },
    },
    {
      name: "run_lua_snippet",
      description: "Execute a Lua snippet in the sandbox and return its result table.",
      input: {
        type: "object",
        properties: {
          code: { type: "string", minLength: 1, description: "Lua chunk; its return value (or main(input)) is the result" },
          input: { type: "object", description: "Optional input passed to a global main(input) function" },
        },
        required: ["code"],
        additionalProperties: false,
      },
      output: { type: "object", additionalProperties: true },
      annotations: { ReadOnly: false, Destructive: false, Idempotent: false, RequiresUI: false },
      handler: async (_ctx: unknown, option: Any) => {
        const code = String(option?.Arguments?.code ?? "").trim();
        if (!code) return { Error: { Code: "INVALID_ARGUMENT", Message: "code (string) is required" } };
        try {
          const out = await deps.runSnippetTool(code, option?.Arguments?.input ?? {});
          return { Output: wrapOutput(out) };
        } catch (e) {
          return { Error: { Code: "LUA_ERROR", Message: String(e) } };
        }
      },
    },
  ];
  for (const t of tools) {
    try {
      await api.RegisterPluginTool(ctx, {
        Tool: {
          Name: t.name,
          Description: t.description,
          InputSchema: t.input,
          OutputSchema: t.output,
          Annotations: t.annotations,
        },
        Handler: t.handler,
      });
    } catch {
      /* tool registration is best-effort */
    }
  }
}

function wrapOutput(out: unknown): Record<string, unknown> {
  if (out && typeof out === "object" && !Array.isArray(out)) return out as Record<string, unknown>;
  return { result: out ?? null };
}

export function payloadTypeName(t: unknown): string {
  const s = String(t ?? "");
  const known: Record<string, string> = {
    Text: "text", Url: "url", File: "file", Directory: "directory",
    Files: "files", Image: "image", Custom: "custom",
    text: "text", url: "url", file: "file", directory: "directory",
    files: "files", image: "image", custom: "custom",
  };
  return known[s] ?? "unknown";
}

export function payloadToJson(subject: Any): Record<string, unknown> {
  const p = subject?.Payload ?? {};
  return {
    type: payloadTypeName(p.Type ?? p.type),
    custom_type: p.CustomType ?? p.custom_type ?? "",
    text: p.Text ?? p.text ?? "",
    url: p.URL ?? p.url ?? "",
    path: p.Path ?? p.path ?? "",
    paths: p.Paths ?? p.paths ?? [],
    title: p.Title ?? p.title ?? "",
    data: p.Data ?? p.data ?? {},
    source: {
      plugin_id: subject?.Source?.PluginId ?? subject?.Source?.plugin_id ?? "",
      title: subject?.Source?.Title ?? subject?.Source?.title ?? "",
    },
  };
}
