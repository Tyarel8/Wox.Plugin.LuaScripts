import * as fs from "fs";
import * as path from "path";
import { spawn } from "child_process";
import type { CommandMeta, DiscoveredScript, Registry } from "./discover";
import { EXAMPLE_STEMS, scriptDirOf, visibleInListing } from "./discover";
import type { PluginSettings } from "./settings";
import { runtime } from "./wox";
import { normalizeHotkey as normalizeHotkeyImpl } from "./hotkey";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export interface Invocation {
  source: string;
  label: string;
  scriptId: string;
  /** Script's directory, for resolving relative icon paths. */
  scriptDir?: string;
  command: string;
  queryJson: Record<string, unknown>;
  envJson: Record<string, unknown>;
  boostScore: number;
  /** Engine-pool key for persist=true scripts, carried into action payloads. */
  poolKey?: string;
  /** Lowercased trigger keywords currently registered with Wox for global
   *  commands. Structured change_query specs targeting one of these use
   *  the bare `<command> …` form (directed dispatch) instead of the
   *  scoped `lua <command> …` form. */
  registeredTriggers?: ReadonlySet<string>;
}

export interface ResultDeps {
  invokePayload: (ctx: unknown, payload: Record<string, unknown>) => Promise<void>;
  runHook: (
    ctx: unknown,
    source: string,
    label: string,
    command: string,
    hook: string,
    args: unknown[],
  ) => Promise<unknown>;
}

// Runtime lint warnings collected while building responses (surfaced by
// `lua doctor`). Drained by the plugin after each query so a warning shows
// up once, attached to the script that produced it.
const lintWarnings: string[] = [];
export function drainLintWarnings(): string[] {
  const out = [...lintWarnings];
  lintWarnings.length = 0;
  return out;
}
function lint(msg: string): void {
  if (!lintWarnings.includes(msg)) lintWarnings.push(msg);
}

// Hotkey normalization lives in ./hotkey (shared with the Lua-facing
// host function in wox.ts so the two implementations cannot drift).
export function normalizeHotkey(h: unknown): string | undefined {
  return normalizeHotkeyImpl(h, runtime.platform === "darwin" || process.platform === "darwin");
}

/**
 * Build the query text for a structured change_query spec:
 * `{ text = "…" }` verbatim, else `<command> <args>` where command
 * "self" (or omitted) means the calling command. The bare form is used
 * when the target command is registered as a runtime trigger keyword
 * (or `bare = true`): it arrives directed, so no `lua` prefix is needed
 * to stay inside this plugin. Otherwise the scoped `lua <command> …`
 * form is used.
 */
export function scopeQueryText(
  spec: Record<string, unknown>,
  currentCommand: string,
  registeredTriggers?: ReadonlySet<string>,
): string {
  if (typeof spec.text === "string") return spec.text;
  const cmd = typeof spec.command === "string" && spec.command && spec.command !== "self"
    ? spec.command
    : currentCommand;
  const bare = spec.bare === true || (!!cmd && (registeredTriggers?.has(cmd.toLowerCase()) ?? false));
  const prefix = cmd ? (bare ? `${cmd} ` : `lua ${cmd} `) : "";
  const args = Array.isArray(spec.args)
    ? (spec.args as unknown[]).map(String).join(" ")
    : typeof spec.args === "string"
      ? spec.args
      : "";
  return args ? prefix + args : prefix;
}

export function truncate(s: string, max: number): string {
  const chars = [...s];
  return chars.length <= max ? s : `${chars.slice(0, max - 1).join("")}…`;
}

function jstr(v: Any, k: string): string {
  const x = v?.[k];
  return typeof x === "string" ? x : "";
}
function joptStr(v: Any, k: string): string | undefined {
  const x = v?.[k];
  return typeof x === "string" ? x : undefined;
}
function jbool(v: Any, k: string, def = false): boolean {
  return typeof v?.[k] === "boolean" ? v[k] : def;
}

// Inline local icon files as base64 (mtime-cached): Wox resolves
// "relative" paths against the plugin dir, not the script's folder, and
// absolute-path icons can hit stale host image caches. Base64 always
// renders. Oversized/missing files fall back to the resolved absolute path.
const ICON_FILE_CACHE = new Map<string, { mtimeMs: number; data: string }>();
const MAX_ICON_FILE_BYTES = 1024 * 1024;

function readIconBase64(full: string): string | undefined {
  try {
    const st = fs.statSync(full);
    if (!st.isFile() || st.size > MAX_ICON_FILE_BYTES) return undefined;
    const hit = ICON_FILE_CACHE.get(full);
    if (hit && hit.mtimeMs === st.mtimeMs) return hit.data;
    const data = fs.readFileSync(full).toString("base64");
    ICON_FILE_CACHE.set(full, { mtimeMs: st.mtimeMs, data });
    return data;
  } catch {
    return undefined;
  }
}

function resolveRelativeIcon(img: Any, baseDir?: string): Any {
  if (!baseDir || !img || typeof img.ImageData !== "string") return img;
  const isRelativeType = img.ImageType === "relative";
  const isRelativePath = img.ImageType === "absolute" && !path.isAbsolute(img.ImageData);
  if (!isRelativeType && !isRelativePath) return img;
  const full = path.resolve(baseDir, img.ImageData);
  const b64 = readIconBase64(full);
  if (b64) return { ImageType: "base64", ImageData: b64 };
  return { ImageType: "absolute", ImageData: full };
}

export function imageFromSpec(v: unknown, baseDir?: string): Any | undefined {
  if (typeof v === "string") {
    if (!v) return undefined;
    const prefix = (p: string, t: string) =>
      v.startsWith(p) ? { ImageType: t, ImageData: v.slice(p.length) } : undefined;
    const img =
      prefix("emoji:", "emoji") ??
      prefix("url:", "url") ??
      prefix("svg:", "svg") ??
      prefix("absolute:", "absolute") ??
      prefix("relative:", "relative") ??
      prefix("theme:", "theme") ??
      prefix("base64:", "base64") ??
      prefix("fileicon:", "fileicon") ??
      prefix("filetypeicon:", "filetypeicon") ?? { ImageType: "emoji", ImageData: v };
    return resolveRelativeIcon(img, baseDir);
  }
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    const ty = jstr(o, "type");
    const data =
      joptStr(o, "data") ?? joptStr(o, "emoji") ?? joptStr(o, "url") ??
      joptStr(o, "svg") ?? joptStr(o, "path") ?? "";
    if (!data && !ty) return undefined;
    const known = ["emoji", "url", "svg", "absolute", "relative", "theme", "base64", "fileicon", "filetypeicon"];
    return resolveRelativeIcon(
      { ImageType: known.includes(ty) ? ty : "emoji", ImageData: data },
      baseDir,
    );
  }
  return undefined;
}

export function previewFromSpec(v: unknown, baseDir?: string): Any | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  const ty = jstr(o, "type");
  const data =
    joptStr(o, "data") ?? joptStr(o, "text") ?? joptStr(o, "content") ??
    joptStr(o, "url") ?? joptStr(o, "path") ?? "";
  const typeMap: Record<string, string> = {
    text: "text", markdown: "markdown", image: "image", url: "url",
    file: "file", remote: "url", terminal: "text", webview: "webview",
    woxview: "woxview", list: "list",
  };
  const previewType = typeMap[ty] ?? "text";
  const preview: Any = {
    PreviewType: previewType,
    PreviewData: data,
  };
  if (previewType === "woxview") {
    const id = jstr(o, "id");
    if (!id) return undefined;
    preview.WoxViewID = id;
  }
  if (Array.isArray(o.tags)) {
    preview.PreviewTags = (o.tags as unknown[]).map((t) =>
      typeof t === "string"
        ? { Label: t, Tooltip: "" }
        : { Label: jstr(t, "label"), Tooltip: jstr(t, "tooltip") },
    );
  }
  if (o.properties && typeof o.properties === "object") {
    preview.PreviewProperties = o.properties;
  }
  if (jbool(o, "default_hidden")) preview.DefaultHidden = true;
  if (o.overlay !== undefined) {
    const img = imageFromSpec(o.overlay, baseDir);
    if (img) preview.PreviewOverlayData = JSON.stringify(img);
  }
  const scroll = joptStr(o, "scroll_position") ?? joptStr(o, "scroll");
  if (scroll) preview.ScrollPosition = scroll;
  return preview;
}

export function formFields(specs: unknown[]): Any[] {
  return specs.map((f) => {
    const o = f as Record<string, unknown>;
    const key = jstr(o, "key") || jstr(o, "id") || jstr(o, "name");
    const label = jstr(o, "label") || jstr(o, "title");
    const tooltip = jstr(o, "tooltip");
    const def = joptStr(o, "default") ?? joptStr(o, "default_value") ?? joptStr(o, "value") ?? "";
    const ty = jstr(o, "type");
    const numOr = (v: unknown, d: number) => (typeof v === "number" ? v : d);
    if (ty === "select") {
      const options = Array.isArray(o.options)
        ? (o.options as unknown[]).map((op) =>
            typeof op === "string"
              ? { Label: op, Value: op }
              : { Label: jstr(op, "label"), Value: jstr(op, "value") },
          )
        : [];
      return {
        Type: "select",
        Value: {
          Key: key, Label: label, DefaultValue: def,
          IsMulti: jbool(o, "is_multi"), Options: options, Validators: [],
        },
      };
    }
    if (ty === "checkbox") {
      return {
        Type: "checkbox",
        Value: { Key: key, Label: label, DefaultValue: def === "true" ? "true" : "false" },
      };
    }
    if (ty === "password") {
      return { Type: "password", Value: { Key: key, Label: label, DefaultValue: def, MaxLines: 1 } };
    }
    const value: Record<string, unknown> = {
      Key: key, Label: label, DefaultValue: def, MaxLines: numOr(o.max_lines, 1),
    };
    if (tooltip) value.Tooltip = tooltip;
    return { Type: "textbox", Value: value };
  });
}

// Wox carries result/action/restore data as a string map, so non-string
// values are type-tagged JSON ("__wox_typed__:<json>") on the wire and
// decoded back to real numbers/booleans/tables before Lua sees them
// (decodeDataMap). Plain strings pass through untouched, which keeps
// pre-existing string payloads working; a string that itself starts with
// the prefix is encoded tagged so it round-trips as a string.
export const DATA_TYPE_PREFIX = "__wox_typed__:";

function encodeDataValue(val: unknown): string {
  if (typeof val === "string") {
    return val.startsWith(DATA_TYPE_PREFIX) ? DATA_TYPE_PREFIX + JSON.stringify(val) : val;
  }
  if (val === null || val === undefined) return "";
  return DATA_TYPE_PREFIX + JSON.stringify(val);
}

export function decodeDataMap(v: unknown, migrateLegacyJson = false): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (v && typeof v === "object" && !Array.isArray(v)) {
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (typeof val === "string" && val.startsWith(DATA_TYPE_PREFIX)) {
        try {
          out[k] = JSON.parse(val.slice(DATA_TYPE_PREFIX.length));
          continue;
        } catch {
          /* fall through: return the raw string */
        }
      }
      // Restore-time migration only: pre-typed-data MRU entries stored
      // table fields as JSON strings. Actions keep strict typing so a
      // legitimately JSON-looking string field is never reinterpreted.
      if (
        migrateLegacyJson &&
        typeof val === "string" &&
        (val.startsWith("{") || val.startsWith("["))
      ) {
        try {
          const parsed = JSON.parse(val);
          if (parsed && typeof parsed === "object") {
            out[k] = parsed;
            continue;
          }
        } catch {
          /* not JSON: keep the string */
        }
      }
      out[k] = val;
    }
  }
  return out;
}

function dataStringMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (v && typeof v === "object" && !Array.isArray(v)) {
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = encodeDataValue(val);
    }
  }
  return out;
}

function builtinFromActionSpec(
  spec: Record<string, unknown>,
  currentCommand = "",
  registeredTriggers?: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  const copy = joptStr(spec, "copy");
  if (copy !== undefined) {
    const b: Record<string, unknown> = { copy };
    const t = joptStr(spec, "toast");
    if (t !== undefined) b.toast = t;
    return b;
  }
  const url = joptStr(spec, "open_url") ?? joptStr(spec, "url");
  if (url !== undefined) return { open_url: url };
  const q = joptStr(spec, "change_query") ?? joptStr(spec, "query");
  if (q !== undefined) {
    const b: Record<string, unknown> = { change_query: q };
    if (spec.refinements !== undefined) b.refinements = spec.refinements;
    return b;
  }
  if (spec.change_query && typeof spec.change_query === "object" && !Array.isArray(spec.change_query)) {
    const cq = spec.change_query as Record<string, unknown>;
    const b: Record<string, unknown> = { change_query: scopeQueryText(cq, currentCommand, registeredTriggers) };
    if (cq.refinements !== undefined) b.refinements = cq.refinements;
    if (cq.context_data !== undefined) b.context_data = cq.context_data;
    return b;
  }
  if (jbool(spec, "refresh")) return { refresh: true, preserve: jbool(spec, "preserve", true) };
  const toast = joptStr(spec, "toast");
  if (toast !== undefined) return { toast };
  return undefined;
}

function buildAction(
  deps: ResultDeps,
  inv: Invocation,
  resultData: Record<string, string>,
  resultTitle: string,
  resultSubtitle: string,
  resultId: string,
  spec: Record<string, unknown>,
  idx: number,
): Any | undefined {
  const name = joptStr(spec, "name") ?? joptStr(spec, "title") ?? joptStr(spec, "label");
  if (!name || !name.trim()) {
    lint(`action without a name dropped (script=${inv.label}, command=${inv.command})`);
    return undefined;
  }
  const fnName =
    joptStr(spec, "action") ?? joptStr(spec, "run") ?? joptStr(spec, "fn") ?? joptStr(spec, "hook");

  // Per-action data merges over the result's data (action keys win), so one
  // named Lua action can serve many panel entries without generating a
  // function per variant. The merged map reaches Lua as ctx.data.
  const actionData: Record<string, string> = {
    ...resultData,
    ...dataStringMap(spec.data ?? spec.context_data),
  };

  const payload: Record<string, unknown> = {
    source: inv.source,
    label: inv.label,
    script_id: inv.scriptId,
    ...(inv.poolKey ? { pool_key: inv.poolKey } : {}),
    command: inv.command,
    data: actionData,
    query: inv.queryJson,
    result: { title: resultTitle, subtitle: resultSubtitle, id: resultId },
    env: inv.envJson,
  };
  const builtin = builtinFromActionSpec(spec, inv.command, inv.registeredTriggers);
  if (builtin) payload.builtin = builtin;
  else if (!fnName) payload.builtin = { copy: resultTitle };
  if (fnName) payload.action = fnName;

  const id =
    joptStr(spec, "id") ?? `act-${idx}-${fnName ?? "builtin"}`;
  const icon = spec.icon !== undefined ? imageFromSpec(spec.icon, inv.scriptDir) : undefined;
  const searchAliases = Array.isArray(spec.search_aliases)
    ? (spec.search_aliases as unknown[]).filter((x): x is string => typeof x === "string")
    : undefined;
  const isDefault = jbool(spec, "default") || jbool(spec, "is_default");
  const hotkey = normalizeHotkey(jstr(spec, "hotkey"));

  const formSpecsRaw = Array.isArray(spec.form) ? spec.form : Array.isArray(spec.fields) ? spec.fields : [];
  const wantForm = formSpecsRaw.length > 0 || spec.form === true;

  if (wantForm) {
    const fields = formSpecsRaw.length
      ? formFields(formSpecsRaw)
      : formFields([{ key: "input", label: "Input", max_lines: 3 }]);
    return {
      Id: id,
      Type: "form",
      Name: name,
      Icon: icon,
      IsDefault: isDefault,
      PreventHideAfterAction: jbool(spec, "prevent_hide", true),
      ShowInToolbar: jbool(spec, "show_in_toolbar"),
      Hotkey: hotkey,
      SearchAliases: searchAliases,
      ContextData: actionData,
      Form: fields,
      OnSubmit: async (ctx: unknown, formCtx: Any) => {
        const p = { ...payload, form: formCtx?.Values ?? {} };
        await deps.invokePayload(ctx, p);
      },
    };
  }
  return {
    Id: id,
    Type: "execute",
    Name: name,
    Icon: icon,
    IsDefault: isDefault,
    PreventHideAfterAction: jbool(spec, "prevent_hide", false),
    ShowInToolbar: jbool(spec, "show_in_toolbar"),
    Hotkey: hotkey,
    SearchAliases: searchAliases,
    ContextData: actionData,
    Action: async (ctx: unknown) => {
      await deps.invokePayload(ctx, payload);
    },
  };
}

const TAIL_CATEGORIES = new Set(["default", "danger", "warning", "success"]);

export function tailsFromArray(v: unknown, baseDir?: string): Any[] {
  if (!Array.isArray(v)) return [];
  const out: Any[] = [];
  for (const t of v as unknown[]) {
    if (typeof t === "string") {
      out.push({ Type: "text", Text: t });
    } else if (t && typeof t === "object") {
      const o = t as Record<string, unknown>;
      const img = o.image !== undefined ? imageFromSpec(o.image, baseDir) : undefined;
      const tail: Any = {};
      if (img) {
        tail.Type = "image";
        tail.Image = img;
        if (typeof o.width === "number") tail.ImageWidth = o.width;
        if (typeof o.height === "number") tail.ImageHeight = o.height;
      } else {
        const text = joptStr(o, "text") ?? joptStr(o, "title") ?? joptStr(o, "label") ?? "";
        if (!text) continue;
        tail.Type = "text";
        tail.Text = text;
        const cat = jstr(o, "text_category") || jstr(o, "category");
        if (TAIL_CATEGORIES.has(cat)) tail.TextCategory = cat;
      }
      if (typeof o.tooltip === "string") tail.Tooltip = o.tooltip;
      const tid = jstr(o, "id");
      if (tid) tail.Id = tid;
      const cd = o.context_data ?? o.data;
      if (cd && typeof cd === "object" && !Array.isArray(cd)) tail.ContextData = dataStringMap(cd);
      out.push(tail);
    }
  }
  return out;
}

function tailsFromSpec(spec: Record<string, unknown>, baseDir?: string): Any[] {
  return tailsFromArray(spec.tails, baseDir);
}

const PAYLOAD_TYPES = new Set(["text", "url", "file", "directory", "files", "image", "custom"]);

/**
 * Result payloads for cross-plugin result actions: each entry is a string
 * (text payload) or `{ type = "text|url|file|directory|files|image|custom",
 * text/url/path/paths/title/custom_type/data }`. Without payloads,
 * LuaScripts results are invisible to other plugins' result actions
 * (including this plugin's own "Run Lua script…").
 */
export function payloadsFromSpec(v: unknown): Any[] | undefined {
  if (!Array.isArray(v) || v.length === 0) return undefined;
  const out: Any[] = [];
  for (const p of v as unknown[]) {
    if (typeof p === "string") {
      out.push({ Type: "text", Text: p });
      continue;
    }
    if (!p || typeof p !== "object" || Array.isArray(p)) continue;
    const o = p as Record<string, unknown>;
    const ty = jstr(o, "type") || jstr(o, "Type");
    if (!PAYLOAD_TYPES.has(ty)) continue;
    const payload: Any = { Type: ty };
    const custom = jstr(o, "custom_type") || jstr(o, "CustomType");
    if (custom) payload.CustomType = custom;
    const text = joptStr(o, "text") ?? joptStr(o, "Text");
    if (text !== undefined) payload.Text = text;
    const url = joptStr(o, "url") ?? joptStr(o, "URL");
    if (url !== undefined) payload.URL = url;
    const pth = joptStr(o, "path") ?? joptStr(o, "Path");
    if (pth !== undefined) payload.Path = pth;
    const paths = Array.isArray(o.paths) ? o.paths : Array.isArray(o.Paths) ? o.Paths : undefined;
    if (paths) payload.Paths = (paths as unknown[]).filter((x): x is string => typeof x === "string");
    const title = joptStr(o, "title") ?? joptStr(o, "Title");
    if (title !== undefined) payload.Title = title;
    const data = o.data ?? o.Data;
    if (data && typeof data === "object" && !Array.isArray(data)) payload.Data = data;
    out.push(payload);
  }
  return out.length ? out : undefined;
}

/**
 * Native drag-out data: `drag = "C:/file"` / `drag = { "a", "b" }` /
 * `drag = { files = {…}, prevent_hide_after_drag = true }` (alias
 * `drag_data`). Absolute paths only (the desktop shell transfers them).
 */
export function dragFromSpec(v: unknown): Any | undefined {
  if (typeof v === "string") {
    return v ? { Type: "files", Files: [v] } : undefined;
  }
  if (Array.isArray(v)) {
    const files = (v as unknown[]).filter((x): x is string => typeof x === "string" && !!x);
    return files.length ? { Type: "files", Files: files } : undefined;
  }
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    const rawFiles = Array.isArray(o.files) ? o.files : Array.isArray(o.Files) ? o.Files
      : Array.isArray(o.paths) ? o.paths : Array.isArray(o.Paths) ? o.Paths : undefined;
    const files = (rawFiles ?? []).filter((x): x is string => typeof x === "string" && !!x);
    if (!files.length) return undefined;
    const drag: Any = { Type: "files", Files: files };
    if (jbool(o, "prevent_hide_after_drag") || jbool(o, "PreventHideAfterDrag")) {
      drag.PreventHideAfterDrag = true;
    }
    return drag;
  }
  return undefined;
}

// --- widget snapshots ---------------------------------------------------------
// WidgetSnapshot fields accept snake_case (Lua style) or PascalCase (host
// style); charts/series keep the host PascalCase WoxView shape (pass
// `chart = { type = "line-chart", Series = {…} }` or `raw = {…}` for a full
// host-shaped snapshot). Widget icons are strings (emoji or image spec
// data) in the SDK shape.

function wStr(o: Record<string, unknown>, snake: string, pascal: string): string | undefined {
  const v = o[snake] ?? o[pascal];
  return typeof v === "string" ? v : v === undefined || v === null ? undefined : String(v);
}
function wNum(o: Record<string, unknown>, snake: string, pascal: string): number | undefined {
  const v = o[snake] ?? o[pascal];
  return typeof v === "number" ? v : undefined;
}
function wIconStr(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    const d = joptStr(o, "data") ?? joptStr(o, "ImageData") ?? joptStr(o, "emoji") ?? joptStr(o, "url");
    return d ? d : undefined;
  }
  return undefined;
}
function wSpans(v: unknown): Any[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: Any[] = [];
  for (const s of v as unknown[]) {
    if (typeof s === "string") out.push({ Text: s });
    else if (s && typeof s === "object") {
      const o = s as Record<string, unknown>;
      const span: Any = {};
      const text = wStr(o, "text", "Text"); if (text !== undefined) span.Text = text;
      const icon = wIconStr(o.icon ?? o.Icon); if (icon !== undefined) span.Icon = icon;
      const tint = o.icon_tint ?? o.IconTint; if (tint !== undefined) span.IconTint = tint;
      const color = o.color ?? o.Color; if (color !== undefined) span.Color = color;
      const tooltip = wStr(o, "tooltip", "Tooltip"); if (tooltip !== undefined) span.Tooltip = tooltip;
      const tone = wStr(o, "tone", "Tone"); if (tone !== undefined) span.Tone = tone;
      out.push(span);
    }
  }
  return out;
}
function wMetric(m: unknown): Any | undefined {
  if (!m || typeof m !== "object" || Array.isArray(m)) return undefined;
  const o = m as Record<string, unknown>;
  const out: Any = {};
  const id = wStr(o, "id", "Id"); if (id !== undefined) out.Id = id;
  const label = wStr(o, "label", "Label"); if (label !== undefined) out.Label = label;
  const value = wStr(o, "value", "Value"); if (value !== undefined) out.Value = value;
  const unit = wStr(o, "unit", "Unit"); if (unit !== undefined) out.Unit = unit;
  const subtitle = wStr(o, "subtitle", "Subtitle"); if (subtitle !== undefined) out.Subtitle = subtitle;
  const icon = wIconStr(o.icon ?? o.Icon); if (icon !== undefined) out.Icon = icon;
  const fraction = wNum(o, "fraction", "Fraction"); if (fraction !== undefined) out.Fraction = fraction;
  const style = wStr(o, "style", "Style"); if (style !== undefined) out.Style = style;
  if (o.is_stale === true || o.IsStale === true) out.IsStale = true;
  const tooltip = wStr(o, "tooltip", "Tooltip"); if (tooltip !== undefined) out.Tooltip = tooltip;
  // WoxViewColor values pass through untouched (already plain data here).
  const color = o.color ?? o.Color; if (color !== undefined) out.Color = color;
  const tint = o.icon_tint ?? o.IconTint; if (tint !== undefined) out.IconTint = tint;
  const accs = wSpans(o.accessories ?? o.Accessories); if (accs) out.Accessories = accs;
  const aids = o.action_ids ?? o.ActionIds;
  if (Array.isArray(aids)) out.ActionIds = aids.filter((x): x is string => typeof x === "string");
  return out;
}
function wClock(o: Record<string, unknown>): Any {
  const out: Any = {};
  const elapsed = wNum(o, "elapsed_ms", "ElapsedMs"); if (elapsed !== undefined) out.ElapsedMs = elapsed;
  const duration = wNum(o, "duration_ms", "DurationMs"); if (duration !== undefined) out.DurationMs = duration;
  const observed = wNum(o, "observed_at_ms", "ObservedAtMs"); if (observed !== undefined) out.ObservedAtMs = observed;
  if (o.running === true || o.Running === true) out.Running = true;
  if (o.countdown === true || o.Countdown === true) out.Countdown = true;
  const ends = wNum(o, "ends_at_ms", "EndsAtMs"); if (ends !== undefined) out.EndsAtMs = ends;
  const started = wNum(o, "started_at_ms", "StartedAtMs"); if (started !== undefined) out.StartedAtMs = started;
  const paused = wNum(o, "paused_at_ms", "PausedAtMs"); if (paused !== undefined) out.PausedAtMs = paused;
  const subtitle = wStr(o, "subtitle", "Subtitle"); if (subtitle !== undefined) out.Subtitle = subtitle;
  const color = o.color ?? o.Color; if (color !== undefined) out.Color = color;
  return out;
}

export function widgetSnapshotFromSpec(out: unknown, instanceId: string): Any {
  const snap: Any = { InstanceId: instanceId };
  if (!out || typeof out !== "object" || Array.isArray(out)) {
    snap.Error = "on_widget_snapshot returned no snapshot table";
    return snap;
  }
  const o = out as Record<string, unknown>;
  const raw = o.raw ?? o.Raw;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    Object.assign(snap, raw as Record<string, unknown>);
    snap.InstanceId = instanceId;
    return snap;
  }
  const updated = wNum(o, "updated_at_ms", "UpdatedAtMs");
  if (updated !== undefined) snap.UpdatedAtMs = updated;
  const title = wStr(o, "title", "Title"); if (title !== undefined) snap.Title = title;
  const titleIcon = wIconStr(o.title_icon ?? o.TitleIcon); if (titleIcon !== undefined) snap.TitleIcon = titleIcon;
  const gaugeStyle = wStr(o, "gauge_style", "GaugeStyle"); if (gaugeStyle !== undefined) snap.GaugeStyle = gaugeStyle;
  const layout = wStr(o, "list_layout", "ListLayout"); if (layout !== undefined) snap.ListLayout = layout;
  const err = wStr(o, "error", "Error"); if (err !== undefined && err) snap.Error = err;
  const cardIds = o.card_action_ids ?? o.CardActionIds;
  if (Array.isArray(cardIds)) snap.CardActionIds = cardIds.filter((x): x is string => typeof x === "string");
  const empty = o.empty_state ?? o.EmptyState;
  if (empty && typeof empty === "object" && !Array.isArray(empty)) {
    const e = empty as Record<string, unknown>;
    const es: Any = { Title: wStr(e, "title", "Title") ?? "" };
    const sub = wStr(e, "subtitle", "Subtitle"); if (sub !== undefined) es.Subtitle = sub;
    const icon = wIconStr(e.icon ?? e.Icon); if (icon !== undefined) es.Icon = icon;
    const tint = e.icon_tint ?? e.IconTint; if (tint !== undefined) es.IconTint = tint;
    snap.EmptyState = es;
  }
  for (const [snake, pascal] of [["stats", "Stats"], ["gauges", "Gauges"]] as const) {
    const arr = o[snake] ?? o[pascal];
    if (Array.isArray(arr)) {
      const converted = (arr as unknown[]).map(wMetric).filter(Boolean);
      if (converted.length) snap[pascal] = converted;
    }
  }
  const items = o.items ?? o.Items;
  if (Array.isArray(items)) {
    snap.Items = (items as unknown[]).flatMap((it) => {
      if (!it || typeof it !== "object" || Array.isArray(it)) return [];
      const io = it as Record<string, unknown>;
      const item: Any = { Title: wStr(io, "title", "Title") ?? "" };
      const sub = wStr(io, "subtitle", "Subtitle"); if (sub !== undefined) item.Subtitle = sub;
      const sc = io.subtitle_color ?? io.SubtitleColor; if (sc !== undefined) item.SubtitleColor = sc;
      const icon = wIconStr(io.icon ?? io.Icon); if (icon !== undefined) item.Icon = icon;
      const tint = io.icon_tint ?? io.IconTint; if (tint !== undefined) item.IconTint = tint;
      const tip = wStr(io, "icon_tooltip", "IconTooltip"); if (tip !== undefined) item.IconTooltip = tip;
      const acc = wStr(io, "accessory", "Accessory"); if (acc !== undefined) item.Accessory = acc;
      const accs = wSpans(io.accessories ?? io.Accessories); if (accs) item.Accessories = accs;
      const id = wStr(io, "id", "Id"); if (id !== undefined) item.Id = id;
      const aid = wStr(io, "action_id", "ActionId"); if (aid !== undefined) item.ActionId = aid;
      const aids = io.action_ids ?? io.ActionIds;
      if (Array.isArray(aids)) item.ActionIds = aids.filter((x): x is string => typeof x === "string");
      return [item];
    });
  }
  const status = o.status ?? o.Status;
  if (typeof status === "string") snap.Status = { Title: status };
  else if (status && typeof status === "object" && !Array.isArray(status)) {
    const so = status as Record<string, unknown>;
    const st: Any = { Title: wStr(so, "title", "Title") ?? "" };
    const desc = wStr(so, "description", "Description"); if (desc !== undefined) st.Description = desc;
    snap.Status = st;
  }
  const timer = o.timer ?? o.Timer;
  if (timer && typeof timer === "object" && !Array.isArray(timer)) snap.Timer = wClock(timer as Record<string, unknown>);
  const media = o.media ?? o.Media;
  if (media && typeof media === "object" && !Array.isArray(media)) {
    const mo = media as Record<string, unknown>;
    const med: Any = { Title: wStr(mo, "title", "Title") ?? "" };
    const sub = wStr(mo, "subtitle", "Subtitle"); if (sub !== undefined) med.Subtitle = sub;
    const cover = wIconStr(mo.cover ?? mo.Cover); if (cover !== undefined) med.Cover = cover;
    const appIcon = wIconStr(mo.app_icon ?? mo.AppIcon); if (appIcon !== undefined) med.AppIcon = appIcon;
    const pos = mo.position ?? mo.Position;
    if (pos && typeof pos === "object" && !Array.isArray(pos)) med.Position = wClock(pos as Record<string, unknown>);
    for (const [s, p] of [["play_pause_action_id", "PlayPauseActionId"], ["previous_action_id", "PreviousActionId"], ["next_action_id", "NextActionId"]] as const) {
      const v = wStr(mo, s, p); if (v !== undefined) med[p] = v;
    }
    snap.Media = med;
  }
  // Charts keep the host PascalCase WoxView shape verbatim.
  const chart = o.chart ?? o.Chart;
  if (chart && typeof chart === "object") snap.Chart = chart;
  const charts = o.charts ?? o.Charts;
  if (Array.isArray(charts)) snap.Charts = charts;
  const pages = o.chart_pages ?? o.ChartPages;
  if (Array.isArray(pages)) snap.ChartPages = pages;
  const actions = o.actions ?? o.Actions;
  if (Array.isArray(actions)) {
    snap.Actions = (actions as unknown[]).flatMap((a) => {
      if (!a || typeof a !== "object" || Array.isArray(a)) return [];
      const ao = a as Record<string, unknown>;
      const act: Any = { Id: wStr(ao, "id", "Id") ?? "", Title: wStr(ao, "title", "Title") ?? "" };
      const tt = wStr(ao, "toolbar_title", "ToolbarTitle"); if (tt !== undefined) act.ToolbarTitle = tt;
      const aliases = ao.search_aliases ?? ao.SearchAliases;
      if (Array.isArray(aliases)) act.SearchAliases = aliases.filter((x): x is string => typeof x === "string");
      return act.Id ? [act] : [];
    });
  }
  const titleAccs = wSpans(o.title_accessory ?? o.TitleAccessory);
  if (titleAccs) snap.TitleAccessory = titleAccs;
  return snap;
}

export const RESTORE_SPEC_KEY = "__wox_restore_spec";

function restoreSnapshotData(spec: Record<string, unknown>, inv: Invocation): Record<string, string> {
  try {
    const snapshot = JSON.stringify(spec);
    if (snapshot.length > 32_768) {
      lint(`restore_cache snapshot too large (${snapshot.length} bytes), skipped (script=${inv.label})`);
      return {};
    }
    return { [RESTORE_SPEC_KEY]: snapshot };
  } catch {
    return {};
  }
}

export function resultFromSpec(
  deps: ResultDeps,
  inv: Invocation,
  spec: Record<string, unknown>,
  idx: number,
): Any | undefined {
  const title = joptStr(spec, "title") ?? joptStr(spec, "text") ?? joptStr(spec, "name");
  if (!title) {
    lint(`result without a title dropped (script=${inv.label}, command=${inv.command})`);
    return undefined;
  }
  if (typeof spec.score === "number" && spec.score > 0 && spec.score < 1_000_000) {
    lint(`explicit score ${spec.score} is below the 1,000,000 boost floor and will be flattened in global search (script=${inv.label})`);
  }
  const iconSpec = spec.icon as Record<string, unknown> | string | undefined;
  const iconUrl = typeof iconSpec === "string"
    ? (iconSpec.startsWith("url:") ? iconSpec.slice(4) : "")
    : typeof iconSpec?.data === "string" && jstr(iconSpec, "type") === "url"
      ? (iconSpec.data as string)
      : "";
  if (/\.ico($|[?#])/i.test(iconUrl)) {
    lint(`url icon serves .ico, which does not decode for result icons; use PNG or inline base64 instead (script=${inv.label}): ${iconUrl}`);
  }
  const subtitle =
    joptStr(spec, "subtitle") ?? joptStr(spec, "sub_title") ?? joptStr(spec, "description") ?? "";
  const id = joptStr(spec, "id") ?? `lua:${inv.label}:${inv.command}:${idx}`;
  const identityKey =
    joptStr(spec, "identity_key") ??
    joptStr(spec, "identity") ??
    `lua:${inv.label}:${inv.command}:${id}`;
  const resultData = dataStringMap(spec.data ?? spec.context_data);

  const actions: Any[] = [];
  if (Array.isArray(spec.actions)) {
    (spec.actions as unknown[]).forEach((aspec, i) => {
      if (aspec && typeof aspec === "object") {
        const a = buildAction(deps, inv, resultData, title, subtitle, id, aspec as Record<string, unknown>, i);
        if (a) actions.push(a);
      }
    });
  }
  if (actions.length === 0) {
    const isUrl = typeof spec.url === "string";
    const payload: Record<string, unknown> = isUrl
      ? { builtin: { open_url: spec.url } }
      : { builtin: { copy: joptStr(spec, "copy") ?? title } };
    actions.push({
      Id: isUrl ? "open" : "copy",
      Type: "execute",
      Name: isUrl ? "Open" : "Copy",
      IsDefault: true,
      Action: async (ctx: unknown) => {
        await deps.invokePayload(ctx, payload);
      },
    });
  } else if (!actions.some((a) => a.IsDefault)) {
    actions[0] = { ...actions[0], IsDefault: true };
  }

  const result: Any = {
    Id: id,
    Title: title,
    SubTitle: subtitle,
    Icon: imageFromSpec(spec.icon, inv.scriptDir) ?? { ImageType: "emoji", ImageData: "🌙" },
    IconShowContainer: jbool(spec, "icon_show_container"),
    Score: typeof spec.score === "number" ? spec.score : 0,
    IdentityKey: identityKey,
    Actions: actions,
    Tails: tailsFromSpec(spec, inv.scriptDir),
    ContextData: resultData,
  };
  if (typeof spec.group === "string" && spec.group) {
    result.Group = spec.group;
    result.GroupScore = typeof spec.group_score === "number" ? spec.group_score : 0;
  } else if (spec.group && typeof spec.group === "object") {
    const g = spec.group as Record<string, unknown>;
    const gname = jstr(g, "name") || jstr(g, "title");
    if (gname) {
      result.Group = gname;
      result.GroupScore = typeof g.score === "number" ? g.score : 0;
    }
  }
  const payloads = payloadsFromSpec(spec.payloads);
  if (payloads) result.Payloads = payloads;
  const drag = dragFromSpec(spec.drag ?? spec.drag_data);
  if (drag) result.DragData = drag;
  if (spec.preview && typeof spec.preview === "object") {
    const p = previewFromSpec(spec.preview, inv.scriptDir);
    if (p) {
      if (p.PreviewType === "woxview") {
        const inv2 = inv;
        p.OnWoxViewEvent = async (ctx: unknown, ev: Any) => {
          await deps.runHook(ctx, inv2.source, inv2.label, inv2.command, "on_preview_event", [{
            handler: ev?.Handler ?? ev?.handler ?? "",
            key: ev?.Key ?? ev?.key ?? "",
            args: ev?.Args ?? ev?.args ?? null,
            type: ev?.Type ?? ev?.type ?? "",
            result_id: "",
            document_id: p.WoxViewID ?? "",
          }]);
        };
      }
      result.Preview = p;
    }
  }
  if (inv.scriptId) {
    result.Restore = {
      Data: {
        ...resultData,
        script_id: inv.scriptId,
        command: inv.command,
        identity: identityKey,
        q: JSON.stringify(inv.queryJson),
        // Opt-in (`restore_cache = true` on the result): snapshot the whole
        // result spec so restore can rebuild it verbatim without the script
        // maintaining a separate on_restore + flattened data schema.
        ...(jbool(spec, "restore_cache") ? restoreSnapshotData(spec, inv) : {}),
      },
      Dynamic: jbool(spec, "dynamic"),
      ExcludeFromHomepage: jbool(spec, "exclude_from_homepage"),
    };
  }
  return result;
}

function refinementsFromSpec(v: unknown, baseDir?: string): Any[] {
  if (!Array.isArray(v)) return [];
  const out: Any[] = [];
  for (const r of v as Record<string, unknown>[]) {
    const id = jstr(r, "id");
    if (!id) continue;
    const title = jstr(r, "title") || jstr(r, "label");
    const options = Array.isArray(r.options)
      ? (r.options as Record<string, unknown>[]).map((o) => {
          const opt: Any = {
            Value: jstr(o, "value"),
            Title: jstr(o, "title") || jstr(o, "label"),
          };
          const icon = o.icon !== undefined ? imageFromSpec(o.icon, baseDir) : undefined;
          if (icon) opt.Icon = icon;
          if (Array.isArray(o.keywords)) opt.Keywords = (o.keywords as unknown[]).filter((x) => typeof x === "string");
          if (typeof o.count === "number") opt.Count = o.count;
          return opt;
        })
      : [];
    const type = jstr(r, "type");
    out.push({
      Id: id,
      Title: title,
      Type: type === "multiSelect" || type === "toggle" || type === "sort" ? type : "singleSelect",
      Options: options,
      DefaultValue: Array.isArray(r.default_value)
        ? (r.default_value as unknown[]).filter((x) => typeof x === "string")
        : undefined,
      Hotkey: normalizeHotkey(jstr(r, "hotkey")) ?? "",
      Persist: jbool(r, "persist"),
    });
  }
  return out;
}

function layoutFromSpec(v: unknown, baseDir?: string): Any | undefined {
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  const layout: Any = {};
  if (o.grid && typeof o.grid === "object") {
    const g = o.grid as Record<string, unknown>;
    layout.GridLayout = {
      Columns: typeof g.columns === "number" ? g.columns : 4,
      AspectRatio: typeof g.aspect_ratio === "number" ? g.aspect_ratio : 1,
      ShowTitle: jbool(g, "show_title", true),
      ItemPadding: typeof g.item_padding === "number" ? g.item_padding : 6,
      ItemMargin: typeof g.item_margin === "number" ? g.item_margin : 6,
    };
  }
  const ratio = typeof o.preview_width_ratio === "number" ? o.preview_width_ratio
    : typeof o.result_preview_width_ratio === "number" ? o.result_preview_width_ratio : undefined;
  if (ratio !== undefined) layout.ResultPreviewWidthRatio = ratio;
  const icon = o.icon !== undefined ? imageFromSpec(o.icon, baseDir) : undefined;
  if (icon) layout.Icon = icon;
  return layout;
}

/**
 * Positional ordering guarantee: core sorts results by Score descending
 * and breaks equal scores by title length (returned order carries no
 * weight downstream). Scale authored scores by (n+1) and subtract the
 * returned index, so authored ordering stays primary while returned
 * order breaks every tie -- absent/equal scores become strictly
 * descending by position. Returns null (leave scores untouched) when
 * the multiplication could overflow safe-integer range.
 */
function positionalScores(values: number[]): number[] | null {
  const n = values.length;
  if (n <= 1) return null;
  const mult = n + 1;
  let maxAbs = 0;
  for (const v of values) maxAbs = Math.max(maxAbs, Math.abs(v));
  if (maxAbs * mult > 1e15) return null;
  return values.map((v, i) => v * mult - i);
}

function applyPositionalScores(results: Any[]): void {
  const transformed = positionalScores(results.map((r) => (typeof r.Score === "number" ? r.Score : 0)));
  if (transformed) results.forEach((r, i) => { r.Score = transformed[i]; });

  const groupOrder: string[] = [];
  const groupValues = new Map<string, number>();
  for (const r of results) {
    if (typeof r.Group === "string" && r.Group && !groupValues.has(r.Group)) {
      groupOrder.push(r.Group);
      groupValues.set(r.Group, typeof r.GroupScore === "number" ? r.GroupScore : 0);
    }
  }
  const groupTransformed = positionalScores(groupOrder.map((g) => groupValues.get(g) ?? 0));
  if (groupTransformed) {
    const byGroup = new Map(groupOrder.map((g, i) => [g, groupTransformed[i]]));
    for (const r of results) {
      if (typeof r.Group === "string" && byGroup.has(r.Group)) r.GroupScore = byGroup.get(r.Group);
    }
  }
}

export function buildResponse(
  deps: ResultDeps,
  inv: Invocation,
  output: unknown,
): Any {
  let resultsSpec: unknown = [];
  let refinementsSpec: unknown = null;
  let layoutSpec: unknown = null;
  let previewSpec: unknown = null;
  if (Array.isArray(output)) {
    resultsSpec = output;
  } else if (output && typeof output === "object") {
    const o = output as Record<string, unknown>;
    if ("results" in o) {
      resultsSpec = o.results ?? [];
      refinementsSpec = o.refinements ?? null;
      layoutSpec = o.layout ?? null;
      previewSpec = o.plugin_preview ?? null;
    } else if ("title" in o || "text" in o) {
      resultsSpec = [o];
    }
  } else if (typeof output === "string") {
    resultsSpec = [{ title: output }];
  }

  const results: Any[] = [];
  if (Array.isArray(resultsSpec)) {
    (resultsSpec as unknown[]).forEach((item, idx) => {
      if (item && typeof item === "object") {
        const r = resultFromSpec(deps, inv, item as Record<string, unknown>, idx);
        if (r) {
          // Additive boost: explicitly invoked commands float above other
          // plugins' results, while authored score *differences* (the
          // script's ordering) are preserved instead of flattened to one
          // shared floor.
          if (inv.boostScore > 0) r.Score = inv.boostScore + (r.Score ?? 0);
          results.push(r);
        }
      }
    });
  }
  applyPositionalScores(results);
  const response: Any = { Results: results };
  const refinements = refinementsFromSpec(refinementsSpec, inv.scriptDir);
  if (refinements.length) response.Refinements = refinements;
  const layout = layoutFromSpec(layoutSpec, inv.scriptDir);
  if (layout) response.Layout = layout;
  if (previewSpec && typeof previewSpec === "object") {
    const p = previewFromSpec(previewSpec, inv.scriptDir);
    if (p) {
      if (p.PreviewType === "woxview") {
        const inv2 = inv;
        p.OnWoxViewEvent = async (ctx: unknown, ev: Any) => {
          await deps.runHook(ctx, inv2.source, inv2.label, inv2.command, "on_preview_event", [{
            handler: ev?.Handler ?? ev?.handler ?? "",
            key: ev?.Key ?? ev?.key ?? "",
            args: ev?.Args ?? ev?.args ?? null,
            type: ev?.Type ?? ev?.type ?? "",
          }]);
        };
      }
      response.PluginPreview = p;
    }
  }
  return response;
}

export function errorResult(title: string, err: string, api: Any, ctx: unknown): Any {
  return {
    Title: title,
    SubTitle: truncate(err, 160),
    Icon: { ImageType: "emoji", ImageData: "⚠" },
    Preview: { PreviewType: "text", PreviewData: err },
    Actions: [
      {
        Id: "copy_error",
        Type: "execute",
        Name: "Copy Error",
        IsDefault: true,
        Action: async (c: unknown) => {
          await api.Copy(c, { type: "text", text: err });
        },
      },
    ],
  };
}

export function emptyResult(title: string, subtitle: string, icon: string): Any {
  return {
    Title: title,
    SubTitle: subtitle,
    Icon: { ImageType: "emoji", ImageData: icon },
  };
}

// --- built-in views -----------------------------------------------------------

export const SCRIPT_TEMPLATE = `-- Describe your command; it appears under \`lua <name>\`.
return {
  name = "mycommand",
  description = "What it does",
  global = false, -- true: also callable without the \`lua\` prefix

  on_query = function(q)
    -- q.args: word array, q:rest(): args joined, q.search: args string
    return {
      {
        title = "Hello from Lua",
        subtitle = q:rest(),
        copy = "hello", -- Enter copies this (implicit action)
      },
    }
  end,
}
`;

export function sanitizeScriptName(raw: string): string {
  const trimmed = raw.trim().replace(/\.lua$/i, "");
  const out = trimmed.replace(/[^A-Za-z0-9_-]/g, "-").replace(/^-+|-+$/g, "");
  return [...out].slice(0, 64).join("");
}

export interface BuiltinDeps extends ResultDeps {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any;
  dataDir: string;
  pluginDir: string;
  onSaved: () => Promise<void>;
}

export function commandListing(
  deps: BuiltinDeps,
  cfg: PluginSettings,
  registry: Registry,
  words: string[],
): Any[] {
  const needles = words.map((w) => w.toLowerCase());
  const items: Any[] = [];
  for (const meta of registry.commands) {
    if (meta.hidden) continue;
    if (!visibleInListing(meta, needles)) continue;
    const script = registry.scripts.find((s) => s.id === meta.scriptId);
    if (!script) continue;
    items.push(commandResult(deps, cfg, meta, script));
    if (items.length >= cfg.maxResults) break;
  }
  if (items.length === 0) {
    if (registry.scripts.length === 0 && registry.errors.length === 0) {
      return setupResults(deps, cfg);
    }
    items.push(
      emptyResult("No Lua commands found", "Try `lua list`, or create a script with `lua new`", "🌙"),
      newScriptResult(deps, "mycommand"),
    );
  }
  return items;
}

function commandSubtitle(meta: CommandMeta, script: DiscoveredScript): string {
  const subtitleParts: string[] = [];
  if (meta.description) subtitleParts.push(meta.description);
  if (meta.global) subtitleParts.push(`global: \`${meta.name} …\``);
  subtitleParts.push(`${script.stem} (${script.origin})`);
  return subtitleParts.join(" · ");
}

function commandPreviewData(meta: CommandMeta, script: DiscoveredScript): string {
  return `# ${meta.name}\n\n${meta.description || "No description."}\n\n- Script: \`${script.stem}.lua\` (${script.origin})\n- Global: ${meta.global ? "yes" : "no"}\n- match_exact: ${meta.match_exact ? "yes" : "no"}`;
}

function commandResult(
  deps: BuiltinDeps,
  cfg: PluginSettings,
  meta: CommandMeta,
  script: DiscoveredScript,
): Any {
  const actions: Any[] = [
    {
      Id: "run_command",
      Type: "execute",
      Name: "Run command",
      IsDefault: true,
      PreventHideAfterAction: true,
      Action: async (ctx: unknown) => {
        await deps.api.ChangeQuery(ctx, { QueryType: "input", QueryText: `lua ${meta.name} ` });
      },
    },
    {
      Id: "copy_name",
      Type: "execute",
      Name: "Copy command name",
      Action: async (ctx: unknown) => {
        await deps.api.Copy(ctx, { type: "text", text: `lua ${meta.name}` });
      },
    },
  ];
  if (script.id.startsWith("data:")) {
    actions.push(editScriptAction(deps, script));
    const removeExample = removeExampleScriptAction(deps, script);
    if (removeExample) actions.push(removeExample);
  } else if (cfg.scriptsDir) {
    const dir = cfg.scriptsDir;
    actions.push({
      Id: "open_folder",
      Type: "execute",
      Name: "Open scripts folder",
      Action: async () => {
        openFolderNative(dir);
      },
    });
  }
  return {
    Id: `lua-cmd-${meta.name}`,
    Title: meta.aliases.length ? `${meta.name} (${meta.aliases.join(", ")})` : meta.name,
    SubTitle: commandSubtitle(meta, script),
    Icon: imageFromSpec(meta.icon, scriptDirOf(script, deps.dataDir)) ?? { ImageType: "emoji", ImageData: "🌙" },
    IdentityKey: `lua:cmd:${meta.name}`,
    Group: `${script.stem}.lua`,
    GroupScore: 0,
    Actions: actions,
    Preview: {
      PreviewType: "markdown",
      PreviewData: commandPreviewData(meta, script),
    },
  };
}

// --- global prefix completions -------------------------------------------
//
// While a global command's first word is still being typed, the exact-match
// dispatch in index.ts finds nothing and the command is invisible — scripts
// used to work around this with per-prefix aliases. Instead the host offers
// matching global commands as completion rows here: no script code runs, so
// there is no per-keystroke script cost, and Enter completes the typed word
// into the scoped invocation (`swi…` -> `lua switchrs `). Commands already
// registered as runtime trigger keywords are skipped here: core's indicator
// plugin offers those itself while typing, and emitting ours too would
// duplicate the entry. This row is the fallback for commands whose
// registration failed or dynamic triggers are disabled.

/** Minimum typed prefix length for global completions (1-char prefixes are noise). */
export const GLOBAL_PREFIX_MIN_LENGTH = 2;
/** Completions finish the word being typed; they are not a browsing list. */
const GLOBAL_PREFIX_MAX_COMPLETIONS = 10;

function completionResult(deps: BuiltinDeps, meta: CommandMeta, script: DiscoveredScript): Any {
  return {
    Id: `lua-cmd-${meta.name}`,
    Title: meta.name,
    SubTitle: commandSubtitle(meta, script),
    Icon: imageFromSpec(meta.icon, scriptDirOf(script, deps.dataDir)) ?? { ImageType: "emoji", ImageData: "🌙" },
    // Same tier as an explicitly invoked command's results; Wox's global
    // score clamp applies downstream regardless.
    Score: 1000000,
    IdentityKey: `lua:cmd:${meta.name}`,
    Group: `${script.stem}.lua`,
    GroupScore: 0,
    Actions: [
      {
        Id: "complete_command",
        Type: "execute",
        Name: "Complete command",
        IsDefault: true,
        PreventHideAfterAction: true,
        Action: async (ctx: unknown) => {
          await deps.api.ChangeQuery(ctx, { QueryType: "input", QueryText: `lua ${meta.name} ` });
        },
      },
      {
        Id: "copy_name",
        Type: "execute",
        Name: "Copy command name",
        Action: async (ctx: unknown) => {
          await deps.api.Copy(ctx, { type: "text", text: meta.name });
        },
      },
    ],
    Preview: {
      PreviewType: "markdown",
      PreviewData: commandPreviewData(meta, script),
    },
  };
}

export function globalPrefixCompletions(
  deps: BuiltinDeps,
  cfg: PluginSettings,
  registry: Registry,
  word: string,
  /** Lowercased trigger keywords successfully registered with Wox for
   *  global commands. Those are offered by core's indicator plugin while
   *  typing, so our own completion for them would duplicate the entry. */
  registeredKeywords?: ReadonlySet<string>,
): Any[] {
  const needle = word.trim().toLowerCase();
  if (needle.length < GLOBAL_PREFIX_MIN_LENGTH) return [];
  const cap = Math.min(cfg.maxResults, GLOBAL_PREFIX_MAX_COMPLETIONS);
  const items: Any[] = [];
  for (const meta of registry.commands) {
    if (!meta.global || meta.hidden || meta.match_exact || !meta.hasOnQuery) continue;
    const words = [meta.name, ...meta.aliases];
    if (registeredKeywords && words.some((w) => registeredKeywords.has(w.toLowerCase()))) {
      continue;
    }
    // Proper prefix only: an exact name/alias match is dispatched to
    // on_query by the caller, never completed.
    if (!words.some((w) => {
      const lw = w.toLowerCase();
      return lw.length > needle.length && lw.startsWith(needle);
    })) continue;
    const script = registry.scripts.find((s) => s.id === meta.scriptId);
    if (!script) continue;
    items.push(completionResult(deps, meta, script));
    if (items.length >= cap) break;
  }
  return items;
}

export function openFolderNative(dir: string) {
  const platform = process.platform;
  const cmd = platform === "win32" ? "explorer.exe" : platform === "darwin" ? "open" : "xdg-open";
  const child = spawn(cmd, [dir], { detached: true, stdio: "ignore" });
  child.unref();
}

export function editScriptAction(deps: BuiltinDeps, script: DiscoveredScript): Any {
  const relPath = script.id.startsWith("data:") ? script.id.slice("data:".length) : "";
  const isData = relPath.startsWith("scripts/");
  return {
    Id: "edit_script",
    Type: "form",
    Name: "Edit in Wox…",
    PreventHideAfterAction: true,
    Form: formFields([{ key: "code", label: "Lua code", default: script.source, max_lines: 40 }]),
    OnSubmit: async (ctx: unknown, formCtx: Any) => {
      void ctx;
      if (!isData) {
        await deps.api.ShowToastMsg(ctx, { Message: "Folder scripts are read-only here — edit the file in your editor" });
        return;
      }
      const code = String(formCtx?.Values?.code ?? "");
      try {
        const full = path.join(deps.dataDir, relPath);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, code);
        await deps.api.ShowToastMsg(ctx, { Message: `Saved ${script.stem}.lua` });
        await deps.onSaved();
      } catch (e) {
        await deps.api.ShowToastMsg(ctx, { Message: `Could not save script: ${String(e)}` });
      }
    },
  };
}

/** "Remove example script" action for a Wox-managed script that is still
 *  an untouched seeded example (stem matches and content is identical to
 *  the shipped example). A modified example is the user's own script by
 *  then, so it gets no remove action. Deleting goes through onSaved (the
 *  next query rescans) and jumps back to `lua list` so the row is gone
 *  immediately. */
export function removeExampleScriptAction(deps: BuiltinDeps, script: DiscoveredScript): Any | null {
  if (!(EXAMPLE_STEMS as readonly string[]).includes(script.stem)) return null;
  const relPath = script.id.startsWith("data:") ? script.id.slice("data:".length) : "";
  if (!relPath.startsWith("scripts/")) return null;
  try {
    const shipped = fs.readFileSync(path.join(deps.pluginDir, "examples", `${script.stem}.lua`), "utf-8");
    if (shipped !== script.source) return null;
  } catch { /* shipped example unavailable in this package; stem match suffices */ }
  const full = path.join(deps.dataDir, relPath);
  return {
    Id: "remove_example_script",
    Type: "execute",
    Name: "Remove example script",
    PreventHideAfterAction: true,
    Action: async (ctx: unknown) => {
      try {
        fs.unlinkSync(full);
        await deps.api.ShowToastMsg(ctx, { Message: `Removed example script ${script.stem}.lua` });
      } catch (e) {
        await deps.api.ShowToastMsg(ctx, { Message: `Could not remove example script: ${String(e)}` });
        return;
      }
      await deps.onSaved();
      try {
        await deps.api.ChangeQuery(ctx, { QueryType: "input", QueryText: "lua list" });
      } catch { /* ignore */ }
    },
  };
}

export function newScriptResult(deps: BuiltinDeps, initialName: string): Any {
  return {
    Title: "New Lua script",
    SubTitle: "Write a command in Lua — saved to this plugin's data folder",
    Icon: { ImageType: "emoji", ImageData: "🌙" },
    Preview: {
      PreviewType: "markdown",
      PreviewData: "# New Lua script\n\nScripts return a spec table with an `on_query(q)` function that returns result tables. See `lua help` for the full API cheat sheet.",
    },
    Actions: [
      {
        Id: "create_script",
        Type: "form",
        Name: "Create script",
        IsDefault: true,
        PreventHideAfterAction: true,
        Form: formFields([
          { key: "name", label: "Command name", default: initialName, max_lines: 1 },
          { key: "code", label: "Lua code", default: SCRIPT_TEMPLATE, max_lines: 24 },
        ]),
        OnSubmit: async (ctx: unknown, formCtx: Any) => {
          const stem = sanitizeScriptName(String(formCtx?.Values?.name ?? ""));
          const code = String(formCtx?.Values?.code ?? "");
          if (!stem || !code.trim()) {
            await deps.api.ShowToastMsg(ctx, { Message: "LuaScripts: name and code are required" });
            return;
          }
          try {
            const dir = path.join(deps.dataDir, "scripts");
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, `${stem}.lua`), code);
            await deps.api.ShowToastMsg(ctx, { Message: `Created lua ${stem}` });
            await deps.onSaved();
          } catch (e) {
            await deps.api.ShowToastMsg(ctx, { Message: `Could not create script: ${String(e)}` });
          }
        },
      },
    ],
  };
}

export function setupResults(deps: BuiltinDeps, cfg: PluginSettings): Any[] {
  const items: Any[] = [
    {
      Title: "No Lua scripts yet",
      SubTitle: "Create a custom command in Lua — it takes a minute",
      Icon: { ImageType: "emoji", ImageData: "🌙" },
      Preview: {
        PreviewType: "markdown",
        PreviewData: "# LuaScripts\n\nCustom Wox commands written in Lua. Create commands with actions, previews, forms, HTTP, clipboard, files, alarms, downloads — the whole Wox API is available as `wox.*` in Lua.\n\n- `lua new` — create a script in Wox\n- `lua help` — cheat sheet\n- Settings → *Scripts folder* — also load `.lua` files from your own folder",
      },
      Actions: [
        {
          Id: "restore_examples",
          Type: "execute",
          Name: "Restore example scripts",
          IsDefault: true,
          PreventHideAfterAction: true,
          Action: async (ctx: unknown) => {
            let wrote = 0;
            for (const stem of EXAMPLE_STEMS) {
              try {
                const src = fs.readFileSync(path.join(deps.pluginDir, "examples", `${stem}.lua`), "utf-8");
                const dir = path.join(deps.dataDir, "scripts");
                fs.mkdirSync(dir, { recursive: true });
                fs.writeFileSync(path.join(dir, `${stem}.lua`), src);
                wrote++;
              } catch { /* missing example */ }
            }
            await deps.api.ShowToastMsg(ctx, { Message: `Restored ${wrote} example script(s)` });
            await deps.onSaved();
          },
        },
      ],
    },
    newScriptResult(deps, "mycommand"),
  ];
  if (!cfg.scriptsDir) {
    items.push(emptyResult(
      "Tip: load scripts from a folder",
      "Set *Scripts folder* in the plugin settings to load .lua files from your own directory",
      "📁",
    ));
  }
  return items;
}

export const CHEAT_SHEET = `# LuaScripts cheat sheet

A **script** is a \`.lua\` file. It returns a command spec (or calls
\`wox.command{...}\` once per command):

\`\`\`lua
return {
  name = "gh",                 -- first word after \`lua\` (unique)
  aliases = { "github" },      -- optional extra words
  description = "Search GitHub",
  icon = "🐙",                 -- emoji, or { type = "url", data = "…" }
  global = true,               -- also callable without the \`lua\` prefix (registered as its own trigger keyword);
                               -- completed automatically while typed (≥2 chars)
  match_exact = true,          -- only surface when the full name is typed
  persist = true,              -- optional: pooled engine; wox.persist survives calls
  timeout_ms = 10000,          -- optional: budget (ms) for every hook of this command
  budgets = { query = 2000, action = 30000 }, -- optional per-hook budgets (query/action/tick/alarm/restore/tool/result_action/widget/lifecycle)
  debounce_ms = 150,        -- optional: coalesce fast typing; superseded queries are canceled (wox.is_canceled())
  alarms = { { name = "refresh", period_ms = 86400000, data = {} } }, -- optional declarative alarms (registered at load)
  widgets = { { id = "clock1", name = "Clock", template = "status" } }, -- optional widget declarations (stats/gauges/charts/list/status/timer/media)

  on_query = function(q)
    -- q.args (array), q:rest() (joined), q.search, q.raw_query,
    -- q.refinements, q.selection, q.env (window title/pid/browser)
    return {
      {
        title = "GitHub: " .. q:rest(),
        subtitle = "…",
        url = "https://…",             -- implicit Open action
        actions = {
          { name = "Open", url = "…", default = true },
          { name = "Copy", copy = "…", hotkey = "ctrl+shift+c" },
          { name = "Save…", action = "save", form = {
              { key = "text", label = "Text", max_lines = 3 } } },
        },
        preview = { type = "markdown", data = "# hi" },
        data = { id = "42" },          -- actions as ctx.data; types preserved (number/bool/table), also in on_restore
      },
    }
  end,

  actions = {
    save = function(ctx)               -- ctx.data, ctx.form, ctx.query…
      wox.toast("saved")
      return { refresh = true }        -- effects: toast/copy/open_url/…
    end,
  },

  on_tool = function(input) return { ok = true } end,  -- PluginTools
  on_alarm = function(a) end,
  on_tick = function() end,             -- every 60s when scheduled ticks are enabled
  on_restore = function(req) return { title = req.title } end,
  on_widget_snapshot = function(req)     -- req: instance_id/widget_id/settings/reason
    return { title = "…", status = { title = "OK" } }
  end,
  on_widget_action = function(req) return true end, -- req.action_id set; return false to fail
  -- lifecycle (all optional; globals broadcast, spec fields run for their command):
  -- on_enter_query(ev) · on_leave_query(ev) · on_deep_link(args)
  -- on_unload() · on_drag_out({result_id, files, status})
  -- on_mru_restore(req) -> result spec · on_get_dynamic_setting(key) -> field spec
}
\`\`\`

Result fields: \`title\` (required), \`subtitle\`, \`icon\`, \`id\`, \`score\`,
\`group\`, \`tails = { "text", { image = …, tooltip = …, width/height, text_category = "danger|warning|success", id, context_data } }\`,
\`preview = { type = "text|markdown|image|url|file|woxview", data = … }\`
(\`default_hidden = true\` starts the preview pane hidden; Ctrl/Cmd+P toggles it),
\`drag = "C:/path" | { "a", "b" } | { files = {…}, prevent_hide_after_drag = true }\`
(native file drag-out; alias \`drag_data\`),
\`payloads = { wox.payload.text(…), { type = "url", url = … }, … }\`
(cross-plugin result actions — without payloads other plugins\' actions never
appear on your results; strings are text payloads),
\`identity_key\`, \`dynamic\`, \`exclude_from_homepage\`,
\`restore_cache = true\` (snapshot this result so restore rebuilds it verbatim — no on_restore needed).
Actions accept \`show_in_toolbar = true\` (execute and form) besides
\`default\`/\`prevent_hide\`/\`hotkey\`/\`icon\`/\`search_aliases\`/\`data\`.
Scores are relative within a command's results: for an explicitly invoked
command the plugin adds a 1,000,000 boost on top of the authored score, so
authored differences (e.g. 30 vs 10) keep their order. Equal or absent
scores are made strictly descending by returned position, so the order
you return is the order shown (no title-length tiebreak surprises).
\`on_query\` may also return
\`{ results = {…}, refinements = {…}, layout = {…}, plugin_preview = {…} }\`.

Icons: \`{ type = "fileicon", data = "<path to exe/file>" }\` makes Wox
extract the file's own OS icon — no image files needed. Relative icon
paths (\`{ type = "relative", data = "icon.png" }\`) resolve against the
script's folder and are embedded as base64; \`wox.fs\` relative paths do
the same (\`wox.script_dir()\`).

## The \`wox.*\` API (all of Wox, from Lua)

- UI: \`wox.toast\`, \`wox.notify(msg)\`, \`wox.toolbar_show/clear\`,
  \`wox.attention_push\`, \`wox.attention_mark_read(key)\`,
  \`wox.refresh_query\`, \`wox.change_query\`, \`wox.hide_app/show_app/is_visible\`,
  \`wox.theme_colors\`, \`wox.update_result\` (full spec: title/subtitle/icon/preview/tails/payloads/drag/actions),
  \`wox.remove_result(id[, selected_id])\`, \`wox.get_updatable_result(id)\`,
  \`wox.push_results(results)\` (stream specs into the running query; replaces
  defer+refresh_query loops), \`wox.update_preview(_data)\`, \`wox.screenshot{hide_annotation_toolbar, auto_confirm}\`,
  \`wox.window.create/show/hide/close/set_options/content_*/get_bounds/save_file\`
- Clipboard/launch: \`wox.copy\`, \`wox.open_url\`, \`wox.exec(cmd)\`, \`wox.spawn(exe, args)\`,
  \`wox.clipboard.revision()\`, \`wox.clipboard.copy_if_unchanged{expected_revision, text|image}\`
- Network: \`wox.http.fetch{…}\`, \`wox.http.fetch_batch{…}\` (per-request
  \`id\`/\`key\` is echoed on each result; result also has \`by_id\`),
  \`wox.http.fetch_json(url)\` (decoded, or nil+err+raw-response; extra
  returns are always raw-response + body), \`wox.http.fetch_cached{url, ttl_ms, stale_if_error, retry_after_ms, retries, force, json}\`
  (TTL cache + stale fallback in one call),
  \`wox.http.start{url, on_event="on_http_event"} / status(id) / cancel(id)\`
  (background streaming; chunk events carry data/data_base64, completed
  status carries the retained body; hook returning false cancels),
  \`wox.ai.chat_stream{model, conversations, options, on_chunk="on_ai_event"}\`
  (host AI streaming; awaits completion, chunks via hook),
  \`wox.download.start{…}\` (with \`on_progress\` hook), \`wox.archive.open/read_next/close\`
- Files: \`wox.fs.list_dir/dirs/files/stat/read_file/write_file/read_text/exists/is_dir/exists_any/stat_many/open_folder/…\` (relative paths
  resolve against the script folder),
  \`wox.data.read/write/delete/list/copy_to/ensure/sync/open\` (host-backed with
  \`sync_status\` when available, local otherwise), \`wox.data_dir()\`,
  \`wox.cache.read/write/delete\`, \`wox.cache.read_json/write_json\`,
  \`wox.cache.get_or_fetch(key, ttl_ms, fn)\` (fresh -> fn -> stale)
- State: \`wox.setting.get/set/list/set_many\`, \`wox.db.exec/query/delete/rename\`
  (private SQLite), \`wox.match(query, candidates)\`, \`wox.json.encode/decode\`
  (decode returns plain Lua tables), \`wox.json.to_lua(v)\`,
  \`wox.tools.list(plugin_id?)/invoke(plugin_id, name, args)/unregister(name)\`
  (other plugins\' PluginTools), \`wox.result_action.unregister(id)\`,
  \`wox.register_query_commands(commands)\`,
  \`wox.plugin_info(plugin_id)\`, \`wox.os_permission.status/request(permission[, reason])\`,
  \`wox.speech.speak{text, voice, rate, on_event}/voices(language?)/stop(task_id?)\`,
  \`wox.util.trim/truncate/fold/cap_first/is_table/percent_encode/replace_all/contains/starts_with/ends_with/split\`,
  \`wox.util.fuzzy_score(tokens, fields)\` / \`fuzzy_match\` (folded multi-token AND scoring),
  \`wox.util.parse_ini(text, section?)\`, \`wox.util.normalize_hotkey\`, \`wox.util.favicon_url(host)\`,
  \`q:refinement(id)\`, \`q.search\`/\`q.args\`/\`q.context_data\` (always present)
- Factories: \`wox.preview.markdown(title, fields, opts)\`,
  \`wox.action.copy(text, opts)\` / \`wox.action.open(url, opts)\` /
  \`wox.action.scope(args, opts)\` (rewrite the query to this command; all take
  \`show_in_toolbar\`), \`wox.payload.text/url/file/directory/files/image/custom\`,
  \`wox.result.error(title, err, opts)\`
- Time/misc: \`wox.alarm.create/clear/get/list/clear_all\`,
  \`wox.defer(fn, delay_ms, data)\` (run actions[fn] later; pair with \`wox.update_result\`),
  \`wox.is_canceled()\` (true when a newer query superseded this one),
  \`wox.audio.play/effect/control/state\`, \`wox.keep_alive_acquire/release\`,
  \`wox.now()\`, \`wox.memo(key, ttl_ms, fn)\` (persist TTL cache; nil results
  are never cached), \`wox.version()\`, \`wox.env()\`, \`wox.log(level, msg)\`
- Lua stdlib: full 5.4 (string patterns, table, math, utf8, coroutine,
  os.time/date). \`os.execute\` routes through \`wox.exec\`; \`io\`/\`debug\` are
  removed — use \`wox.fs\` instead.

Widgets: declare \`widgets\` in the spec and implement \`on_widget_snapshot(req)\`
(return a snapshot spec: title/stats/gauges/items/status/timer/media/actions,
snake_case; charts keep the host PascalCase \`chart = { type = …, Series = … }\`
shape, or pass \`raw = {…}\` for a full host-shaped snapshot) plus
\`on_widget_action(req)\`. Core only instantiates the generic
\`LuaScripts widget (<template>)\` slots declared in plugin.json — set the
instance\'s **Script or command** setting to your command (or fill the optional
declared-id setting, or rely on template matching against your \`widgets\`
declarations; global \`on_widget_snapshot\` functions serve any instance).

Lifecycle hooks (optional; top-level globals broadcast to every script,
spec fields / actions run for their command): \`on_enter_query\`,
\`on_leave_query\` (plugin query focus), \`on_deep_link(args)\`,
\`on_unload()\`, \`on_drag_out({result_id, files, status})\` (after a result
drag finishes; routed to the owning command when the id parses),
\`on_mru_restore(req)\` (deprecated host path; \`on_restore\` stays primary),
\`on_get_dynamic_setting(key)\` (return a form field spec).

Scripts are reloaded automatically when files change (and with \`lua reload\`).
Mutating \`wox.*\` calls are disabled while a script loads, so top-level code
should only register commands.
With \`persist = true\` in the spec, the script runs on a pooled long-lived
engine and the \`wox.persist\` table survives between invocations — use it for
warm caches built lazily (\`if not wox.persist.x then ... end\`) and clear
entries yourself when the underlying data refreshes. It is a cache only: the
engine is discarded on timeout/error/source change, so rebuild on demand.
Without \`persist\`, every invocation is a fresh VM and \`wox.persist\` starts empty.
`;

export function helpResults(deps: BuiltinDeps): Any[] {
  return [
    {
      Title: "How to write a Lua script",
      SubTitle: "Command spec, result fields, hooks, and the full wox.* API",
      Icon: { ImageType: "emoji", ImageData: "📖" },
      Preview: { PreviewType: "markdown", PreviewData: CHEAT_SHEET },
      Actions: [
        {
          Id: "copy_cheatsheet",
          Type: "execute",
          Name: "Copy cheat sheet",
          IsDefault: true,
          Action: async (ctx: unknown) => {
            await deps.api.Copy(ctx, { type: "text", text: CHEAT_SHEET });
          },
        },
        {
          Id: "new",
          Type: "execute",
          Name: "New script…",
          PreventHideAfterAction: true,
          Action: async (ctx: unknown) => {
            await deps.api.ChangeQuery(ctx, { QueryType: "input", QueryText: "lua new" });
          },
        },
      ],
    },
    {
      Title: "Built-in commands",
      SubTitle: "list · help · new · edit · run · reload · doctor · open",
      Icon: { ImageType: "emoji", ImageData: "🧰" },
      Preview: {
        PreviewType: "markdown",
        PreviewData: "- `lua` / `lua list` — browse all commands\n- `lua new [name]` — create a script in Wox\n- `lua edit <name>` — edit a data-folder script\n- `lua run <code>` — evaluate a Lua snippet as a command\n- `lua reload` — rescan script files now\n- `lua doctor` — diagnostics\n- `lua open` — open the scripts folder",
      },
      Actions: [
        {
          Id: "list",
          Type: "execute",
          Name: "List commands",
          IsDefault: true,
          PreventHideAfterAction: true,
          Action: async (ctx: unknown) => {
            await deps.api.ChangeQuery(ctx, { QueryType: "input", QueryText: "lua list" });
          },
        },
      ],
    },
  ];
}

export function doctorResults(
  deps: BuiltinDeps,
  cfg: PluginSettings,
  registry: Registry,
  platform: string,
  pluginDir: string,
  extraWarnings: string[] = [],
): Any[] {
  const libraryCount = registry.scripts.filter((s) => s.library).length;
  const metaWarnings = registry.commands.flatMap((c) =>
    c.warnings.map((w) => `${c.scriptLabel}.lua (${c.name}): ${w}`),
  );
  const allWarnings = [...new Set([...metaWarnings, ...extraWarnings])];
  const details = [
    "# LuaScripts doctor",
    "",
    `- Platform: \`${platform}\``,
    `- Plugin directory: \`${pluginDir}\``,
    `- Scripts folder setting: \`${cfg.scriptsDir || "(not set)"}\``,
    `- Global commands enabled: ${cfg.enableGlobal}`,
    `- Dynamic triggers (global commands registered as trigger keywords): ${cfg.dynamicTriggers}`,
    `- Scripts loaded: ${registry.scripts.length} (${registry.commands.length} commands, ${libraryCount} libraries, ${registry.errors.length} errors)`,
    "",
    registry.errors.length
      ? `## Script errors\n\n${registry.errors.map((e) => `- \`${e.stem}.lua\`: ${e.message}`).join("\n")}`
      : "",
    allWarnings.length
      ? `\n## Lint warnings\n\n${allWarnings.map((w) => `- ${w}`).join("\n")}`
      : "",
  ].join("\n");
  const items: Any[] = [
    {
      Title: "LuaScripts doctor",
      SubTitle: `${registry.scripts.length} script(s) · ${registry.commands.length} command(s) · ${registry.errors.length} error(s)`,
      Icon: { ImageType: "emoji", ImageData: "🩺" },
      Preview: { PreviewType: "markdown", PreviewData: details },
      Actions: [
        {
          Id: "copy_doctor",
          Type: "execute",
          Name: "Copy diagnostics",
          IsDefault: true,
          Action: async (ctx: unknown) => {
            await deps.api.Copy(ctx, { type: "text", text: details });
          },
        },
      ],
    },
  ];
  for (const err of registry.errors) {
    items.push(errorResult(`${err.stem}.lua failed to load`, err.message, deps.api, null));
  }
  for (const script of registry.scripts) {
    const result: Any = {
      Id: `doctor-${script.id}`,
      Title: `${script.stem}.lua`,
      SubTitle: `${script.origin}${script.library ? " · library" : ""} · ${script.path || script.id}`,
      Icon: { ImageType: "emoji", ImageData: "🌙" },
    };
    if (script.id.startsWith("data:")) {
      result.Actions = [editScriptAction(deps, script)];
      result.Actions[0].IsDefault = true;
    } else if (cfg.scriptsDir) {
      const dir = cfg.scriptsDir;
      result.Actions = [
        {
          Id: "open_folder",
          Type: "execute",
          Name: "Open scripts folder",
          IsDefault: true,
          Action: async () => { openFolderNative(dir); },
        },
      ];
    }
    items.push(result);
  }
  return items;
}
