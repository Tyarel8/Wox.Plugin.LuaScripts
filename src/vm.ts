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
  | "restore"
  | "lifecycle"
  | "widget";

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
  /**
   * Opt-in engine pooling (specs with `persist = true`): when set, the
   * invocation runs on a pooled, long-lived engine keyed by this value
   * (plus a hash of the require() sources) instead of a fresh VM, so
   * `wox.persist` state survives between invocations. Undefined = fresh VM.
   */
  poolKey?: string;
  /**
   * Cancellation token for this invocation (query hooks): flipped to
   * canceled when a newer query for the same command supersedes this one.
   * Scripts poll it via wox.is_canceled().
   */
  cancelToken?: { canceled: boolean };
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
  /** Directory containing the running script ("" for snippets/unknown). */
  scriptDir: string;
  /** See RunState.cancelToken; read by __host_is_canceled. */
  cancelToken?: { canceled: boolean };
  /** Raw SDK Query object for the running query (PushResults target). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  queryRaw?: any;
  /** Plain queryJson for the running query (PushResults fallback). */
  queryJson?: Record<string, unknown> | null;
}

const FACTORY = new LuaFactory(path.join(__dirname, "glue.wasm"));
const PRELUDE_PATH = path.join(__dirname, "prelude.lua");
const PRELUDE = fs.readFileSync(PRELUDE_PATH, "utf-8");

// ---------------------------------------------------------------------------
// Engine pool (opt-in, per-script): pooled engines stay alive between
// invocations so `wox.persist` warm state (e.g. a decoded+indexed data set)
// survives. Invocations on one engine are serialized through `queue`
// because the host context and command registry are per-call globals that
// the prelude resets on every prepare. Entries are evicted (closed) on
// timeout/Lua error, when the key changes (script or require() source
// changed), after POOL_MAX_USES calls, or LRU-style past POOL_MAX_ENGINES.

const POOL_MAX_ENGINES = 8;
const POOL_MAX_USES = 500;

interface PooledEngine {
  key: string;
  engine?: LuaEngine;
  enginePromise?: Promise<LuaEngine>;
  queue: Promise<unknown>;
  busy: boolean;
  pending: number;
  uses: number;
}

const ENGINE_POOL = new Map<string, PooledEngine>();

/** FNV-1a over sorted require() sources, so sibling edits bust the pool. */
function hashSources(sources: Map<string, string>): string {
  let h = 0x811c9dc5;
  const mix = (s: string) => {
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
  };
  for (const key of [...sources.keys()].sort()) {
    mix(key);
    mix(sources.get(key) ?? "");
  }
  return h.toString(36);
}

function effectivePoolKey(state: RunState): string {
  return `${state.poolKey}|${hashSources(state.requireSources)}`;
}

function closeEngineQuietly(engine: LuaEngine | undefined): void {
  try {
    engine?.global?.close?.();
  } catch {
    /* already closed */
  }
}

function evictPooled(entry: PooledEngine): void {
  if (ENGINE_POOL.get(entry.key) === entry) ENGINE_POOL.delete(entry.key);
  closeEngineQuietly(entry.engine);
  entry.engine = undefined;
  entry.enginePromise
    ?.then((e) => closeEngineQuietly(e))
    .catch(() => undefined);
}

/** Close least-recently-used idle engines until there is room for one more. */
function prunePool(): void {
  while (ENGINE_POOL.size >= POOL_MAX_ENGINES) {
    let evicted = false;
    for (const entry of ENGINE_POOL.values()) {
      if (!entry.busy && entry.pending === 0) {
        evictPooled(entry);
        evicted = true;
        break;
      }
    }
    if (!evicted) return; // everything busy/queued; allow temporary growth
  }
}

export const GLOBAL_HOOKS = [
  "on_tick",
  "on_alarm",
  "on_result_action",
  "on_window_event",
  "on_preview_event",
  "on_toast_action",
  "on_download_progress",
  "on_audio_event",
  "on_enter_query",
  "on_leave_query",
  "on_deep_link",
  "on_unload",
  "on_drag_out",
  "on_widget_snapshot",
  "on_widget_action",
  "on_mru_restore",
  "on_get_dynamic_setting",
  "on_submit",
  "on_ai_event",
  "on_http_event",
  "on_speech_event",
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

async function createEngine(): Promise<LuaEngine> {
  const engine = await FACTORY.createEngine({
    openStandardLibs: true,
    injectObjects: true,
  });
  try {
    engine.global.setMemoryMax?.(64 * 1024 * 1024);
  } catch {
    /* older wasmoon without the setter */
  }
  return engine;
}

/**
 * Per-invocation preparation: bind this call's host context, then re-run
 * the prelude so `wox.*` wrappers capture the fresh host functions and the
 * command registry (`__wox_commands`) resets. `__wox_persist` intentionally
 * survives prelude re-runs (see prelude.lua) — that is the pooling payoff.
 */
async function prepareEngine(
  engine: LuaEngine,
  state: RunState,
  registerHost: (engine: LuaEngine, host: HostContext) => void,
): Promise<EngineSetup["invoke"]> {
  registerHost(engine, state.host);
  await engine.doString(PRELUDE);
  return engine.global.get("__invoke") as EngineSetup["invoke"];
}

async function setup(
  state: RunState,
  registerHost: (engine: LuaEngine, host: HostContext) => void,
): Promise<EngineSetup> {
  const engine = await createEngine();
  const invoke = await prepareEngine(engine, state, registerHost);
  return { engine, invoke };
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
          } else if (
            typeof (plain as Record<string, unknown>).name === "string" ||
            (plain as Record<string, unknown>).library === true
          ) {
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
  if (state.poolKey) return callPooled(state, registerHost, target, args);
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

/**
 * Pooled invocation: serialize onto the script's long-lived engine, prepare
 * it with this call's host context, run chunk + target, keep the engine for
 * the next call. Any failure (timeout closes the engine mid-run; a Lua
 * error can leave globals half-mutated) evicts the entry so the next call
 * starts clean — warm state is a cache, never correctness state.
 */
async function callPooled(
  state: RunState,
  registerHost: (engine: LuaEngine, host: HostContext) => void,
  target: Target,
  args: unknown[],
): Promise<unknown> {
  const key = effectivePoolKey(state);
  let entry = ENGINE_POOL.get(key);
  if (!entry) {
    prunePool();
    const enginePromise = createEngine();
    // Avoid an unhandled rejection if creation ever fails before use.
    enginePromise.catch(() => undefined);
    entry = {
      key,
      enginePromise,
      queue: Promise.resolve(),
      busy: false,
      pending: 0,
      uses: 0,
    };
    ENGINE_POOL.set(key, entry);
  }
  const pooled: PooledEngine = entry;
  pooled.pending++;
  const task = pooled.queue.then(async () => {
    pooled.busy = true;
    // LRU touch: re-insert as most-recently-used.
    if (ENGINE_POOL.get(key) === pooled) {
      ENGINE_POOL.delete(key);
      ENGINE_POOL.set(key, pooled);
    }
    try {
      if (!pooled.engine) {
        pooled.engine = await pooled.enginePromise!;
        pooled.enginePromise = undefined;
      }
      if (pooled.uses >= POOL_MAX_USES) {
        closeEngineQuietly(pooled.engine);
        pooled.engine = await createEngine();
        pooled.uses = 0;
      }
      const engine = pooled.engine;
      const invoke = await prepareEngine(engine, state, registerHost);
      pooled.uses++;
      const run = (async () => {
        await runUserChunk(engine, state);
        return invoke(targetToLua(target), args);
      })();
      const result = await withTimeout(run, state.budgetMs, () => {
        closeEngineQuietly(engine);
      }, state.label);
      return toPlain(result);
    } catch (e) {
      evictPooled(pooled);
      throw new Error(`${state.label}: ${errorMessage(e)}`);
    } finally {
      pooled.busy = false;
      pooled.pending--;
    }
  });
  // Keep the chain alive for the next caller regardless of this outcome.
  pooled.queue = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}

/** Run a bare chunk and return its return value (used for snippet support). */
export async function callSnippet(
  state: RunState,
  registerHost: (engine: LuaEngine, host: HostContext) => void,
  args: unknown[],
): Promise<unknown> {
  return callInScript(state, registerHost, { kind: "snippet" }, args);
}
