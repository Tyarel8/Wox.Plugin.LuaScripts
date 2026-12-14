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

export interface CommandMeta {
  name: string;
  aliases: string[];
  description: string;
  icon: unknown;
  global: boolean;
  hidden: boolean;
  match_exact: boolean;
  persist: boolean;
  scriptId: string;
  scriptLabel: string;
  hasOnQuery: boolean;
  hasOnTool: boolean;
  hasOnRestore: boolean;
  hasOnTick: boolean;
  actionNames: string[];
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
  return {
    name,
    aliases: strList(spec.aliases),
    description: typeof spec.description === "string" ? spec.description : "",
    icon: spec.icon ?? null,
    global: spec.global === true,
    hidden: spec.hidden === true,
    match_exact: spec.match_exact === true || spec.exact === true,
    persist: spec.persist === true,
    scriptId: script.id,
    scriptLabel: script.stem,
    hasOnQuery: isFn(spec.on_query),
    hasOnTool: isFn(spec.on_tool),
    hasOnRestore: isFn(spec.on_restore),
    hasOnTick: isFn(spec.on_tick),
    actionNames,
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
