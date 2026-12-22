import * as fs from "fs";
import * as path from "path";
import type { LuaEngine } from "wasmoon";
import { registerScript, FN_SENTINEL, type HostContext, type Mode } from "./vm";
import { registerHost, runtime } from "./wox";
import type { PluginSettings } from "./settings";

export interface DiscoveredScript {
  id: string;
  stem: string;
  source: string;
  origin: string;
  path: string;
  fingerprint: string;
  /** True when the script only registered library specs (require-only). */
  library?: boolean;
}

/** Hook names a spec can give its own wall-clock budget (see budgets). */
export type BudgetHook =
  | "query" | "action" | "tick" | "alarm" | "restore" | "tool" | "result_action"
  | "widget" | "lifecycle";

export interface CommandMeta {
  name: string;
  aliases: string[];
  description: string;
  icon: unknown;
  global: boolean;
  hidden: boolean;
  match_exact: boolean;
  persist: boolean;
  /** Spec-level budget for every hook (timeout_ms/budget_ms), 0 = unset. */
  budgetMs: number;
  /** Per-hook budget overrides (spec.budgets), missing key = unset. */
  budgets: Partial<Record<BudgetHook, number>>;
  scriptId: string;
  scriptLabel: string;
  hasOnQuery: boolean;
  hasOnTool: boolean;
  hasOnRestore: boolean;
  hasOnTick: boolean;
  /** Every `on_*` spec field holding a function (lifecycle/widget routing). */
  hookNames: string[];
  /** Spec-declared widgets (`widgets = {{id=…, template=…}}`), PascalCase
   *  declarations ready for host-shaped use. Routing for core widget
   *  instances goes through the generic plugin.json widget slots plus the
   *  instance's `script` setting (see index.ts getWidgetSnapshots). */
  widgetDecls: Array<Record<string, unknown>>;
  actionNames: string[];
  /** Spec `debounce_ms`: wait this long before running on_query; a newer
   *  query for the same command cancels the waiting one. 0 = no debounce. */
  debounceMs: number;
  /** Spec-declared alarms (`alarms = {{name=…, period_ms=…, data=…}}`),
   *  registered at load and kept in sync across rescans. */
  declarativeAlarms: Array<{ name: string; periodMs: number; delayMs: number; data: unknown; hash: string }>;
  /** Static spec lint warnings surfaced by `lua doctor`. */
  warnings: string[];
}

export interface ScriptError {
  stem: string;
  message: string;
}

export interface Registry {
  scripts: DiscoveredScript[];
  commands: CommandMeta[];
  errors: ScriptError[];
  globalHooks: Map<string, string[]>;
  scannedAtMs: number;
  scriptsDir: string;
}

/** Filesystem directory a script lives in (basis for relative paths/icons). */
export function scriptDirOf(script: { path: string; id: string }, dataDir: string): string {
  if (script.path) return path.dirname(script.path);
  if (script.id.startsWith("data:")) return path.join(dataDir, "scripts");
  return "";
}

export function emptyRegistry(): Registry {
  return { scripts: [], commands: [], errors: [], globalHooks: new Map(), scannedAtMs: 0, scriptsDir: "" };
}

export const EXAMPLE_STEMS = ["hello", "github", "calc"] as const;

function stemOf(fileName: string): string {
  return fileName.replace(/\.lua$/i, "");
}

function fingerprint(size: number, mtimeMs: number, sourceLen: number): string {
  return `${size}:${Math.floor(mtimeMs)}:${sourceLen}`;
}

function listLuaFiles(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter((n) => /\.lua$/i.test(n)).sort();
  } catch {
    return [];
  }
}

function seedExamples(pluginDir: string, dataDir: string) {
  const marker = path.join(dataDir, ".seeded");
  if (fs.existsSync(marker)) return;
  const scriptsDir = path.join(dataDir, "scripts");
  fs.mkdirSync(scriptsDir, { recursive: true });
  for (const stem of EXAMPLE_STEMS) {
    const src = path.join(pluginDir, "examples", `${stem}.lua`);
    try {
      fs.writeFileSync(path.join(scriptsDir, `${stem}.lua`), fs.readFileSync(src, "utf-8"));
    } catch {
      /* example missing from package; skip */
    }
  }
  try {
    fs.writeFileSync(marker, "1");
  } catch {
    /* ignore */
  }
}

function isFn(v: unknown): boolean {
  return v === FN_SENTINEL;
}

function strList(v: unknown): string[] {
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
  return [];
}

function clampBudgetMs(v: unknown): number {
  return typeof v === "number" && v > 0 ? Math.max(50, Math.min(Math.floor(v), 300_000)) : 0;
}

const BUDGET_HOOKS: BudgetHook[] = ["query", "action", "tick", "alarm", "restore", "tool", "result_action", "widget", "lifecycle"];

function parseBudgets(spec: Record<string, unknown>): Partial<Record<BudgetHook, number>> {
  const out: Partial<Record<BudgetHook, number>> = {};
  const raw = spec.budgets;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const key = k.toLowerCase().replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
      if ((BUDGET_HOOKS as string[]).includes(key)) {
        const ms = clampBudgetMs(v);
        if (ms > 0) out[key as BudgetHook] = ms;
      }
    }
  }
  return out;
}

const KNOWN_SPEC_KEYS = new Set([
  "name", "aliases", "description", "icon", "global", "hidden", "match_exact", "exact",
  "persist", "timeout_ms", "budget_ms", "max_exec_ms", "budgets", "debounce_ms", "debounce",
  "alarms", "library", "actions", "widgets", "on_query", "on_tool", "on_restore", "on_tick", "on_alarm",
  "on_result_action", "on_window_event", "on_preview_event", "on_toast_action",
  "on_download_progress", "on_audio_event", "on_enter_query", "on_leave_query",
  "on_deep_link", "on_unload", "on_drag_out", "on_widget_snapshot", "on_widget_action",
  "on_mru_restore", "on_get_dynamic_setting", "on_submit", "on_ai_event", "on_http_event",
  "on_speech_event",
]);

const WIDGET_TEMPLATES = new Set(["stats", "gauges", "charts", "list", "status", "timer", "media"]);

/** Parse spec.widgets (`{{id=…, name=…, template="stats", …}}`) into
 *  PascalCase widget declarations. Entries without a usable id/template
 *  are dropped (linted via the warnings list at parse time by caller). */
function parseWidgetDecls(spec: Record<string, unknown>): Array<Record<string, unknown>> {
  const raw = spec.widgets;
  if (!Array.isArray(raw)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const e of raw) {
    if (!e || typeof e !== "object" || Array.isArray(e)) continue;
    const o = e as Record<string, unknown>;
    const id = typeof o.id === "string" ? o.id : typeof o.Id === "string" ? o.Id : "";
    const template = typeof o.template === "string" ? o.template : typeof o.Template === "string" ? o.Template : "";
    if (!id || !WIDGET_TEMPLATES.has(template)) continue;
    const decl: Record<string, unknown> = {
      Id: id,
      Name: typeof o.name === "string" && o.name ? o.name : id,
      Template: template,
    };
    if (typeof o.description === "string") decl.Description = o.description;
    if (typeof o.title === "string") decl.Title = o.title;
    if (typeof o.icon === "string") decl.Icon = o.icon;
    if (typeof o.title_icon === "string") decl.TitleIcon = o.title_icon;
    if (o.hide_shortcut_badges === true) decl.HideShortcutBadges = true;
    if (typeof o.refresh_interval_seconds === "number" && o.refresh_interval_seconds >= 10) {
      decl.RefreshIntervalSeconds = Math.floor(o.refresh_interval_seconds);
    }
    if (Array.isArray(o.supported_os)) decl.SupportedOS = o.supported_os;
    if (Array.isArray(o.setting_definitions)) decl.SettingDefinitions = o.setting_definitions;
    if (Array.isArray(o.preview_metrics)) decl.PreviewMetrics = o.preview_metrics;
    out.push(decl);
  }
  return out;
}

function parseDebounceMs(spec: Record<string, unknown>): number {
  const v = spec.debounce_ms ?? spec.debounce;
  return typeof v === "number" && v > 0 ? Math.min(Math.floor(v), 10_000) : 0;
}

function parseDeclarativeAlarms(
  spec: Record<string, unknown>,
): Array<{ name: string; periodMs: number; delayMs: number; data: unknown; hash: string }> {
  const raw = spec.alarms;
  if (!Array.isArray(raw)) return [];
  const out: Array<{ name: string; periodMs: number; delayMs: number; data: unknown; hash: string }> = [];
  for (const e of raw) {
    if (!e || typeof e !== "object" || Array.isArray(e)) continue;
    const o = e as Record<string, unknown>;
    const name = typeof o.name === "string" ? o.name : "";
    if (!name) continue;
    const num = (v: unknown) => (typeof v === "number" && v > 0 ? Math.floor(v) : 0);
    const periodMs = num(o.period_ms ?? o.every_ms ?? o.period);
    const delayMs = num(o.delay_ms ?? o.after_ms ?? o.delay);
    const data = o.data ?? null;
    out.push({
      name,
      periodMs,
      delayMs,
      data,
      hash: `${name}|${periodMs}|${delayMs}|${JSON.stringify(data)}`,
    });
  }
  return out;
}

function parseMeta(spec: Record<string, unknown>, script: DiscoveredScript): CommandMeta | null {
  let name = typeof spec.name === "string" && spec.name ? spec.name : script.stem;
  if (/\s/.test(name)) return null;
  const actions =
    spec.actions && typeof spec.actions === "object" && !Array.isArray(spec.actions)
      ? (spec.actions as Record<string, unknown>)
      : {};
  const actionNames = Object.entries(actions)
    .filter(([, v]) => isFn(v))
    .map(([k]) => k);
  const warnings: string[] = [];
  for (const k of Object.keys(spec)) {
    if (!KNOWN_SPEC_KEYS.has(k) && !k.startsWith("on_")) {
      warnings.push(`unknown spec field '${k}' (ignored)`);
    }
  }
  if (spec.global === true && !isFn(spec.on_query)) {
    warnings.push("global = true but no on_query (command can never dispatch)");
  }
  if (spec.description == null || spec.description === "") {
    warnings.push("no description (shows blank in the lua listing)");
  }
  return {
    name,
    aliases: strList(spec.aliases),
    description: typeof spec.description === "string" ? spec.description : "",
    icon: spec.icon ?? null,
    global: spec.global === true,
    hidden: spec.hidden === true,
    match_exact: spec.match_exact === true || spec.exact === true,
    persist: spec.persist === true,
    budgetMs: clampBudgetMs(spec.timeout_ms ?? spec.budget_ms ?? spec.max_exec_ms),
    budgets: parseBudgets(spec),
    scriptId: script.id,
    scriptLabel: script.stem,
    hasOnQuery: isFn(spec.on_query),
    hasOnTool: isFn(spec.on_tool),
    hasOnRestore: isFn(spec.on_restore),
    hasOnTick: isFn(spec.on_tick),
    hookNames: Object.keys(spec).filter((k) => k.startsWith("on_") && isFn(spec[k])),
    widgetDecls: parseWidgetDecls(spec),
    actionNames,
    debounceMs: parseDebounceMs(spec),
    declarativeAlarms: parseDeclarativeAlarms(spec),
    warnings,
  };
}

export function matchesWord(meta: CommandMeta, word: string): boolean {
  const w = word.trim().toLowerCase();
  return (
    meta.name.toLowerCase() === w ||
    meta.aliases.some((a) => a.toLowerCase() === w)
  );
}

export function visibleInListing(meta: CommandMeta, needles: string[]): boolean {
  // match_exact commands are never listed (not even on a bare `lua`);
  // only exact-name dispatch surfaces them.
  if (meta.match_exact) return false;
  if (needles.length === 0) return true;
  const haystack = `${meta.name} ${meta.aliases.join(" ")} ${meta.description} ${meta.scriptLabel}`.toLowerCase();
  return needles.every((n) => haystack.includes(n));
}

interface CacheEntry {
  commands: CommandMeta[];
  hooks: string[];
  error?: string;
  library?: boolean;
}

export interface DiscoverDeps {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ctx: any;
  settings: PluginSettings;
  pluginDir: string;
  platform: string;
  dataDir: string;
  cacheDir: string;
  prev: Registry | null;
}

export async function discover(deps: DiscoverDeps): Promise<Registry> {
  const { settings, pluginDir, dataDir } = deps;
  seedExamples(pluginDir, dataDir);

  const errors: ScriptError[] = [];
  const dataScriptsDir = path.join(dataDir, "scripts");
  const dataScripts: DiscoveredScript[] = [];
  for (const file of listLuaFiles(dataScriptsDir)) {
    const full = path.join(dataScriptsDir, file);
    try {
      const source = fs.readFileSync(full, "utf-8");
      const st = fs.statSync(full);
      dataScripts.push({
        id: `data:scripts/${file}`,
        stem: stemOf(file),
        source,
        origin: "Wox data",
        path: "",
        fingerprint: fingerprint(st.size, st.mtimeMs, source.length),
      });
    } catch (e) {
      errors.push({ stem: stemOf(file), message: `could not read ${file}: ${String(e)}` });
    }
  }

  const dirScripts: DiscoveredScript[] = [];
  if (settings.scriptsDir) {
    const dir = settings.scriptsDir;
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch (e) {
      errors.push({ stem: "<scriptsDir>", message: `could not list scripts folder ${dir}: ${String(e)}` });
    }
    for (const file of names.sort()) {
      if (!/\.lua$/i.test(file)) continue;
      const full = path.join(dir, file);
      try {
        if (!fs.statSync(full).isFile()) continue;
        const source = fs.readFileSync(full, "utf-8");
        const st = fs.statSync(full);
        dirScripts.push({
          id: `dir:${full}`,
          stem: stemOf(file),
          source,
          origin: "Scripts folder",
          path: full,
          fingerprint: fingerprint(st.size, st.mtimeMs, source.length),
        });
      } catch (e) {
        errors.push({ stem: stemOf(file), message: `could not read ${file}: ${String(e)}` });
      }
    }
  }

  const dirStems = new Set(dirScripts.map((s) => s.stem));
  const scripts = [
    ...dataScripts.filter((s) => !dirStems.has(s.stem)),
    ...dirScripts,
  ].sort((a, b) => a.stem.localeCompare(b.stem));

  const requireSources = new Map(scripts.map((s) => [s.stem, s.source]));

  const cache = new Map<string, CacheEntry>();
  if (deps.prev) {
    for (const script of deps.prev.scripts) {
      cache.set(`${script.id}|${script.fingerprint}`, {
        commands: deps.prev.commands.filter((c) => c.scriptId === script.id),
        hooks: deps.prev.globalHooks.get(script.stem) ?? [],
        error: deps.prev.errors.find((e) => e.stem === script.stem)?.message,
        library: script.library,
      });
    }
  }

  const commands: CommandMeta[] = [];
  const globalHooks = new Map<string, string[]>();
  for (const script of scripts) {
    const key = `${script.id}|${script.fingerprint}`;
    const cached = cache.get(key);
    if (cached) {
      commands.push(...cached.commands);
      if (cached.hooks.length) globalHooks.set(script.stem, cached.hooks);
      if (cached.error) errors.push({ stem: script.stem, message: cached.error });
      if (cached.library) script.library = true;
      continue;
    }
    const host: HostContext = {
      api: deps.api,
      ctx: deps.ctx,
      mode: "registration" as Mode,
      requireSources,
      label: `${script.stem}.lua`,
      source: script.source,
      command: "",
      envJson: null,
      pluginDir,
      platform: deps.platform,
      dataDir,
      cacheDir: deps.cacheDir,
      scriptDir: scriptDirOf(script, dataDir),
    };
    runtime.api = deps.api;
    try {
      const { specs, hooks } = await registerScript(
        {
          mode: "registration",
          host,
          requireSources,
          label: `${script.stem}.lua`,
          source: script.source,
          command: "",
          envJson: null,
          budgetMs: Math.max(settings.maxExecMs, 2000),
        },
        (engine: LuaEngine, h: HostContext) => registerHost(engine, h),
      );
      if (hooks.length) globalHooks.set(script.stem, hooks);
      let any = false;
      let anyLibrary = false;
      for (const spec of specs) {
        if (spec && typeof spec === "object" && !Array.isArray(spec)) {
          // Library specs are require-only modules, not commands: they stay
          // in requireSources (built from every script) but get no meta.
          if ((spec as Record<string, unknown>).library === true) {
            anyLibrary = true;
            continue;
          }
          const meta = parseMeta(spec as Record<string, unknown>, script);
          if (meta) {
            commands.push(meta);
            any = true;
          }
        }
      }
      if (anyLibrary && !any) script.library = true;
      if (!any && !anyLibrary && specs.length === 0) {
        errors.push({
          stem: script.stem,
          message: "script registered no commands (call wox.command{...} or return a spec table)",
        });
      }
    } catch (e) {
      errors.push({ stem: script.stem, message: String(e) });
    }
  }

  commands.sort((a, b) => a.name.localeCompare(b.name));
  const seen = new Set<string>();
  const deduped = commands.filter((c) => {
    const k = c.name.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  return {
    scripts,
    commands: deduped,
    errors,
    globalHooks,
    scannedAtMs: Date.now(),
    scriptsDir: settings.scriptsDir,
  };
}

export function findCommand(
  registry: Registry,
  word: string,
): { meta: CommandMeta; script: DiscoveredScript } | null {
  const meta = registry.commands.find((c) => matchesWord(c, word));
  if (!meta) return null;
  const script = registry.scripts.find((s) => s.id === meta.scriptId);
  return script ? { meta, script } : null;
}

export function findGlobalCommand(
  registry: Registry,
  word: string,
): { meta: CommandMeta; script: DiscoveredScript } | null {
  const meta = registry.commands.find((c) => c.global && matchesWord(c, word));
  if (!meta) return null;
  const script = registry.scripts.find((s) => s.id === meta.scriptId);
  return script ? { meta, script } : null;
}
