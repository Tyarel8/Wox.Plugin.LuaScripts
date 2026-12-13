import { LuaFactory, type LuaEngine } from "wasmoon";
import * as fs from "fs";
import * as path from "path";

/** Marker stored in plain-JS conversions wherever a Lua function appeared. */
export const FN_SENTINEL = "\u0001__wox_fn__";

export type Mode =
  | "registration"
  | "query"
  | "action"
  | "tool"
  | "resultAction"
  | "scheduled"
  | "alarm"
  | "restore";

export interface RunState {
  mode: Mode;
  /** JS async/sync host functions are registered against this state. */
  host: HostContext;
  requireSources: Map<string, string>;
  label: string;
  source: string;
  command: string;
  envJson: Record<string, unknown> | null;
  budgetMs: number;
}

export interface HostContext {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ctx: any;
  mode: Mode;
  requireSources: Map<string, string>;
  label: string;
  source: string;
  command: string;
  envJson: Record<string, unknown> | null;
  pluginDir: string;
  platform: string;
  dataDir: string;
  cacheDir: string;
}

const FACTORY = new LuaFactory(path.join(__dirname, "glue.wasm"));
const PRELUDE_PATH = path.join(__dirname, "prelude.lua");
const PRELUDE = fs.readFileSync(PRELUDE_PATH, "utf-8");

export const GLOBAL_HOOKS = [
  "on_tick",
  "on_alarm",
  "on_result_action",
  "on_window_event",
  "on_preview_event",
  "on_toast_action",
  "on_download_progress",
  "on_audio_event",
] as const;

export type Target =
  | { kind: "commandField"; command?: string; field: string; attachQueryMt?: boolean }
  | { kind: "actionFn"; command: string; field: string }
  | { kind: "global"; field: string }
  | { kind: "snippet" };

function targetToLua(target: Target): Record<string, unknown> {
  switch (target.kind) {
    case "commandField":
      return {
        command: target.command ?? null,
        field: target.field,
        actions_first: false,
        attach_query_mt: !!target.attachQueryMt,
      };
    case "actionFn":
      return {
        command: target.command,
        field: target.field,
        actions_first: true,
        attach_query_mt: false,
      };
    case "global":
      return { field: target.field, actions_first: false, attach_query_mt: false };
    case "snippet":
      return { kind: "snippet", field: "on_query", actions_first: false, attach_query_mt: true };
  }
}

/**
 * Convert a wasmoon value (proxy tables, functions) to plain JS data.
 * Functions become FN_SENTINEL; cycles/depth overflow become null.
 */
export function toPlain(
  value: unknown,
  depth = 0,
  seen = new Set<object>(),
): unknown {
  if (typeof value === "function") return FN_SENTINEL;
  if (value === null || typeof value !== "object") return value;
  if (depth > 40 || seen.has(value as object)) return null;
  seen.add(value as object);
  try {
    if (Array.isArray(value)) {
      return value.map((v) => toPlain(v, depth + 1, seen));
    }
    const out: Record<string, unknown> = {};
    // wasmoon array tables surface as JS arrays (0-based); object tables as
    // proxies with enumerable string keys plus 1-based numeric access.
    let isArrayLike = true;
    const keys = Object.keys(value as object);
    if (keys.length === 0) isArrayLike = false;
    for (const k of keys) {
      if (!/^\d+$/.test(k)) {
        isArrayLike = false;
        break;
      }
    }
    if (isArrayLike) {
      const arr: unknown[] = [];
      let i = 1;
      // proxied Lua array: probe with 1-based access first, then 0-based
      const probe = (value as Record<string, unknown>)[1];
      if (probe !== undefined) {
        while (true) {
          const item = (value as Record<number, unknown>)[i];
          if (item === undefined) break;
          arr.push(toPlain(item, depth + 1, seen));
          i++;
          if (i > 10000) break;
        }
        return arr;
      }
    }
    for (const k of keys) {
      out[k] = toPlain((value as Record<string, unknown>)[k], depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(value as object);
  }
}

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  onTimeout: () => void,
  label: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout();
      reject(new Error(`script '${label}' timed out after ${ms}ms`));
    }, ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface EngineSetup {
  engine: LuaEngine;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  invoke: (target: any, args: any) => Promise<any>;
}

async function setup(
  state: RunState,
  registerHost: (engine: LuaEngine, host: HostContext) => void,
): Promise<EngineSetup> {
  const engine = await FACTORY.createEngine({
    openStandardLibs: true,
    injectObjects: true,
  });
  try {
    engine.global.setMemoryMax?.(64 * 1024 * 1024);
  } catch {
    /* older wasmoon without the setter */
  }
  registerHost(engine, state.host);
  await engine.doString(PRELUDE);
  return { engine, invoke: engine.global.get("__invoke") as EngineSetup["invoke"] };
}

/**
 * Execute the user chunk via a Lua driver so its return value (with live
 * functions intact) lands in the __chunk_return global. Round-tripping the
 * doString result through JS would strip functions.
 */
async function runUserChunk(engine: LuaEngine, state: RunState): Promise<unknown> {
  engine.global.set("__host_chunk_source", () => state.source);
  const label = state.label.replace(/"/g, "");
  return engine.doString(
    `local __f, __e = load(__host_chunk_source(), "@${label}")
     if not __f then error(__e) end
     __chunk_return = __f()
     return __chunk_return`,
  );
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Run a script top level in registration mode; collect command specs. */
export async function registerScript(
  state: RunState,
  registerHost: (engine: LuaEngine, host: HostContext) => void,
): Promise<{ specs: unknown[]; hooks: string[] }> {
  const { engine } = await setup(state, registerHost);
  try {
    const run = (async () => {
      const returned = await runUserChunk(engine, state);
      const commandsRaw = engine.global.get("__wox_commands");
      const specs: unknown[] = [];
      const pushReturned = (v: unknown) => {
        if (v && typeof v === "object") {
          const plain = toPlain(v) as Record<string, unknown> | unknown[];
          if (Array.isArray(plain)) {
            for (const e of plain) if (e && typeof e === "object") specs.push(e);
          } else if (typeof (plain as Record<string, unknown>).name === "string") {
            specs.push(plain);
          }
        }
      };
      if (Array.isArray(commandsRaw)) {
        for (const c of commandsRaw) pushReturned(c);
      } else if (commandsRaw && typeof commandsRaw === "object") {
        // proxy array: walk 1-based
        const proxy = commandsRaw as Record<number, unknown>;
        let i = 1;
        while (proxy[i] !== undefined) {
          pushReturned(proxy[i]);
          i++;
        }
      }
      pushReturned(returned);
      const hooks = GLOBAL_HOOKS.filter(
        (h) => typeof engine.global.get(h) === "function",
      );
      return { specs, hooks };
    })();
    return await withTimeout(run, state.budgetMs, () => engine.global.close(), state.label);
  } catch (e) {
    throw new Error(`${state.label}: ${errorMessage(e)}`);
  } finally {
    try {
      engine.global.close();
    } catch {
      /* already closed by timeout */
    }
  }
}

/** Run a script chunk, then call the target function inside it. */
export async function callInScript(
  state: RunState,
  registerHost: (engine: LuaEngine, host: HostContext) => void,
  target: Target,
  args: unknown[],
): Promise<unknown> {
  const { engine, invoke } = await setup(state, registerHost);
  try {
    const run = (async () => {
      await runUserChunk(engine, state);
      return invoke(targetToLua(target), args);
    })();
    const result = await withTimeout(run, state.budgetMs, () => engine.global.close(), state.label);
    return toPlain(result);
  } catch (e) {
    throw new Error(`${state.label}: ${errorMessage(e)}`);
  } finally {
    try {
      engine.global.close();
    } catch {
      /* already closed by timeout */
    }
  }
}

/** Run a bare chunk and return its return value (used for snippet support). */
export async function callSnippet(
  state: RunState,
  registerHost: (engine: LuaEngine, host: HostContext) => void,
  args: unknown[],
): Promise<unknown> {
  return callInScript(state, registerHost, { kind: "snippet" }, args);
}
