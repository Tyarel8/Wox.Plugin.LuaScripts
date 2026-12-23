import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { Plugin } from "@wox-launcher/wox-plugin";
import {
  discover,
  emptyRegistry,
  findCommand,
  findGlobalCommand,
  scriptDirOf,
  type BudgetHook,
  type CommandMeta,
  type DiscoveredScript,
  type Registry,
} from "./discover";
import {
  RESTORE_SPEC_KEY,
  buildResponse,
  commandListing,
  decodeDataMap,
  doctorResults,
  dragFromSpec,
  drainLintWarnings,
  editScriptAction,
  emptyResult,
  errorResult,
  formFields,
  globalPrefixCompletions,
  helpResults,
  imageFromSpec,
  newScriptResult,
  openFolderNative,
  payloadsFromSpec,
  previewFromSpec,
  resultFromSpec,
  scopeQueryText,
  setupResults,
  tailsFromArray,
  truncate,
  widgetSnapshotFromSpec,
  type BuiltinDeps,
  type Invocation,
  type ResultDeps,
} from "./results";
import { getSettings, type PluginSettings } from "./settings";
import { registerTools, payloadToJson } from "./tools";
import { callInScript, callSnippet, type HostContext, type Mode, type Target } from "./vm";
import { initAlarms, registerHost, runtime, syncDeclarativeAlarms, unwrapAlarmPayload } from "./wox";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const BUILTINS = ["list", "help", "new", "edit", "run", "reload", "doctor", "open"];
const RESCAN_INTERVAL_MS = 2000;
const FALLBACK_PLUGIN_ID = "83303aa5-2241-4805-9fb2-beec03f5a76c";

function splitFirst(text: string): [string, string] {
  const trimmed = text.trimStart();
  const idx = trimmed.search(/\s/);
  if (idx < 0) return [trimmed, ""];
  return [trimmed.slice(0, idx), trimmed.slice(idx).trimStart()];
}

function wordsOf(text: string): string[] {
  return text.split(/\s+/).filter(Boolean);
}

function envToJson(env: unknown): Record<string, unknown> {
  const e = (env ?? {}) as Record<string, unknown>;
  const icon = (e.ActiveWindowIcon ?? {}) as Record<string, unknown>;
  return {
    active_window_title: e.ActiveWindowTitle ?? "",
    active_window_pid: e.ActiveWindowPid ?? 0,
    active_browser_url: e.ActiveBrowserUrl ?? "",
    active_window_icon: {
      type: String(icon.ImageType ?? "emoji").toLowerCase(),
      data: icon.ImageData ?? "",
    },
  };
}

class LuaScriptsPlugin implements Plugin {
  constructor() {
    // The Node host may invoke plugin methods as bare function references
    // (losing `this`); bind the Plugin interface methods up front.
    this.init = this.init.bind(this);
    this.query = this.query.bind(this);
    this.restoreQueryResult = this.restoreQueryResult.bind(this);
    this.getWidgetSnapshots = this.getWidgetSnapshots.bind(this);
    this.runWidgetAction = this.runWidgetAction.bind(this);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private api: Any = null;
  private pluginDir = "";
  private platform = "";
  private pluginId = FALLBACK_PLUGIN_ID;
  private registry: Registry = emptyRegistry();
  private dataDir = "";
  private cacheDir = "";
  private tickTimer: NodeJS.Timeout | null = null;
  /** Live query cancellation tokens, keyed by script+command. Starting a
   *  newer query cancels the previous token (wox.is_canceled()). */
  private queryTokens = new Map<string, { canceled: boolean }>();
  private querySeq = new Map<string, number>();
  /** Last completed query results per script+command, replayed when a
   *  debounced query is superseded mid-wait so the list does not blank
   *  out between keystrokes. */
  private lastQueryResults = new Map<string, unknown[]>();
  /** Lint warnings drained from result building, shown by `lua doctor`. */
  private lintWarnings: string[] = [];
  /** Runtime trigger keywords currently registered with Wox for
   *  `global = true` commands: keyword -> registration hash. Synced on
   *  every rescan (see syncDynamicTriggers). */
  private registeredTriggers = new Map<string, string>();
  /** Keywords whose registration failed for the current hash (owned by
   *  another plugin, invalid, host without the API): not retried until
   *  the registry/desired set changes. */
  private failedTriggers = new Map<string, string>();

  // -- settings / registry ----------------------------------------------------

  private async getCfg(ctx: unknown): Promise<PluginSettings> {
    return getSettings(this.api, ctx);
  }

  private async rescan(ctx: unknown, force = false): Promise<void> {
    const cfg = await this.getCfg(ctx);
    const stale = Date.now() - this.registry.scannedAtMs >= RESCAN_INTERVAL_MS;
    if (
      !force &&
      !stale &&
      this.registry.scriptsDir === cfg.scriptsDir &&
      this.registry.scannedAtMs > 0
    ) {
      return;
    }
    this.registry = await discover({
      api: this.api,
      ctx,
      settings: cfg,
      pluginDir: this.pluginDir,
      platform: this.platform,
      dataDir: this.dataDir,
      cacheDir: this.cacheDir,
      // A forced rescan (lua reload) re-registers every script instead of
      // reusing fingerprint-cached metadata, so specs whose fields are
      // computed from external state at load time (e.g. `hidden` when an
      // external app is missing) refresh too. The throttled auto-rescan
      // keeps the cache so unchanged scripts stay cheap.
      prev: force || this.registry.scannedAtMs <= 0 ? null : this.registry,
    });
    // Keep runtime trigger keywords for global commands in sync, so bare
    // `<command> …` queries arrive directed (non-global) and keep their
    // authored order instead of going through global scoring.
    await this.syncDynamicTriggers(ctx, cfg);
    // Keep spec-declared alarms registered (no-op until initAlarms ran).
    syncDeclarativeAlarms(
      this.registry.commands.flatMap((m) =>
        m.declarativeAlarms.map((a) => ({
          label: m.scriptLabel,
          command: m.name,
          name: a.name,
          periodMs: a.periodMs,
          delayMs: a.delayMs,
          data: a.data,
          hash: a.hash,
        })),
      ),
    );
  }

  /** Trigger keywords global commands want registered: command names and
   *  aliases, lowercased and deduped (first command wins, mirroring
   *  findGlobalCommand). Builtins, the meta `lua` trigger, hidden
   *  commands and whitespace names are skipped — core rejects those
   *  keywords anyway. Empty when global/dynamic triggers are disabled. */
  private desiredDynamicTriggers(cfg: PluginSettings): Map<string, string> {
    const desired = new Map<string, string>();
    if (!cfg.enableGlobal || !cfg.dynamicTriggers) return desired;
    for (const meta of this.registry.commands) {
      // match_exact launchers stay out: registering them would make core
      // surface them on partial prefixes (core knows nothing of the
      // exact-only rule) and attach generated "<trigger> <builtin>"
      // candidates. They dispatch on the exact first word via "*" as
      // before; with a single result, ordering protection is moot.
      if (!meta.global || !meta.hasOnQuery || meta.hidden || meta.match_exact) continue;
      for (const word of [meta.name, ...meta.aliases]) {
        const keyword = word.trim().toLowerCase();
        if (
          !keyword || keyword === "*" || keyword === "lua" ||
          BUILTINS.includes(keyword) || /\s/.test(keyword)
        ) {
          continue;
        }
        if (!desired.has(keyword)) {
          const icon = meta.icon as { type?: unknown; data?: unknown } | string | null;
          const iconKey = typeof icon === "string" ? icon
            : icon && typeof icon === "object" ? `${String(icon.type ?? "")}:${String(icon.data ?? "")}` : "";
          desired.set(keyword, `${meta.name}|${meta.description}|${iconKey}`);
        }
      }
    }
    return desired;
  }

  /** Register/unregister runtime trigger keywords to match the desired
   *  set (the websearch model: each engine/command is its own trigger).
   *  Best-effort: older hosts without the API, and keywords owned by
   *  another plugin, leave the command reachable via `lua <name>` and
   *  the "*" global path; failures surface once in `lua doctor`. */
  private async syncDynamicTriggers(ctx: unknown, cfg: PluginSettings): Promise<void> {
    if (typeof this.api?.RegisterTriggerKeyword !== "function") return;
    const desired = this.desiredDynamicTriggers(cfg);
    // Core persists runtime registrations across restarts, so a fresh
    // process starts with an empty in-memory map while core still holds
    // keywords from previous runs (including ones no longer desired,
    // e.g. match_exact commands excluded above). Compare against core's
    // effective list: seed already-registered keywords, and unregister
    // stale ones. Unregistering a keyword core only holds statically
    // (user-configured triggers) is a no-op in core, so this is safe.
    const effective = new Set<string>();
    if (typeof this.api.GetTriggerKeywords === "function") {
      try {
        const r = await this.api.GetTriggerKeywords(ctx, {});
        for (const k of (r?.TriggerKeywords ?? []) as string[]) {
          const keyword = String(k).trim().toLowerCase();
          if (keyword) effective.add(keyword);
        }
      } catch { /* fall back to the in-memory map only */ }
    }
    const stale = new Set<string>([...this.registeredTriggers.keys(), ...effective]);
    for (const keyword of stale) {
      if (desired.has(keyword) || keyword === "lua" || keyword === "*") continue;
      try {
        if (typeof this.api.UnregisterTriggerKeyword === "function") {
          await this.api.UnregisterTriggerKeyword(ctx, { Keyword: keyword });
        }
      } catch { /* best-effort: dispatch falls back gracefully */ }
      this.registeredTriggers.delete(keyword);
      this.failedTriggers.delete(keyword);
    }
    for (const [keyword, hash] of desired) {
      if (this.registeredTriggers.get(keyword) === hash) continue;
      if (this.failedTriggers.get(keyword) === hash) continue;
      let unregistered = false;
      try {
        // Persisted from a previous run: replace the stored registration
        // so current Description/Icon options take effect (core restores
        // options as-is, so skipping would keep stale metadata forever).
        if (effective.has(keyword) && typeof this.api.UnregisterTriggerKeyword === "function") {
          await this.api.UnregisterTriggerKeyword(ctx, { Keyword: keyword });
          unregistered = true;
        }
        const found = findGlobalCommand(this.registry, keyword);
        const icon = found ? imageFromSpec(found.meta.icon, scriptDirOf(found.script, this.dataDir)) : undefined;
        const r = await this.api.RegisterTriggerKeyword(ctx, {
          Keyword: keyword,
          Description: found?.meta.description || undefined,
          Icon: icon,
        });
        if (r && r.Success === false) {
          throw new Error("host refused registration (keyword owned by another plugin?)");
        }
        this.registeredTriggers.set(keyword, hash);
        this.failedTriggers.delete(keyword);
      } catch (e) {
        // If we already unregistered the persisted copy, allow the retry
        // on the next sync instead of suppressing it via failedTriggers.
        if (!unregistered) this.failedTriggers.set(keyword, hash);
        const msg =
          `dynamic trigger '${keyword}' could not be registered ` +
          `(${String(e)}); the command still works via 'lua ${keyword}' and global search`;
        if (!this.lintWarnings.includes(msg)) this.lintWarnings.push(msg);
        try {
          await this.api.Log(ctx, "Warning", `luascripts: ${msg}`);
        } catch { /* ignore */ }
      }
    }
  }

  private async ensureRegistry(ctx: unknown): Promise<PluginSettings> {
    const cfg = await this.getCfg(ctx);
    await this.rescan(ctx, false);
    return cfg;
  }

  private makeHost(
    ctx: unknown,
    mode: Mode,
    source: string,
    label: string,
    command: string,
    envJson: Record<string, unknown> | null,
    cancelToken?: { canceled: boolean },
    queryExtra?: { queryRaw?: unknown; queryJson?: Record<string, unknown> | null },
  ): HostContext {
    const script =
      this.registry.scripts.find((s) => s.stem === label) ??
      this.registry.scripts.find((s) => s.id === label);
    return {
      api: this.api,
      ctx,
      mode,
      requireSources: new Map(this.registry.scripts.map((s) => [s.stem, s.source])),
      label,
      source,
      command,
      envJson,
      pluginDir: this.pluginDir,
      platform: this.platform,
      dataDir: this.dataDir,
      cacheDir: this.cacheDir,
      scriptDir: script ? scriptDirOf(script, this.dataDir) : "",
      cancelToken,
      queryRaw: queryExtra?.queryRaw,
      queryJson: queryExtra?.queryJson ?? null,
    };
  }

  /** Start a query invocation: cancel the previous token for this
   *  command+script and return the fresh one (wox.is_canceled()). */
  private beginQueryToken(key: string): { canceled: boolean } {
    const prev = this.queryTokens.get(key);
    if (prev) prev.canceled = true;
    const token = { canceled: false };
    this.queryTokens.set(key, token);
    this.querySeq.set(key, (this.querySeq.get(key) ?? 0) + 1);
    return token;
  }

  private endQueryToken(key: string, token: { canceled: boolean }): void {
    if (this.queryTokens.get(key) === token) this.queryTokens.delete(key);
  }

  private drainLint(): void {
    for (const w of drainLintWarnings()) {
      if (!this.lintWarnings.includes(w)) this.lintWarnings.push(w);
    }
  }

  /**
   * Wall-clock budget for one invocation. Resolution order: the command's
   * per-hook budget (spec.budgets[hook]), then its spec-wide budget
   * (spec.timeout_ms/budget_ms), then the plugin-wide Max Script Time
   * setting floored at `minMs` (the historical per-hook minimums).
   */
  private budgetFor(
    cfg: PluginSettings,
    minMs = 0,
    meta?: CommandMeta | null,
    hook?: BudgetHook,
  ): number {
    const specific = hook ? meta?.budgets?.[hook] ?? 0 : 0;
    if (specific > 0) return specific;
    if (meta && meta.budgetMs > 0) return meta.budgetMs;
    return Math.max(cfg.maxExecMs, minMs);
  }

  /** Command meta by name (names are deduped registry-wide), preferring a script match. */
  private metaFor(command?: string | null, scriptId?: string | null): CommandMeta | null {
    if (!command) return null;
    return (
      this.registry.commands.find((c) => c.name === command && (!scriptId || c.scriptId === scriptId)) ??
      this.registry.commands.find((c) => c.name === command) ??
      null
    );
  }

  /** Pool key for a persist=true script (engine reuse; see vm.ts). */
  private scriptPoolKey(script: { id: string; fingerprint: string }): string {
    return `${script.id}|${script.fingerprint}`;
  }

  /**
   * Resolve the pool key for a hook-style invocation by script label/stem
   * (or id) + command. A specific command's `persist` flag wins; otherwise
   * any persist=true command in the script enables pooling (global hooks).
   */
  private resolvePoolKey(label: string, command: string): string | undefined {
    const script =
      this.registry.scripts.find((s) => s.stem === label) ??
      this.registry.scripts.find((s) => s.id === label);
    if (!script) return undefined;
    const metas = this.registry.commands.filter((c) => c.scriptId === script.id);
    if (command) {
      const meta = metas.find((c) => c.name === command);
      if (meta) return meta.persist ? this.scriptPoolKey(script) : undefined;
    }
    return metas.some((c) => c.persist) ? this.scriptPoolKey(script) : undefined;
  }

  // -- Lua invocation helpers ---------------------------------------------------

  private async callLua(
    ctx: unknown,
    mode: Mode,
    source: string,
    label: string,
    command: string,
    target: Target,
    args: unknown[],
    budgetMs: number,
    envJson: Record<string, unknown> | null = null,
    poolKey: string | null = null,
    cancelToken?: { canceled: boolean },
    queryExtra?: { queryRaw?: unknown; queryJson?: Record<string, unknown> | null },
  ): Promise<unknown> {
    const host = this.makeHost(ctx, mode, source, label, command, envJson, cancelToken, queryExtra);
    runtime.api = this.api;
    return callInScript(
      {
        mode,
        host,
        requireSources: host.requireSources,
        label,
        source,
        command,
        envJson,
        budgetMs,
        poolKey: poolKey ?? undefined,
      },
      (engine, h) => registerHost(engine, h),
      target,
      args,
    );
  }

  private async runHook(
    ctx: unknown,
    source: string,
    label: string,
    command: string,
    hook: string,
    args: unknown[],
  ): Promise<unknown> {
    if (!source || !hook) return null;
    const cfg = await this.getCfg(ctx);
    // wox.defer(fn, …) alarms arrive here on the live path (restart-path
    // alarms go through dispatchAlarm, which does the same routing): run
    // actions[fn] with a ctx table instead of treating it as on_alarm.
    if (hook === "on_alarm") {
      const alarmArg = args[0] as Record<string, unknown> | undefined;
      const alarmData = alarmArg?.data as Record<string, unknown> | undefined;
      const deferredFn = alarmData && typeof alarmData === "object" ? alarmData.__wox_deferred : undefined;
      if (typeof deferredFn === "string" && deferredFn && command) {
        const poolKey = this.resolvePoolKey(label, command);
        const deferredQueryId = String(
          (alarmArg as Record<string, unknown> | undefined)?.query_id ?? alarmData?.__wox_query_id ?? "",
        );
        const ctxTable = {
          data: (alarmData?.data ?? {}) as Record<string, unknown>,
          alarm: alarmArg ?? {},
          query: deferredQueryId ? { id: deferredQueryId } : {},
          command,
          action: deferredFn,
          label,
        };
        try {
          const out = await this.callLua(
            ctx, "action", source, label, command,
            { kind: "actionFn", command, field: deferredFn },
            [ctxTable],
            this.budgetFor(cfg, 2000, this.metaFor(command), "action"),
            null,
            poolKey ?? null,
            undefined,
            { queryJson: deferredQueryId ? { id: deferredQueryId } : null },
          );
          await this.applyEffects(ctx, out, command);
          return out ?? {};
        } catch (e) {
          try {
            await this.api.Log(ctx, "Warning", `luascripts: deferred '${deferredFn}' in ${label} failed: ${String(e)}`);
          } catch { /* ignore */ }
          return null;
        }
      }
    }
    const targets: Target[] = [];
    if (command) targets.push({ kind: "actionFn", command, field: hook });
    targets.push({ kind: "global", field: hook });
    if (command) targets.push({ kind: "commandField", command, field: hook });
    let lastErr = "";
    const poolKey = this.resolvePoolKey(label, command);
    for (const target of targets) {
      try {
        const budgetHook = (["query", "action", "tick", "alarm", "restore", "tool", "result_action", "widget", "lifecycle"].includes(hook)
          ? hook
          : undefined) as BudgetHook | undefined;
        return await this.callLua(ctx, "action", source, label, command, target, args, this.budgetFor(cfg, 2000, this.metaFor(command), budgetHook), null, poolKey ?? null);
      } catch (e) {
        lastErr = String(e);
      }
    }
    try {
      await this.api.Log(ctx, "Warning", `luascripts: hook '${hook}' in ${label} failed: ${lastErr}`);
    } catch { /* ignore */ }
    return null;
  }

  private async toast(ctx: unknown, msg: string): Promise<void> {
    try {
      await this.api.ShowToastMsg(ctx, { Message: msg });
    } catch { /* ignore */ }
  }

  private async applyEffects(ctx: unknown, value: unknown, currentCommand = ""): Promise<void> {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const o = value as Record<string, unknown>;
    if (typeof o.toast === "string" && o.toast) await this.toast(ctx, o.toast);
    if (typeof o.copy === "string") {
      try { await this.api.Copy(ctx, { type: "text", text: o.copy }); } catch { /* ignore */ }
    }
    if (typeof o.open_url === "string" && o.open_url) {
      await this.openUrlNative(o.open_url);
    }
    if (o.refresh === true) {
      try { await this.api.RefreshQuery(ctx, { PreserveSelectedIndex: true }); } catch { /* ignore */ }
    }
    if (typeof o.change_query === "string") {
      try {
        await this.api.ChangeQuery(ctx, { QueryType: "input", QueryText: o.change_query });
      } catch { /* ignore */ }
    } else if (o.change_query && typeof o.change_query === "object" && !Array.isArray(o.change_query)) {
      const cq = o.change_query as Record<string, unknown>;
      try {
        await this.api.ChangeQuery(ctx, {
          QueryType: "input",
          QueryText: scopeQueryText(cq, currentCommand),
          QueryRefinements: cq.refinements ?? undefined,
          ContextData: cq.context_data ?? undefined,
        });
      } catch { /* ignore */ }
    }
  }

  private async openUrlNative(url: string): Promise<boolean> {
    const { spawn } = await import("child_process");
    const platform = process.platform;
    const cmd = platform === "win32" ? "rundll32" : platform === "darwin" ? "open" : "xdg-open";
    const args = platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
    try {
      const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
      child.unref();
      return true;
    } catch {
      return false;
    }
  }

  private async applyBuiltin(ctx: unknown, builtin: Record<string, unknown>): Promise<void> {
    if (typeof builtin.copy === "string") {
      try { await this.api.Copy(ctx, { type: "text", text: builtin.copy }); } catch { /* ignore */ }
      if (typeof builtin.toast === "string" && builtin.toast) await this.toast(ctx, builtin.toast);
    }
    if (typeof builtin.open_url === "string" && builtin.open_url) {
      await this.openUrlNative(builtin.open_url);
    }
    if (typeof builtin.change_query === "string") {
      try {
        await this.api.ChangeQuery(ctx, {
          QueryType: "input",
          QueryText: builtin.change_query,
          QueryRefinements: builtin.refinements ?? undefined,
          ContextData: builtin.context_data ?? undefined,
        });
      } catch { /* ignore */ }
    }
    if (builtin.refresh === true) {
      try {
        await this.api.RefreshQuery(ctx, {
          PreserveSelectedIndex: builtin.preserve !== false,
        });
      } catch { /* ignore */ }
    }
    if (typeof builtin.toast === "string" && builtin.toast) await this.toast(ctx, builtin.toast);
    if (builtin.hide === true) {
      try { await this.api.HideApp(ctx); } catch { /* ignore */ }
    }
  }

  private async invokePayload(ctx: unknown, payload: Record<string, unknown>): Promise<void> {
    if (payload.builtin && typeof payload.builtin === "object") {
      await this.applyBuiltin(ctx, payload.builtin as Record<string, unknown>);
    }
    const actionName = typeof payload.action === "string" ? payload.action : "";
    if (!actionName) return;
    const source = typeof payload.source === "string" ? payload.source : "";
    const label = typeof payload.label === "string" ? payload.label : "script";
    const command = typeof payload.command === "string" ? payload.command : "";
    if (!source) {
      await this.toast(ctx, "LuaScripts: script source unavailable");
      return;
    }
    const ctxTable = {
      // Undo the string-map wire encoding so Lua sees authored types
      // (numbers/booleans/tables stay themselves; plain strings unchanged).
      data: decodeDataMap(payload.data ?? {}),
      form: payload.form ?? {},
      query: payload.query ?? {},
      result: payload.result ?? {},
      env: payload.env ?? {},
      command,
      action: actionName,
      label,
    };
    const cfg = await this.getCfg(ctx);
    const envJson = (payload.env as Record<string, unknown> | undefined) ?? null;
    const poolKey =
      typeof payload.pool_key === "string" && payload.pool_key
        ? payload.pool_key
        : this.resolvePoolKey(label, command);
    try {
      const out = await this.callLua(
        ctx, "action", source, label, command,
        { kind: "actionFn", command, field: actionName },
        [ctxTable],
        this.budgetFor(cfg, 2000, this.metaFor(command, String(payload.script_id ?? "") || null), "action"),
        envJson,
        poolKey ?? null,
        undefined,
        {
          queryJson:
            payload.query && typeof payload.query === "object" && !Array.isArray(payload.query)
              ? (payload.query as Record<string, unknown>)
              : null,
        },
      );
      await this.applyEffects(ctx, out, command);
    } catch (err) {
      const fallback = await this.runHook(ctx, source, label, command, actionName, [ctxTable]);
      if (fallback !== null && fallback !== undefined) {
        await this.applyEffects(ctx, fallback, command);
      } else {
        try {
          await this.api.Log(ctx, "Error", `luascripts: action '${actionName}' in ${label} failed: ${String(err)}`);
        } catch { /* ignore */ }
        await this.toast(ctx, `Lua error in ${label}: ${truncate(String(err), 180)}`);
      }
    }
  }

  private resultDeps(): ResultDeps {
    return {
      invokePayload: (ctx, payload) => this.invokePayload(ctx, payload),
      runHook: (ctx, source, label, command, hook, args) =>
        this.runHook(ctx, source, label, command, hook, args),
    };
  }

  /** Invocation for host-side result building (PushResults/update_result):
   *  the running script's identity, boost matching a live query. */
  private invocationForHost(host: HostContext): Invocation {
    const script =
      this.registry.scripts.find((s) => s.stem === host.label) ??
      this.registry.scripts.find((s) => s.id === host.label);
    const meta = this.metaFor(host.command, script?.id);
    return {
      source: host.source,
      label: host.label,
      scriptId: script?.id ?? "",
      scriptDir: host.scriptDir,
      command: host.command,
      queryJson: (host.queryJson ?? {}) as Record<string, unknown>,
      envJson: (host.envJson ?? {}) as Record<string, unknown>,
      boostScore: 1_000_000,
      poolKey: script && meta?.persist ? this.scriptPoolKey(script) : undefined,
      registeredTriggers: new Set(this.registeredTriggers.keys()),
    };
  }

  /** Minimal SDK Query rebuilt from queryJson when no raw Query is at hand
   *  (actions/deferred handlers): PushResults correlates by Id. */
  private synthesizeQuery(queryJson: Record<string, unknown> | null | undefined): Any {
    const q = queryJson ?? {};
    const env = (q.env ?? {}) as Record<string, unknown>;
    const refs: Record<string, string> = {};
    const rawRefs = (q.refinements ?? {}) as Record<string, unknown>;
    for (const [k, v] of Object.entries(rawRefs)) {
      refs[k] = Array.isArray(v) ? v.map(String).join(",") : String(v ?? "");
    }
    return {
      Id: String(q.id ?? ""),
      SessionId: String(q.session_id ?? ""),
      Type: String(q.type ?? "input"),
      RawQuery: String(q.raw_query ?? ""),
      TriggerKeyword: String(q.trigger_keyword ?? ""),
      Command: String(q.command ?? ""),
      Search: String(q.search ?? ""),
      Selection: { Type: "text", Text: "", FilePaths: [] },
      Env: {
        ActiveWindowTitle: String(env.active_window_title ?? ""),
        ActiveWindowPid: Number(env.active_window_pid ?? 0),
        ActiveWindowIcon: { ImageType: "emoji", ImageData: "" },
        ActiveBrowserUrl: String(env.active_browser_url ?? ""),
      },
      Refinements: refs,
      ContextData: q.context_data ?? {},
    };
  }

  /** wox.push_results: stream result specs into the running query. */
  private async pushResults(host: HostContext, specs: unknown): Promise<boolean> {
    if (typeof this.api?.PushResults !== "function") return false;
    const inv = this.invocationForHost(host);
    const response = buildResponse(this.resultDeps(), inv, specs);
    this.drainLint();
    const rawQuery = host.queryRaw ?? this.synthesizeQuery(host.queryJson);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r: any = await this.api.PushResults(host.ctx, rawQuery, response.Results ?? []);
    this.drainLint();
    return !(r === false || r?.Success === false);
  }

  /** wox.update_result with full spec conversion (icon/preview/tails/
   *  payloads/drag/actions), replacing the legacy raw-field passthrough. */
  private async updateResultFromSpec(host: HostContext, opts: Record<string, unknown>): Promise<boolean> {
    if (typeof this.api?.UpdateResult !== "function") return false;
    const inv = this.invocationForHost(host);
    const updatable: Any = { Id: String(opts.id ?? "") };
    if (opts.title !== undefined) updatable.Title = String(opts.title ?? "");
    const subtitle = opts.subtitle ?? opts.sub_title;
    if (subtitle !== undefined) updatable.SubTitle = String(subtitle ?? "");
    if (opts.icon !== undefined) updatable.Icon = imageFromSpec(opts.icon, inv.scriptDir);
    if (opts.preview !== undefined) updatable.Preview = previewFromSpec(opts.preview, inv.scriptDir);
    if (opts.tails !== undefined) updatable.Tails = tailsFromArray(opts.tails, inv.scriptDir);
    const payloads = payloadsFromSpec(opts.payloads);
    if (payloads) updatable.Payloads = payloads;
    const drag = dragFromSpec(opts.drag ?? opts.drag_data);
    if (drag) updatable.DragData = drag;
    if (Array.isArray(opts.actions)) {
      const dummy = resultFromSpec(
        this.resultDeps(), inv,
        { title: String(opts.title ?? "update"), data: opts.data, actions: opts.actions },
        0,
      );
      if (dummy) updatable.Actions = dummy.Actions;
    }
    const accepted = await this.api.UpdateResult(host.ctx, updatable);
    this.drainLint();
    return accepted !== false;
  }

  private builtinDeps(ctx: unknown): BuiltinDeps {
    void ctx;
    return {
      ...this.resultDeps(),
      api: this.api,
      dataDir: this.dataDir,
      pluginDir: this.pluginDir,
      onSaved: async () => {
        this.registry = { ...this.registry, scannedAtMs: 0 };
      },
    };
  }

  // -- querying -------------------------------------------------------------------

  private queryTables(
    query: Any,
    commandWord: string,
    argsStr: string,
    fullInput: string,
    trigger: string,
): { queryJson: Record<string, unknown>; envJson: Record<string, unknown> } {
    const envJson = envToJson(query.Env);
    // Normalize refinements to string arrays so q.refinements[id] is always
    // an array (or absent) regardless of the host's wire shape.
    const rawRefs = (query.Refinements ?? {}) as Record<string, unknown>;
    const refinements: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(rawRefs)) {
      refinements[k] = Array.isArray(v) ? v.map(String) : v == null ? [] : [String(v)];
    }
    const queryJson: Record<string, unknown> = {
      id: query.Id ?? "",
      session_id: query.SessionId ?? "",
      type: query.Type ?? "input",
      query_type: query.Type ?? "input",
      raw_query: query.RawQuery ?? "",
      trigger_keyword: trigger,
      command: commandWord,
      search: argsStr,
      query_text: argsStr,
      input: fullInput,
      args: wordsOf(argsStr),
      refinements,
      context_data: query.ContextData ?? {},
      selection: {
        type: query.Selection?.Type ?? "",
        text: query.Selection?.Text ?? "",
        file_paths: query.Selection?.FilePaths ?? [],
      },
      env: envJson,
    };
    return { queryJson, envJson };
  }

  private async runCommand(
    ctx: unknown,
    cfg: PluginSettings,
    query: Any,
    commandWord: string,
    argsStr: string,
    fullInput: string,
    trigger: string,
    meta: CommandMeta,
    script: { source: string; stem: string; id: string; fingerprint: string; path: string },
  ): Promise<Any> {
    const { queryJson, envJson } = this.queryTables(query, commandWord, argsStr, fullInput, trigger);
    const tokenKey = `${script.id}|${meta.name}`;
    const token = this.beginQueryToken(tokenKey);
    if (meta.debounceMs > 0) {
      const mySeq = this.querySeq.get(tokenKey) ?? 0;
      await new Promise((r) => setTimeout(r, meta.debounceMs));
      if (token.canceled || (this.querySeq.get(tokenKey) ?? 0) !== mySeq) {
        // Superseded while debouncing: replay the last completed results
        // (if any) instead of blanking the list; the newer query wins.
        this.endQueryToken(tokenKey, token);
        return { Results: this.lastQueryResults.get(tokenKey) ?? [] };
      }
    }
    const poolKey = meta.persist ? this.scriptPoolKey(script) : undefined;
    const inv: Invocation = {
      source: script.source,
      label: script.stem,
      scriptId: script.id,
      scriptDir: scriptDirOf(script, this.dataDir),
      command: meta.name,
      queryJson,
      envJson,
      boostScore: 1_000_000,
      poolKey,
      registeredTriggers: new Set(this.registeredTriggers.keys()),
    };
    try {
      const out = await this.callLua(
        ctx, "query", script.source, script.stem, meta.name,
        { kind: "commandField", command: meta.name, field: "on_query", attachQueryMt: true },
        [queryJson],
        this.budgetFor(cfg, 0, meta, "query"),
        envJson,
        poolKey ?? null,
        token,
        { queryRaw: query, queryJson },
      );
      const response = buildResponse(this.resultDeps(), inv, out);
      this.lastQueryResults.set(tokenKey, response.Results ?? []);
      this.drainLint();
      return response;
    } catch (e) {
      return { Results: [errorResult(`Lua error in ${script.stem}.lua`, String(e), this.api, ctx)] };
    } finally {
      this.endQueryToken(tokenKey, token);
    }
  }

  private async runSnippet(
    ctx: unknown,
    cfg: PluginSettings,
    query: Any,
    code: string,
  ): Promise<Any> {
    const { queryJson, envJson } = this.queryTables(query, "run", code, code, "lua");
    const inv: Invocation = {
      source: code,
      label: "snippet",
      scriptId: "",
      command: "run",
      queryJson,
      envJson,
      boostScore: 0,
    };
    const token = this.beginQueryToken("snippet|run");
    try {
      const host = this.makeHost(ctx, "query", code, "snippet", "run", envJson, token, { queryRaw: query, queryJson });
      runtime.api = this.api;
      const out = await callSnippet(
        {
          mode: "query",
          host,
          requireSources: host.requireSources,
          label: "snippet",
          source: code,
          command: "run",
          envJson,
          budgetMs: this.budgetFor(cfg),
          cancelToken: token,
        },
        (engine, h) => registerHost(engine, h),
        [queryJson],
      );
      const response = buildResponse(this.resultDeps(), inv, out);
      this.drainLint();
      return response;
    } catch (e) {
      return { Results: [errorResult("Lua snippet error", String(e), this.api, ctx)] };
    } finally {
      this.endQueryToken("snippet|run", token);
    }
  }

  private async builtin(
    ctx: unknown,
    cfg: PluginSettings,
    query: Any,
    name: string,
    rest: string,
  ): Promise<Any> {
    const deps = this.builtinDeps(ctx);
    switch (name) {
      case "list":
        return { Results: commandListing(deps, cfg, this.registry, wordsOf(rest)) };
      case "help":
        return { Results: helpResults(deps) };
      case "doctor":
        return {
          Results: doctorResults(deps, cfg, this.registry, this.platform, this.pluginDir, this.lintWarnings),
        };
      case "new": {
        const initial = rest.trim() ? splitFirst(rest)[0] : "mycommand";
        return { Results: [newScriptResult(deps, initial)] };
      }
      case "edit": {
        const target = splitFirst(rest)[0];
        const byStem = this.registry.scripts.find(
          (s) => s.stem === target.replace(/\.lua$/i, ""),
        );
        const found = byStem ?? findCommand(this.registry, target)?.script;
        if (!found) {
          return { Results: commandListing(deps, cfg, this.registry, wordsOf(rest)) };
        }
        if (found.id.startsWith("data:")) {
          const edit = editScriptAction(deps, found);
          return {
            Results: [
              {
                Title: `Edit ${found.stem}.lua`,
                SubTitle: "Opens the in-Wox editor form",
                Icon: { ImageType: "emoji", ImageData: "🌙" },
                Actions: [{ ...edit, IsDefault: true }],
              },
            ],
          };
        }
        const dir = cfg.scriptsDir;
        return {
          Results: [
            {
              Title: `${found.stem}.lua is read-only here`,
              SubTitle: `Edit it in your editor: ${found.path}`,
              Icon: { ImageType: "emoji", ImageData: "📁" },
              Actions: [
                {
                  Id: "open_folder",
                  Type: "execute",
                  Name: "Open scripts folder",
                  IsDefault: true,
                  Action: async () => { openFolderNative(dir); },
                },
              ],
            },
          ],
        };
      }
      case "run": {
        const code = rest.trim();
        if (!code) {
          return {
            Results: [
              emptyResult("Type Lua code after `run`", 'lua run return { { title = "hi" } }', "🌙"),
            ],
          };
        }
        return this.runSnippet(ctx, cfg, query, code);
      }
      case "reload": {
        // Preview only: the forced rescan runs from the default action on
        // Enter (a result with no Actions gets Wox's implicit Pin instead).
        // The usual throttled auto-rescan in ensureRegistry still applies.
        return {
          Results: [
            {
              Title: "Reload Lua scripts",
              SubTitle: "Press Enter to rescan script files now",
              Icon: { ImageType: "emoji", ImageData: "🔄" },
              Preview: {
                PreviewType: "markdown",
                PreviewData:
                  `# Reload Lua scripts\n\nRescans the Wox data folder and the configured scripts folder, then shows the updated \`lua list\`.\n\nCurrently loaded: ${this.registry.scripts.length} script(s), ${this.registry.commands.length} command(s), ${this.registry.errors.length} error(s).\n\nScripts also reload automatically when files change (2 s throttle); this forces it immediately.`,
              },
              Actions: [
                {
                  Id: "reload_scripts",
                  Type: "execute",
                  Name: "Reload scripts",
                  IsDefault: true,
                  PreventHideAfterAction: true,
                  Action: async (actionCtx: unknown) => {
                    await this.rescan(actionCtx, true);
                    await this.toast(
                      actionCtx,
                      `Reloaded: ${this.registry.scripts.length} script(s), ${this.registry.commands.length} command(s), ${this.registry.errors.length} error(s)`,
                    );
                    try {
                      await this.api.ChangeQuery(actionCtx, {
                        QueryType: "input",
                        QueryText: "lua list",
                      });
                    } catch { /* ignore */ }
                  },
                },
              ],
            },
          ],
        };
      }
      case "open": {
        if (!cfg.scriptsDir) {
          return {
            Results: [
              emptyResult(
                "No scripts folder configured",
                "Set *Scripts folder* in the plugin settings to a folder of .lua files",
                "📁",
              ),
            ],
          };
        }
        const dir = cfg.scriptsDir;
        return {
          Results: [
            {
              Title: "Open scripts folder",
              SubTitle: dir,
              Icon: { ImageType: "emoji", ImageData: "📁" },
              Actions: [
                {
                  Id: "open_scripts_folder",
                  Type: "execute",
                  Name: "Open scripts folder",
                  IsDefault: true,
                  Action: async () => {
                    openFolderNative(dir);
                  },
                },
              ],
            },
          ],
        };
      }
      default:
        return { Results: commandListing(deps, cfg, this.registry, wordsOf(rest)) };
    }
  }

  // -- Plugin interface -----------------------------------------------------------

  async init(ctx: unknown, params: Any): Promise<void> {
    this.api = params.API;
    this.pluginDir = params.PluginDirectory ?? "";
    this.platform =
      process.platform === "win32" ? "windows" : process.platform === "darwin" ? "darwin" : "linux";
    try {
      const manifest = JSON.parse(
        fs.readFileSync(path.join(this.pluginDir, "plugin.json"), "utf-8"),
      ) as { Id?: string };
      if (manifest.Id) this.pluginId = manifest.Id;
    } catch { /* keep fallback id */ }
    this.dataDir = path.join(
      os.homedir(), ".wox", "wox-user", "plugin-data", this.pluginId,
    );
    try {
      this.cacheDir = (await this.api.GetCacheFolder(ctx)) || path.join(this.dataDir, "cache");
    } catch {
      this.cacheDir = path.join(os.homedir(), ".wox", "cache", "plugins", this.pluginId);
    }
    runtime.api = this.api;
    runtime.pluginDir = this.pluginDir;
    runtime.platform = this.platform;
    runtime.dataDir = this.dataDir;
    runtime.cacheDir = this.cacheDir;
    runtime.runHook = (source, label, command, hook, args, hctx) =>
      this.runHook(hctx, source, label, command, hook, args);
    runtime.pushResultsImpl = async (host, specs) => this.pushResults(host, specs);
    runtime.updateResultImpl = async (host, opts) => this.updateResultFromSpec(host, opts);

    initAlarms((alarm) => {
      void this.dispatchAlarm(ctx, alarm);
    });

    await this.rescan(ctx, true);
    try {
      await this.api.Log(
        ctx,
        "Info",
        `luascripts initialized: ${this.registry.scripts.length} script(s), ${this.registry.commands.length} command(s), ${this.registry.errors.length} error(s)`,
      );
    } catch { /* ignore */ }

    await registerTools(this.api, ctx, {
      listCommands: (q) => {
        const needle = q.toLowerCase();
        return this.registry.commands
          .filter(
            (c) =>
              !needle ||
              c.name.toLowerCase().includes(needle) ||
              c.aliases.some((a) => a.toLowerCase().includes(needle)) ||
              c.description.toLowerCase().includes(needle),
          )
          .map((c) => ({
            name: c.name,
            aliases: c.aliases,
            description: c.description,
            global: c.global,
            persist: c.persist,
            script: c.scriptLabel,
            has_on_tool: c.hasOnTool,
          }));
      },
      runCommandTool: async (command, input) => {
        await this.ensureRegistry(ctx);
        const found = findCommand(this.registry, command);
        if (!found) throw new Error(`COMMAND_NOT_FOUND: no Lua command named '${command}'`);
        if (!found.meta.hasOnTool) {
          throw new Error(`NO_TOOL_HOOK: command '${command}' does not define on_tool(input)`);
        }
        const cfg = await this.getCfg(ctx);
        return this.callLua(
          ctx, "tool", found.script.source, found.meta.scriptLabel, found.meta.name,
          { kind: "commandField", command: found.meta.name, field: "on_tool" },
          [input],
          this.budgetFor(cfg, 30_000, found.meta, "tool"),
          null,
          found.meta.persist ? this.scriptPoolKey(found.script) : null,
        );
      },
      runSnippetTool: async (code, input) => {
        const cfg = await this.getCfg(ctx);
        if (!cfg.allowSnippetTool) throw new Error("SNIPPET_DISABLED: snippet tool is disabled in settings");
        await this.ensureRegistry(ctx);
        const host = this.makeHost(ctx, "tool", code, "snippet", "", null);
        runtime.api = this.api;
        return callSnippet(
          {
            mode: "tool",
            host,
            requireSources: host.requireSources,
            label: "snippet",
            source: code,
            command: "",
            envJson: null,
            budgetMs: 30_000,
          },
          (engine, h) => registerHost(engine, h),
          [input],
        );
      },
    });

    // Cross-plugin result action (form: choose script + args).
    try {
      if (typeof this.api.RegisterResultAction === "function") {
        await this.api.RegisterResultAction(ctx, {
          Action: {
            Id: "lua_result_action",
            Type: "form",
            Name: "Run Lua script…",
            SearchAliases: ["lua"],
            Icon: { ImageType: "emoji", ImageData: "🌙" },
            PreventHideAfterAction: true,
            Matcher: { Types: ["text", "url", "file", "directory", "files", "image"] },
            Form: [
              { Type: "textbox", Value: { Key: "script", Label: "Script command", DefaultValue: "", MaxLines: 1 } },
              { Type: "textbox", Value: { Key: "args", Label: "Args", DefaultValue: "", MaxLines: 1 } },
            ],
          },
          OnSubmit: async (actx: unknown, subject: Any) => {
            await this.handleResultFormAction(actx, subject);
          },
        });
      }
    } catch { /* best-effort */ }

    try {
      await this.api.OnSettingChanged(ctx, () => {
        this.registry = { ...this.registry, scannedAtMs: 0 };
      });
    } catch { /* ignore */ }

    await this.registerLifecycle(ctx);

    this.tickTimer = setInterval(() => {
      void this.runTick(ctx);
    }, 60_000);
    this.tickTimer.unref?.();
  }

  private async runTick(ctx: unknown): Promise<void> {
    try {
      const cfg = await this.getCfg(ctx);
      if (!cfg.enableTick) return;
      await this.rescan(ctx, false);
      for (const script of this.registry.scripts) {
        const hooks = this.registry.globalHooks.get(script.stem) ?? [];
        if (hooks.includes("on_tick")) {
          await this.callLua(ctx, "scheduled", script.source, script.stem, "",
            { kind: "global", field: "on_tick" }, [], this.budgetFor(cfg, 10_000, null, "tick"),
            null, this.resolvePoolKey(script.stem, "") ?? null)
            .catch(() => undefined);
          continue;
        }
        for (const meta of this.registry.commands.filter(
          (c) => c.scriptId === script.id && c.hasOnTick,
        )) {
          await this.callLua(ctx, "scheduled", script.source, script.stem, meta.name,
            { kind: "commandField", command: meta.name, field: "on_tick" }, [], this.budgetFor(cfg, 10_000, meta, "tick"),
            null, meta.persist ? this.scriptPoolKey(script) : null)
            .catch(() => undefined);
        }
      }
    } catch { /* tick errors are swallowed */ }
  }

  private async dispatchAlarm(
    ctx: unknown,
    alarm: { name: string; scheduled_at: number; period_ms: number; data: string; missed: boolean },
  ): Promise<void> {
    let parsed: Any = {};
    try { parsed = JSON.parse(alarm.data); } catch { /* ignore */ }
    const label = String(parsed.script ?? "");
    const command = String(parsed.command ?? "");
    const script =
      this.registry.scripts.find((s) => s.stem === label) ??
      this.registry.scripts.find((s) => s.id === label);
    if (!script) return;
    const cfg = await this.getCfg(ctx);
    const alarmJson = {
      name: String(parsed.alarm_name ?? alarm.name),
      scheduled_at: alarm.scheduled_at,
      period_ms: alarm.period_ms,
      // Same normalization as the same-process path in wox.ts: a.data is
      // the payload passed to wox.alarm.create, never the routing envelope.
      data: unwrapAlarmPayload(alarm.data),
      missed: alarm.missed,
      script: label,
      command,
    };
    // wox.defer(fn, delay, data): route to actions[fn] with a ctx table
    // instead of on_alarm, so scripts can finish work after returning
    // results (then call wox.update_result / wox.refresh_query).
    const payloadObj = alarmJson.data as Record<string, unknown> | null;
    const deferredFn = payloadObj && typeof payloadObj === "object" && !Array.isArray(payloadObj)
      ? payloadObj.__wox_deferred
      : undefined;
    if (typeof deferredFn === "string" && deferredFn) {
      const ctxTable = {
        data: (payloadObj?.data ?? {}) as Record<string, unknown>,
        alarm: alarmJson,
        query: parsed.query_id ? { id: String(parsed.query_id) } : {},
        command,
        action: deferredFn,
        label,
      };
      const out = await this.runHook(ctx, script.source, script.stem, command, deferredFn, [ctxTable]);
      if (out !== null && out !== undefined) await this.applyEffects(ctx, out, command);
      return;
    }
    const targets: Target[] = command
      ? [
          { kind: "commandField", command, field: "on_alarm" },
          { kind: "global", field: "on_alarm" },
        ]
      : [{ kind: "global", field: "on_alarm" }];
    const poolKey = this.resolvePoolKey(script.stem, command);
    for (const target of targets) {
      try {
        await this.callLua(ctx, "alarm", script.source, script.stem, command, target, [alarmJson], this.budgetFor(cfg, 0, this.metaFor(command, script.id), "alarm"), null, poolKey ?? null);
        break;
      } catch { /* try next */ }
    }
  }

  private async handleResultFormAction(ctx: unknown, subject: Any): Promise<void> {
    await this.ensureRegistry(ctx);
    const payload = payloadToJson(subject);
    const values: Record<string, string> = subject?.Values ?? {};
    const scriptName = String(values.script ?? "").trim();
    const formJson = values;

    const candidates: Array<{ source: string; label: string; command: string }> = [];
    if (!scriptName) {
      for (const meta of this.registry.commands) {
        const script = this.registry.scripts.find((s) => s.id === meta.scriptId);
        if (script) candidates.push({ source: script.source, label: meta.scriptLabel, command: meta.name });
      }
      for (const script of this.registry.scripts) {
        if ((this.registry.globalHooks.get(script.stem) ?? []).includes("on_result_action")) {
          candidates.push({ source: script.source, label: script.stem, command: "" });
        }
      }
    } else {
      const found = findCommand(this.registry, scriptName);
      if (found) {
        candidates.push({ source: found.script.source, label: found.meta.scriptLabel, command: found.meta.name });
      } else {
        const script = this.registry.scripts.find(
          (s) => s.stem === scriptName.replace(/\.lua$/i, ""),
        );
        if (script) candidates.push({ source: script.source, label: script.stem, command: "" });
      }
    }
    if (!candidates.length) {
      await this.toast(ctx, `LuaScripts: no script named '${values.script ?? ""}' found`);
      return;
    }
    const cfg = await this.getCfg(ctx);
    let lastErr = "";
    for (const cand of candidates) {
      const targets: Target[] = cand.command
        ? [
            { kind: "commandField", command: cand.command, field: "on_result_action" },
            { kind: "global", field: "on_result_action" },
          ]
        : [{ kind: "global", field: "on_result_action" }];
      for (const target of targets) {
        try {
          const out = await this.callLua(
            ctx, "resultAction", cand.source, cand.label, cand.command, target,
            [payload, formJson],
            this.budgetFor(cfg, 30_000, this.metaFor(cand.command), "result_action"),
            null,
            this.resolvePoolKey(cand.label, cand.command) ?? null,
          );
          await this.applyEffects(ctx, out);
          return;
        } catch (e) {
          lastErr = String(e);
        }
      }
    }
    await this.toast(ctx, `LuaScripts: on_result_action failed${lastErr ? `: ${lastErr}` : ""}`);
  }

  // -- lifecycle broadcasts + widgets -------------------------------------------

  private hookFlag(meta: CommandMeta, hook: string): boolean {
    return meta.hookNames.includes(hook) || meta.actionNames.includes(hook);
  }

  /** Invoke a plugin-level lifecycle hook wherever scripts define it:
   *  top-level globals on every script, plus the named field/action on
   *  every command that declares it. Errors are swallowed (best-effort). */
  private async broadcastHook(ctx: unknown, hook: string, args: unknown[]): Promise<void> {
    const cfg = await this.ensureRegistry(ctx);
    for (const script of this.registry.scripts) {
      if ((this.registry.globalHooks.get(script.stem) ?? []).includes(hook)) {
        try {
          await this.callLua(
            ctx, "lifecycle", script.source, script.stem, "",
            { kind: "global", field: hook }, args,
            this.budgetFor(cfg, 2000, null, "lifecycle"), null,
            this.resolvePoolKey(script.stem, "") ?? null,
          );
        } catch { /* best-effort */ }
      }
    }
    for (const meta of this.registry.commands) {
      if (!this.hookFlag(meta, hook)) continue;
      const script = this.registry.scripts.find((s) => s.id === meta.scriptId);
      if (!script) continue;
      try {
        await this.callLua(
          ctx, "lifecycle", script.source, script.stem, meta.name,
          { kind: "commandField", command: meta.name, field: hook }, args,
          this.budgetFor(cfg, 2000, meta, "lifecycle"), null,
          meta.persist ? this.scriptPoolKey(script) : null,
        );
      } catch { /* best-effort */ }
    }
    this.drainLint();
  }

  private async registerLifecycle(ctx: unknown): Promise<void> {
    const reg = async (name: string, fn: Any) => {
      try {
        if (typeof this.api?.[name] === "function") await this.api[name](ctx, fn);
      } catch { /* best-effort */ }
    };
    await reg("OnEnterPluginQuery", async (c: unknown) => { await this.broadcastHook(c, "on_enter_query", [{}]); });
    await reg("OnLeavePluginQuery", async (c: unknown) => { await this.broadcastHook(c, "on_leave_query", [{}]); });
    await reg("OnDeepLink", async (c: unknown, args: Any) => { await this.broadcastHook(c, "on_deep_link", [args ?? {}]); });
    await reg("OnUnload", async (c: unknown) => {
      await this.broadcastHook(c, "on_unload", [{}]);
      if (this.tickTimer) clearInterval(this.tickTimer);
    });
    // OnDragOut takes an option object with the callback (SDK shape).
    try {
      if (typeof this.api?.OnDragOut === "function") {
        await this.api.OnDragOut(ctx, {
          Callback: async (c: unknown, ev: Any) => { await this.routeDragOut(c, ev); },
        });
      }
    } catch { /* best-effort */ }
    await reg("OnMRURestore", async (c: unknown, mru: Any) => this.routeMruRestore(c, mru));
    await reg("OnGetDynamicSetting", async (c: unknown, key: unknown) => this.routeDynamicSetting(c, String(key ?? "")));
  }

  private async routeDragOut(ctx: unknown, ev: Any): Promise<void> {
    const evJson = {
      result_id: String(ev?.ResultId ?? ""),
      files: (ev?.Files ?? []) as string[],
      status: String(ev?.Status ?? ""),
    };
    await this.ensureRegistry(ctx);
    // LuaScripts result ids look like `lua:<label>:<command>:<idx>`: route
    // to the owning command when they parse, broadcast otherwise.
    const m = /^lua:([^:]+):([^:]+):/.exec(evJson.result_id);
    if (m) {
      const script = this.registry.scripts.find((s) => s.stem === m[1]);
      const meta = script
        ? this.registry.commands.find((c) => c.name === m[2] && c.scriptId === script.id)
        : undefined;
      if (script && meta && this.hookFlag(meta, "on_drag_out")) {
        const cfg = await this.getCfg(ctx);
        try {
          await this.callLua(
            ctx, "lifecycle", script.source, script.stem, meta.name,
            { kind: "commandField", command: meta.name, field: "on_drag_out" }, [evJson],
            this.budgetFor(cfg, 2000, meta, "lifecycle"), null,
            meta.persist ? this.scriptPoolKey(script) : null,
          );
        } catch { /* best-effort */ }
        return;
      }
    }
    await this.broadcastHook(ctx, "on_drag_out", [evJson]);
  }

  /** Deprecated SDK MRU callback bridged to on_mru_restore scripts (the
   *  modern path is restoreQueryResult above, which stays primary). */
  private async routeMruRestore(ctx: unknown, mru: Any): Promise<Any | null> {
    const cfg = await this.ensureRegistry(ctx);
    const icon = (mru?.Icon ?? {}) as Record<string, unknown>;
    const req = {
      plugin_id: String(mru?.PluginID ?? ""),
      title: String(mru?.Title ?? ""),
      subtitle: String(mru?.SubTitle ?? ""),
      icon: { type: String(icon.ImageType ?? "emoji").toLowerCase(), data: String(icon.ImageData ?? "") },
      context_data: mru?.ContextData ?? {},
    };
    const candidates: Array<{ script: DiscoveredScript; meta: CommandMeta | null }> = [];
    for (const meta of this.registry.commands) {
      if (!this.hookFlag(meta, "on_mru_restore")) continue;
      const script = this.registry.scripts.find((s) => s.id === meta.scriptId);
      if (script) candidates.push({ script, meta });
    }
    for (const script of this.registry.scripts) {
      if ((this.registry.globalHooks.get(script.stem) ?? []).includes("on_mru_restore")) {
        candidates.push({ script, meta: null });
      }
    }
    for (const cand of candidates) {
      try {
        const out = await this.callLua(
          ctx, "lifecycle", cand.script.source, cand.script.stem, cand.meta?.name ?? "",
          cand.meta
            ? { kind: "commandField", command: cand.meta.name, field: "on_mru_restore" }
            : { kind: "global", field: "on_mru_restore" },
          [req],
          this.budgetFor(cfg, 2000, cand.meta, "lifecycle"), null,
          cand.meta?.persist ? this.scriptPoolKey(cand.script) : (this.resolvePoolKey(cand.script.stem, "") ?? null),
        );
        if (out) {
          const inv: Invocation = {
            source: cand.script.source,
            label: cand.script.stem,
            scriptId: cand.script.id,
            scriptDir: scriptDirOf(cand.script, this.dataDir),
            command: cand.meta?.name ?? "",
            queryJson: {},
            envJson: {},
            boostScore: 0,
            poolKey: cand.meta?.persist ? this.scriptPoolKey(cand.script) : undefined,
            registeredTriggers: new Set(this.registeredTriggers.keys()),
          };
          const response = buildResponse(this.resultDeps(), inv, out);
          this.drainLint();
          if (response.Results?.[0]) return response.Results[0];
        }
      } catch { /* try next candidate */ }
    }
    return null;
  }

  /** Dynamic setting definitions: the first on_get_dynamic_setting hook
   *  returning a field spec (or a ready PascalCase definition) wins. */
  private async routeDynamicSetting(ctx: unknown, key: string): Promise<Any> {
    const cfg = await this.ensureRegistry(ctx);
    const candidates: Array<{ script: DiscoveredScript; meta: CommandMeta | null }> = [];
    for (const meta of this.registry.commands) {
      if (!this.hookFlag(meta, "on_get_dynamic_setting")) continue;
      const script = this.registry.scripts.find((s) => s.id === meta.scriptId);
      if (script) candidates.push({ script, meta });
    }
    for (const script of this.registry.scripts) {
      if ((this.registry.globalHooks.get(script.stem) ?? []).includes("on_get_dynamic_setting")) {
        candidates.push({ script, meta: null });
      }
    }
    for (const cand of candidates) {
      try {
        const out = await this.callLua(
          ctx, "lifecycle", cand.script.source, cand.script.stem, cand.meta?.name ?? "",
          cand.meta
            ? { kind: "commandField", command: cand.meta.name, field: "on_get_dynamic_setting" }
            : { kind: "global", field: "on_get_dynamic_setting" },
          [key],
          this.budgetFor(cfg, 2000, cand.meta, "lifecycle"), null,
          cand.meta?.persist ? this.scriptPoolKey(cand.script) : (this.resolvePoolKey(cand.script.stem, "") ?? null),
        );
        if (out && typeof out === "object" && !Array.isArray(out)) {
          const o = out as Record<string, unknown>;
          if (typeof o.Type === "string" && o.Value && typeof o.Value === "object") return o;
          const fields = formFields([o]);
          if (fields[0]) return fields[0];
        }
      } catch { /* try next candidate */ }
    }
    return { Type: "textbox", Value: { Key: key, Label: key, DefaultValue: "", MaxLines: 1, Validators: [] } };
  }

  /** Generic plugin.json widget slots -> the template they serve. Core only
   *  instantiates widgets declared statically in plugin.json, so LuaScripts
   *  declares one generic slot per template; the instance's `script`
   *  setting (falling back to a spec `widgets` declaration with a matching
   *  template) routes snapshots to the owning script. */
  private static SLOT_TEMPLATES: Record<string, string> = {
    "lua-stats": "stats",
    "lua-gauges": "gauges",
    "lua-charts": "charts",
    "lua-list": "list",
    "lua-status": "status",
    "lua-timer": "timer",
    "lua-media": "media",
  };

  private widgetOwner(inst: Any): { script: DiscoveredScript; meta: CommandMeta | null; declaredId: string } | null {
    const settings = (inst?.Settings ?? {}) as Record<string, unknown>;
    const bySetting = String(settings.script ?? "").trim();
    if (bySetting) {
      const found = findCommand(this.registry, bySetting);
      if (found) {
        const declared = found.meta.widgetDecls.find((d) => d.Template === LuaScriptsPlugin.SLOT_TEMPLATES[String(inst.WidgetId ?? "")]);
        return { script: found.script, meta: found.meta, declaredId: String(declared?.Id ?? "") };
      }
      const script = this.registry.scripts.find((s) => s.stem === bySetting.replace(/\.lua$/i, ""));
      if (script) {
        const meta =
          this.registry.commands.find((c) => c.scriptId === script.id && this.hookFlag(c, "on_widget_snapshot")) ??
          this.registry.commands.find((c) => c.scriptId === script.id) ??
          null;
        return { script, meta, declaredId: "" };
      }
    }
    const declaredBySetting = String(settings.id ?? "").trim();
    if (declaredBySetting) {
      for (const meta of this.registry.commands) {
        if (!meta.widgetDecls.some((d) => d.Id === declaredBySetting)) continue;
        if (!this.hookFlag(meta, "on_widget_snapshot")) continue;
        const script = this.registry.scripts.find((s) => s.id === meta.scriptId);
        if (script) return { script, meta, declaredId: declaredBySetting };
      }
    }
    // Direct script declaration id (also matches plugin.json slots whose
    // template a script declares, first candidate wins).
    const widgetId = String(inst?.WidgetId ?? "");
    for (const meta of this.registry.commands) {
      const exact = meta.widgetDecls.find((d) => d.Id === widgetId);
      if (exact && this.hookFlag(meta, "on_widget_snapshot")) {
        const script = this.registry.scripts.find((s) => s.id === meta.scriptId);
        if (script) return { script, meta, declaredId: widgetId };
      }
    }
    const template = LuaScriptsPlugin.SLOT_TEMPLATES[widgetId];
    if (template) {
      for (const meta of this.registry.commands) {
        const decl = meta.widgetDecls.find((d) => d.Template === template);
        if (decl && this.hookFlag(meta, "on_widget_snapshot")) {
          const script = this.registry.scripts.find((s) => s.id === meta.scriptId);
          if (script) return { script, meta, declaredId: String(decl.Id) };
        }
      }
    }
    for (const script of this.registry.scripts) {
      if ((this.registry.globalHooks.get(script.stem) ?? []).includes("on_widget_snapshot")) {
        return { script, meta: null, declaredId: "" };
      }
    }
    return null;
  }

  private widgetRequestJson(inst: Any, declaredId: string, reason?: string, actionId?: string): Record<string, unknown> {
    return {
      instance_id: String(inst?.InstanceId ?? ""),
      widget_id: String(inst?.WidgetId ?? ""),
      declared_id: declaredId,
      width: typeof inst?.Width === "number" ? inst.Width : 0,
      settings: (inst?.Settings ?? {}) as Record<string, unknown>,
      ...(reason !== undefined ? { reason } : {}),
      ...(actionId !== undefined ? { action_id: actionId } : {}),
    };
  }

  async getWidgetSnapshots(ctx: unknown, option: Any): Promise<Any> {
    const instances = (option?.Instances ?? []) as Any[];
    try {
      const cfg = await this.ensureRegistry(ctx);
      const snapshots: Any[] = [];
      for (const inst of instances) {
        const instanceId = String(inst?.InstanceId ?? "");
        const owner = this.widgetOwner(inst);
        if (!owner) {
          snapshots.push({
            InstanceId: instanceId,
            Error: `no Lua widget script handles '${String(inst?.WidgetId ?? "")}' (set the widget's Script setting, or declare widgets = {{…}} with on_widget_snapshot)`,
          });
          continue;
        }
        try {
          const out = await this.callLua(
            ctx, "widget", owner.script.source, owner.script.stem, owner.meta?.name ?? "",
            owner.meta
              ? { kind: "commandField", command: owner.meta.name, field: "on_widget_snapshot" }
              : { kind: "global", field: "on_widget_snapshot" },
            [this.widgetRequestJson(inst, owner.declaredId, String(option?.Reason ?? ""))],
            this.budgetFor(cfg, 2000, owner.meta, "widget"), null,
            owner.meta?.persist ? this.scriptPoolKey(owner.script) : (this.resolvePoolKey(owner.script.stem, owner.meta?.name ?? "") ?? null),
          );
          snapshots.push(widgetSnapshotFromSpec(out, instanceId));
        } catch (e) {
          snapshots.push({ InstanceId: instanceId, Error: String(e) });
        }
      }
      this.drainLint();
      return { Snapshots: snapshots };
    } catch (e) {
      return { Snapshots: instances.map((i) => ({ InstanceId: String(i?.InstanceId ?? ""), Error: String(e) })) };
    }
  }

  async runWidgetAction(ctx: unknown, option: Any): Promise<Any> {
    try {
      const cfg = await this.ensureRegistry(ctx);
      const owner = this.widgetOwner(option);
      if (!owner) return { Success: false };
      const hookName = "on_widget_action";
      const hasHook = owner.meta
        ? this.hookFlag(owner.meta, hookName)
        : (this.registry.globalHooks.get(owner.script.stem) ?? []).includes(hookName);
      if (!hasHook) return { Success: false };
      const out = await this.callLua(
        ctx, "widget", owner.script.source, owner.script.stem, owner.meta?.name ?? "",
        owner.meta
          ? { kind: "commandField", command: owner.meta.name, field: hookName }
          : { kind: "global", field: hookName },
        [this.widgetRequestJson(option, owner.declaredId, undefined, String(option?.ActionId ?? ""))],
        this.budgetFor(cfg, 2000, owner.meta, "widget"), null,
        owner.meta?.persist ? this.scriptPoolKey(owner.script) : (this.resolvePoolKey(owner.script.stem, owner.meta?.name ?? "") ?? null),
      );
      if (out === false) return { Success: false };
      if (out && typeof out === "object" && !Array.isArray(out) && "success" in (out as Record<string, unknown>)) {
        return { Success: (out as Record<string, unknown>).success !== false };
      }
      return { Success: true };
    } catch {
      return { Success: false };
    }
  }

  async query(ctx: unknown, query: Any): Promise<Any> {
    const cfg = await this.getCfg(ctx);
    const trigger = String(query.TriggerKeyword ?? "").trim();
    const isGlobal = trigger === "" || trigger === "*";
    if (isGlobal && !cfg.enableGlobal) return { Results: [] };

    await this.rescan(ctx, false);

    const isSelection = query.Type === "selection";
    const textAll =
      isSelection && !String(query.Search ?? "").trim()
        ? String(query.Selection?.Text ?? "")
        : String(query.Search ?? "");

    // Runtime-registered trigger keyword for a global command: the query
    // arrives directed (non-global) with Search already excluding the
    // command word, so route by trigger instead of the first word. This
    // is what preserves authored order under ignoreAutoScore. Unknown
    // concrete triggers (e.g. user-defined plugin triggers) fall through
    // to the generic split-first-word handling below.
    if (!isGlobal && !isSelection) {
      const triggerWord = trigger.toLowerCase();
      if (triggerWord !== "lua" && !BUILTINS.includes(triggerWord)) {
        const byTrigger = findGlobalCommand(this.registry, triggerWord);
        if (byTrigger && byTrigger.meta.hasOnQuery) {
          if (!cfg.enableGlobal) return { Results: [] };
          return this.runCommand(
            ctx, cfg, query, byTrigger.meta.name, textAll, textAll, trigger,
            byTrigger.meta, byTrigger.script,
          );
        }
      }
    }

    if (isGlobal && !isSelection) {
      const [word, rest] = splitFirst(textAll);
      if (!word) return { Results: [] };
      const found = findGlobalCommand(this.registry, word);
      if (found && found.meta.hasOnQuery) {
        return this.runCommand(ctx, cfg, query, word, rest, textAll, "*", found.meta, found.script);
      }
      // First word still being typed (no space/args yet): offer matching
      // global commands as completion options instead of nothing. This is
      // host-side on purpose — scripts should not need per-prefix aliases
      // just to become visible while their name is being typed.
      if (!rest) {
        const completions = globalPrefixCompletions(
          this.builtinDeps(ctx), cfg, this.registry, word,
          new Set(this.registeredTriggers.keys()),
        );
        if (completions.length) return { Results: completions };
      }
      return { Results: [] };
    }

    const staticCommand = String(query.Command ?? "");
    if (BUILTINS.includes(staticCommand)) {
      return this.builtin(ctx, cfg, query, staticCommand, textAll);
    }

    const [word, rest] = splitFirst(textAll);
    if (word) {
      // No static plugin Commands are declared anymore (they made core's
      // indicator emit "<trigger> <builtin>" rows for every runtime
      // trigger), so builtin precedence under the `lua` trigger is kept
      // here: builtins shadow same-named scripts, as before.
      if (trigger === "lua" && BUILTINS.includes(word)) {
        return this.builtin(ctx, cfg, query, word, rest);
      }
      const found = findCommand(this.registry, word);
      if (found && found.meta.hasOnQuery) {
        const triggerName = isGlobal ? "*" : trigger;
        return this.runCommand(ctx, cfg, query, word, rest, textAll, triggerName, found.meta, found.script);
      }
      if (BUILTINS.includes(word)) {
        return this.builtin(ctx, cfg, query, word, rest);
      }
    }
    return {
      Results: commandListing(this.builtinDeps(ctx), cfg, this.registry, wordsOf(textAll)),
    };
  }

  async restoreQueryResult(ctx: unknown, request: Any): Promise<Any | null> {
    const cfg = await this.getCfg(ctx);
    await this.rescan(ctx, false);
    const data: Record<string, string> = request?.Data ?? {};
    const scriptId = data.script_id ?? "";
    const command = data.command ?? "";
    const identity = data.identity && data.identity !== "" ? data.identity : String(request?.IdentityKey ?? "");
    const script = this.registry.scripts.find((s) => s.id === scriptId);
    if (!script) return null;
    const meta = this.registry.commands.find((c) => c.name === command);
    const envJson = envToJson(request?.Env);
    let queryJson: Record<string, unknown> = {};
    try {
      queryJson = data.q ? (JSON.parse(data.q) as Record<string, unknown>) : {};
    } catch { /* ignore */ }
    const poolKey = meta?.persist ? this.scriptPoolKey(script) : undefined;
    const inv: Invocation = {
      source: script.source,
      label: script.stem,
      scriptId: script.id,
      scriptDir: scriptDirOf(script, this.dataDir),
      command,
      queryJson,
      envJson,
      boostScore: 0,
      poolKey,
      registeredTriggers: new Set(this.registeredTriggers.keys()),
    };
    // restore_cache snapshot: rebuild the exact result from the spec stored
    // in Restore.Data — the script needs no on_restore for these results.
    const snapshot = data[RESTORE_SPEC_KEY];
    if (snapshot && !meta?.hasOnRestore) {
      try {
        const spec = JSON.parse(snapshot) as Record<string, unknown>;
        const response = buildResponse(this.resultDeps(), inv, [spec]);
        this.drainLint();
        if (response.Results?.[0]) return response.Results[0];
      } catch { /* fall through */ }
    }
    if (meta?.hasOnRestore) {
      const reqJson = {
        identity_key: identity,
        title: request?.Title ?? "",
        sub_title: request?.SubTitle ?? "",
        // Same wire decoding as action ctx.data: authored types survive
        // the string-map round-trip through Wox's restore storage. Legacy
        // pre-typed MRU entries (JSON-string table fields) are migrated
        // here only, so on_restore handlers can drop their manual decoders.
        data: decodeDataMap(data, true),
        env: envJson,
      };
      try {
        const out = await this.callLua(
          ctx, "restore", script.source, script.stem, command,
          { kind: "commandField", command, field: "on_restore" },
          [reqJson],
          this.budgetFor(cfg, 0, meta ?? null, "restore"),
          envJson,
          poolKey ?? null,
        );
        const response = buildResponse(this.resultDeps(), inv, out);
        return response.Results?.[0] ?? null;
      } catch { /* fall through to on_query rerun */ }
    }
    if (meta?.hasOnQuery) {
      try {
        const out = await this.callLua(
          ctx, "restore", script.source, script.stem, command,
          { kind: "commandField", command, field: "on_query" },
          [queryJson],
          this.budgetFor(cfg, 0, meta ?? null, "restore"),
          envJson,
          poolKey ?? null,
        );
        const response = buildResponse(this.resultDeps(), inv, out);
        for (const r of response.Results ?? []) {
          if (r.IdentityKey === identity || r.Title === request?.Title) return r;
        }
      } catch { /* return null below */ }
    }
    return null;
  }
}

export const plugin = new LuaScriptsPlugin();
