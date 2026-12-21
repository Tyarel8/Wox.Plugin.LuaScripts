// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyApi = any;

export const KEY_SCRIPTS_DIR = "scriptsDir";
export const KEY_ENABLE_GLOBAL = "enableGlobal";
export const KEY_DYNAMIC_TRIGGERS = "dynamicTriggers";
export const KEY_MAX_RESULTS = "maxResults";
export const KEY_MAX_EXEC_MS = "maxExecMs";
export const KEY_ENABLE_TICK = "enableTick";
export const KEY_ALLOW_SNIPPET_TOOL = "allowSnippetTool";

export interface PluginSettings {
  scriptsDir: string;
  enableGlobal: boolean;
  /** Register each `global = true` command (and aliases) as a runtime Wox
   *  trigger keyword, so bare `<command> …` queries arrive directed
   *  (non-global) instead of through the "*" global trigger. */
  dynamicTriggers: boolean;
  maxResults: number;
  maxExecMs: number;
  enableTick: boolean;
  allowSnippetTool: boolean;
}

function parseBool(v: string, def: boolean): boolean {
  const t = v.trim();
  if (!t) return def;
  return t.toLowerCase() === "true";
}

function parseNumber(v: string, def: number, max: number): number {
  const n = parseInt(v.trim(), 10);
  if (!Number.isFinite(n) || n <= 0) return def;
  return Math.min(n, max);
}

export async function getSettings(api: AnyApi, ctx: unknown): Promise<PluginSettings> {
  const keys = [
    KEY_SCRIPTS_DIR, KEY_ENABLE_GLOBAL, KEY_DYNAMIC_TRIGGERS, KEY_MAX_RESULTS,
    KEY_MAX_EXEC_MS, KEY_ENABLE_TICK, KEY_ALLOW_SNIPPET_TOOL,
  ];
  const values = await Promise.all(
    keys.map(async (k) => {
      try {
        return String((await api.GetSetting(ctx, k)) ?? "");
      } catch {
        return "";
      }
    }),
  );
  const byKey = new Map(keys.map((k, i) => [k, values[i]]));
  return {
    scriptsDir: (byKey.get(KEY_SCRIPTS_DIR) ?? "").trim(),
    enableGlobal: parseBool(byKey.get(KEY_ENABLE_GLOBAL) ?? "", true),
    dynamicTriggers: parseBool(byKey.get(KEY_DYNAMIC_TRIGGERS) ?? "", true),
    maxResults: parseNumber(byKey.get(KEY_MAX_RESULTS) ?? "", 100, 500),
    maxExecMs: parseNumber(byKey.get(KEY_MAX_EXEC_MS) ?? "", 2000, 300000),
    enableTick: parseBool(byKey.get(KEY_ENABLE_TICK) ?? "", true),
    allowSnippetTool: parseBool(byKey.get(KEY_ALLOW_SNIPPET_TOOL) ?? "", true),
  };
}
