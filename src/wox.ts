import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as zlib from "zlib";
import { execSync, spawn, spawnSync, type ChildProcess } from "child_process";
import { DatabaseSync } from "node:sqlite";
import type { LuaEngine } from "wasmoon";
import { toPlain, type HostContext } from "./vm";
import { normalizeHotkey } from "./hotkey";

/** Shared runtime state, wired up by index.ts at init. */
export const runtime = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: null as any,
  pluginDir: "",
  platform: "",
  dataDir: "",
  cacheDir: "",
  runHook: async (
    _source: string,
    _label: string,
    _command: string,
    _hook: string,
    _args: unknown[],
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    _ctx: any,
  ): Promise<unknown> => null,
};

let cachedPluginVersion: string | null = null;
function pluginVersion(): string {
  if (cachedPluginVersion !== null) return cachedPluginVersion;
  cachedPluginVersion = "";
  try {
    const raw = fs.readFileSync(path.join(runtime.pluginDir, "plugin.json"), "utf-8");
    const v = (JSON.parse(raw) as Record<string, unknown>).Version;
    if (typeof v === "string") cachedPluginVersion = v;
  } catch { /* unknown version */ }
  return cachedPluginVersion;
}

type Obj = Record<string, unknown>;

function str(v: unknown, def = ""): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return def;
}
function num(v: unknown): number | undefined {
  return typeof v === "number" ? v : undefined;
}
function bool(v: unknown, def = false): boolean {
  return typeof v === "boolean" ? v : def;
}
function asObj(v: unknown): Obj {
  return v && typeof v === "object" ? (toPlain(v) as Obj) : {};
}

/** Path argument accepted as a plain string or a `{ path = ... }` table. */
function pathArg(v: unknown): string {
  if (typeof v === "string") return v;
  return str(asObj(v).path);
}
function strArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}
function fail(err_msg: string): Obj {
  return { success: false, err_msg };
}
function ok(extra: Obj = {}): Obj {
  return { success: true, err_msg: "", ...extra };
}

const MUTATING = new Set([
  "toast", "copy", "open_url", "http_fetch", "http_fetch_batch", "download_start",
  "cache_write", "cache_delete", "data_write", "data_delete", "data_copy_to",
  "db_exec", "db_delete", "db_rename", "fs_open_folder", "fs_write_file", "fs_request_permission",
  "fs_revoke_permission", "net_request_permission", "net_revoke_permission",
  "alarm_create", "alarm_clear", "alarm_clear_all", "audio_play", "audio_effect",
  "audio_control", "window_create", "window_show", "window_hide", "window_close",
  "window_set_options", "window_content_set", "window_content_update",
  "window_content_command", "window_save_file", "archive_close", "setting_set",
  "setting_set_many", "toolbar_show", "toolbar_clear", "attention_push",
  "refresh_query", "change_query", "hide_app", "show_app", "update_result",
  "update_preview", "update_preview_data", "keep_alive_acquire", "keep_alive_release",
]);

function gate(name: string, host: HostContext): Obj | null {
  if (MUTATING.has(name) && host.mode === "registration") {
    return fail("disabled while a script is loading (registration)");
  }
  return null;
}

// ---------------------------------------------------------------------------
// small fs helpers

function ensureDir(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
}

function readFileTable(filePath: string): Obj {
  try {
    const data = fs.readFileSync(filePath, "utf-8");
    return ok({ found: true, data, size: Buffer.byteLength(data) });
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === "ENOENT") return { success: true, found: false, data: "", size: 0, err_msg: "" };
    return fail(String(e));
  }
}

// ---------------------------------------------------------------------------
// alarms (persisted in data dir)

interface AlarmEntry {
  name: string;
  fireAt: number;
  periodMs: number;
  data: string;
  timer?: NodeJS.Timeout;
}
const alarms = new Map<string, AlarmEntry>();

function alarmsFile(): string {
  return path.join(runtime.dataDir, "alarms.json");
}
function persistAlarms() {
  const list = [...alarms.values()].map(({ name, fireAt, periodMs, data }) => ({
    name, fireAt, periodMs, data,
  }));
  try {
    ensureDir(runtime.dataDir);
    fs.writeFileSync(alarmsFile(), JSON.stringify(list));
  } catch {
    /* best-effort */
  }
}

type AlarmFire = (a: {
  name: string;
  scheduled_at: number;
  period_ms: number;
  data: string;
  missed: boolean;
}) => void;

let alarmFire: AlarmFire | null = null;

export function initAlarms(fire: AlarmFire) {
  alarmFire = fire;
  try {
    const raw = fs.readFileSync(alarmsFile(), "utf-8");
    const list = JSON.parse(raw) as Array<Omit<AlarmEntry, "timer">>;
    for (const a of list) {
      alarms.set(a.name, { ...a });
      armAlarm(a.name, fire);
    }
  } catch {
    /* no persisted alarms */
  }
}

function armAlarm(name: string, fire: AlarmFire) {
  const entry = alarms.get(name);
  if (!entry) return;
  const now = Date.now();
  const missed = entry.fireAt <= now;
  const delay = Math.max(0, entry.fireAt - now);
  entry.timer = setTimeout(() => {
    fire({
      name,
      scheduled_at: entry.fireAt,
      period_ms: entry.periodMs,
      data: entry.data,
      missed,
    });
    if (entry.periodMs > 0) {
      entry.fireAt = Date.now() + entry.periodMs;
      armAlarm(name, fire);
    } else {
      alarms.delete(name);
    }
    persistAlarms();
  }, delay);
  entry.timer.unref?.();
}

/**
 * Stored alarm data is a JSON envelope {script, command, payload} (the
 * envelope lets a restarted host route the alarm). Scripts always receive
 * just the payload they passed to wox.alarm.create as `a.data`, on every
 * path (same-process fire, restart dispatch, get/list). Legacy/raw values
 * that aren't envelopes pass through parsed (or null when unparseable).
 */
export function unwrapAlarmPayload(data: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  if (
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
    && "payload" in parsed && ("script" in parsed || "command" in parsed)
  ) {
    return (parsed as Obj).payload ?? null;
  }
  return parsed;
}

export interface DeclarativeAlarmSpec {
  /** Script stem (alarm routing label). */
  label: string;
  command: string;
  /** Script-authored alarm name (the Map key is namespaced with the label). */
  name: string;
  periodMs: number;
  delayMs: number;
  data: unknown;
  /** Stable hash of the entry; unchanged entries keep their schedule. */
  hash: string;
}

const declarativeHashes = new Map<string, string>();
/** One-shot declarative alarms that already fired this session; rescan
 *  sync must not re-arm them just because the fired entry left the store. */
const declarativeFired = new Set<string>();

/**
 * Reconcile spec-declared alarms (`alarms = {{name=…, period_ms=…}}` in a
 * command spec) with the persisted alarm store. Called after every rescan:
 * entries whose hash is unchanged — or that were reloaded from alarms.json
 * after a restart — keep their existing schedule instead of being re-armed
 * on every query. Entries removed from specs are cleared.
 */
export function syncDeclarativeAlarms(list: DeclarativeAlarmSpec[]): void {
  if (!alarmFire) return;
  const wanted = new Set(list.map((a) => `${a.label}:${a.name}`));
  for (const key of [...declarativeHashes.keys()]) {
    if (!wanted.has(key)) {
      const entry = alarms.get(key);
      if (entry?.timer) clearTimeout(entry.timer);
      alarms.delete(key);
      declarativeHashes.delete(key);
    }
  }
  for (const a of list) {
    const key = `${a.label}:${a.name}`;
    if (declarativeFired.has(key) && declarativeHashes.get(key) === a.hash) continue;
    const existing = alarms.get(key);
    if (existing && declarativeHashes.get(key) === a.hash) continue;
    if (existing && !declarativeHashes.has(key)) {
      // Reloaded from alarms.json this session; keep its schedule.
      declarativeHashes.set(key, a.hash);
      continue;
    }
    const now = Date.now();
    const periodMs = a.periodMs > 0 ? a.periodMs : 0;
    const fireAt = a.delayMs > 0 ? now + a.delayMs : periodMs > 0 ? now + periodMs : now;
    const payload = JSON.stringify({
      script: a.label,
      command: a.command,
      payload: a.data ?? null,
      alarm_name: a.name,
    });
    if (existing?.timer) clearTimeout(existing.timer);
    alarms.set(key, { name: key, fireAt, periodMs, data: payload });
    declarativeHashes.set(key, a.hash);
    const fire = alarmFire;
    const oneShot = periodMs === 0;
    armAlarm(key, (alarm) => {
      if (oneShot) declarativeFired.add(key);
      fire({ ...alarm, name: a.name });
    });
  }
  persistAlarms();
}

// ---------------------------------------------------------------------------
// downloads

interface DownloadJob {
  id: string;
  state: string;
  bytesDone: number;
  bytesTotal: number;
  cacheKey: string;
  error: string;
  controller?: AbortController;
}
const downloads = new Map<string, DownloadJob>();
function downloadJson(j: DownloadJob): Obj {
  return {
    id: j.id, state: j.state, bytes_done: j.bytesDone, bytes_total: j.bytesTotal,
    cache_key: j.cacheKey, error: j.error,
  };
}

// ---------------------------------------------------------------------------
// archives (zip + tar.gz, fully in memory)

interface ArchiveEntry { name: string; data: Buffer }
const archives = new Map<string, { entries: ArchiveEntry[]; index: number }>();
let archiveSeq = 0;

function parseZip(buf: Buffer): ArchiveEntry[] {
  const entries: ArchiveEntry[] = [];
  let off = 0;
  while (off + 30 <= buf.length) {
    if (buf.readUInt32LE(off) !== 0x04034b50) break;
    const method = buf.readUInt16LE(off + 8);
    const compSize = buf.readUInt32LE(off + 18);
    const nameLen = buf.readUInt16LE(off + 26);
    const extraLen = buf.readUInt16LE(off + 28);
    const name = buf.subarray(off + 30, off + 30 + nameLen).toString("utf-8");
    const dataStart = off + 30 + nameLen + extraLen;
    const comp = buf.subarray(dataStart, dataStart + compSize);
    let data: Buffer;
    try {
      data = method === 8 ? zlib.inflateRawSync(comp) : Buffer.from(comp);
    } catch {
      data = Buffer.from(comp);
    }
    entries.push({ name, data });
    off = dataStart + compSize;
  }
  return entries;
}

function parseTar(buf: Buffer): ArchiveEntry[] {
  const entries: ArchiveEntry[] = [];
  let off = 0;
  while (off + 512 <= buf.length) {
    const header = buf.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const name = header.subarray(0, 100).toString("utf-8").replace(/\0.*$/, "");
    const size = parseInt(header.subarray(124, 136).toString("utf-8").trim() || "0", 8) || 0;
    const type = String.fromCharCode(header[156]);
    const dataStart = off + 512;
    if (type === "0" || type === "" || type === "\0") {
      if (name) entries.push({ name, data: Buffer.from(buf.subarray(dataStart, dataStart + size)) });
    }
    off = dataStart + Math.ceil(size / 512) * 512;
  }
  return entries;
}

// ---------------------------------------------------------------------------
// audio sessions

interface AudioSession { pid: number; child?: ChildProcess }
const audioSessions = new Map<string, AudioSession>();
let audioSeq = 0;

function spawnPlayer(file: string): ChildProcess | null {
  const platform = process.platform;
  try {
    if (platform === "win32") {
      if (/\.wav$/i.test(file)) {
        return spawn("powershell.exe", ["-NoProfile", "-Command",
          `(New-Object Media.SoundPlayer "${file.replace(/"/g, "")}").Play(); Start-Sleep -Seconds 3600`],
          { stdio: "ignore", detached: false });
      }
      const ff = execSync("where ffplay", { encoding: "utf-8" }).split(/\r?\n/)[0].trim();
      return spawn(ff, ["-nodisp", "-autoexit", file], { stdio: "ignore" });
    }
    const player = platform === "darwin" ? "afplay" : "ffplay";
    const args = platform === "darwin" ? [file] : ["-nodisp", "-autoexit", file];
    return spawn(player, args, { stdio: "ignore" });
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------

export function registerHost(engine: LuaEngine, host: HostContext) {
  const g = engine.global;
  const api = runtime.api;
  const ctx = host.ctx;

  const reg = (name: string, fn: (...a: unknown[]) => unknown) => {
    g.set(name, fn);
  };
  const gated = (name: string, fn: (...a: unknown[]) => Promise<unknown>) =>
    async (...args: unknown[]) => {
      const blocked = gate(name, host);
      if (blocked) return blocked;
      return fn(...args);
    };

  const currentInvocation = () => ({
    source: host.source,
    label: host.label,
    command: host.command,
  });

  // sync helpers -------------------------------------------------------------
  g.set("__wox_script_dir", host.scriptDir ?? "");
  reg("__host_now", () => Date.now());
  reg("__host_is_canceled", () => host.cancelToken?.canceled === true);
  reg("__host_env", () => host.envJson ?? {});
  reg("__host_plugin_dir", () => runtime.pluginDir);
  reg("__host_normalize_hotkey", (h: unknown) => normalizeHotkey(h, process.platform === "darwin"));
  reg("__host_plugin_version", () => pluginVersion());
  reg("__host_platform", () => runtime.platform);
  reg("__host_source", (name: unknown) => {
    const key = String(name ?? "");
    const hit =
      host.requireSources.get(key) ??
      host.requireSources.get(key.replace(/\.lua$/i, "")) ??
      host.requireSources.get(key.split(/[./\\]/).pop() ?? key);
    return hit === undefined ? false : hit;
  });
  reg("__host_json_encode", (v: unknown) => JSON.stringify(toPlain(v)));
  reg("__host_json_decode", (s: unknown) => JSON.parse(String(s ?? "")));
  reg("__host_exec", (cmd: unknown, optsRaw: unknown) => {
    const opts = asObj(optsRaw);
    const timeout = num(opts.timeout_ms) ?? num(opts.timeoutMs) ?? 30_000;
    try {
      let stdout = "";
      let stderr = "";
      let code = 0;
      if (typeof cmd === "string") {
        const shell = str(opts.shell) || (process.platform === "win32" ? "powershell.exe" : undefined);
        stdout = execSync(cmd, {
          encoding: "utf-8", timeout, shell,
          cwd: str(opts.cwd) || undefined,
          maxBuffer: 16 * 1024 * 1024,
        });
      } else {
        const o = asObj(cmd);
        const file = str(o.cmd) || str(o.file);
        const args = ((o.args as unknown[] | undefined) ?? []).map(String);
        // No shell: argv reaches the process verbatim, so arguments
        // containing %, ", or unicode need no quoting gymnastics.
        const r = spawnSync(file, args, { encoding: "utf-8", timeout, maxBuffer: 16 * 1024 * 1024 });
        stdout = r.stdout ?? "";
        stderr = r.stderr ?? "";
        if (r.error) {
          return {
            success: false,
            code: typeof r.status === "number" ? r.status : 1,
            stdout,
            stderr: stderr || r.error.message || String(r.error),
          };
        }
        code = r.status ?? 1;
        if (code !== 0) {
          return { success: false, code, stdout, stderr };
        }
      }
      void stderr;
      return { success: true, code, stdout, stderr };
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string; status?: number; message?: string };
      return {
        success: false,
        code: typeof err.status === "number" ? err.status : 1,
        stdout: err.stdout ?? "",
        stderr: err.stderr ?? err.message ?? String(e),
      };
    }
  });
  reg("__host_spawn", (cmd: unknown, argsRaw: unknown, optsRaw: unknown) => {
    try {
      const args = Array.isArray(argsRaw) ? argsRaw.map(String) : [];
      const opts = asObj(optsRaw);
      const child = spawn(String(cmd), args, {
        detached: true,
        stdio: "ignore",
        cwd: str(opts.cwd) || undefined,
      });
      child.unref();
      return { success: true, pid: child.pid ?? 0, err_msg: "" };
    } catch (e) {
      return fail(String(e));
    }
  });

  // logging / translation ------------------------------------------------------
  reg("__host_log", gated("log", async (level: unknown, msg: unknown) => {
    const lvl = ["Info", "Error", "Debug", "Warning"].includes(String(level)) ? String(level) : "Info";
    try { await api.Log(ctx, lvl, String(msg ?? "")); } catch { /* ignore */ }
    return { success: true };
  }));
  reg("__host_translate", async (key: unknown) => {
    try { return await api.GetTranslation(ctx, String(key ?? "")); } catch { return ""; }
  });

  // settings -------------------------------------------------------------------
  reg("__host_setting_get", async (key: unknown) => {
    try { return (await api.GetSetting(ctx, String(key ?? ""))) ?? ""; } catch { return ""; }
  });
  reg("__host_setting_set", gated("setting_set", async (a: unknown, b: unknown, c: unknown) => {
    const o = a && typeof a === "object" && !Array.isArray(a) ? asObj(a) : { key: a, value: b, ...(asObj(c)) };
    try {
      if (typeof api.SaveSetting === "function") {
        await api.SaveSetting(ctx, str(o.key), str(o.value), bool(o.platform_specific));
      } else if (typeof api.SetSetting === "function") {
        await api.SetSetting(ctx, { key: str(o.key), value: str(o.value), PlatformSpecific: bool(o.platform_specific), IsLocal: bool(o.is_local) });
      } else {
        return fail("SaveSetting/SetSetting unavailable");
      }
      return ok();
    } catch (e) { return fail(String(e)); }
  }));
  reg("__host_setting_list", async (optsRaw: unknown) => {
    const o = asObj(optsRaw);
    try {
      const res = typeof api.ListSettings === "function"
        ? await api.ListSettings(ctx, { Prefix: str(o.prefix), Cursor: str(o.cursor), Limit: num(o.limit) ?? 0 })
        : null;
      return ok({ items: res?.Items ?? [], next_cursor: res?.NextCursor ?? "" });
    } catch (e) { return fail(String(e)); }
  });
  reg("__host_setting_set_many", gated("setting_set_many", async (editsRaw: unknown) => {
    const edits = (Array.isArray(editsRaw) ? editsRaw : []) as Obj[];
    try {
      if (typeof api.SetSettings === "function") {
        const items = edits.map((e) => ({
          Key: str(e.key), Value: str(e.value), Delete: bool(e.delete),
          IsLocal: bool(e.is_local), PlatformSpecific: bool(e.platform_specific),
          ExpectedValue: e.expected_value !== undefined ? str(e.expected_value) : undefined,
          ExpectMissing: bool(e.expect_missing),
        }));
        const res = await api.SetSettings(ctx, { Items: items });
        return ok({ conflict_key: res?.ConflictKey ?? "" });
      }
      return fail("SetSettings unavailable");
    } catch (e) { return fail(String(e)); }
  }));

  // cache / data (filesystem-backed) -------------------------------------------
  const cacheDir = () => runtime.cacheDir;
  const dataDir = () => runtime.dataDir;
  const safeJoin = (root: string, rel: string) => {
    const full = path.resolve(root, rel.replace(/^[/\\]+/, ""));
    if (!full.startsWith(path.resolve(root))) throw new Error("path escapes storage");
    return full;
  };
  reg("__host_cache_read", async (key: unknown) => {
    return readFileTable(safeJoin(cacheDir(), String(key ?? "")));
  });
  reg("__host_cache_write", gated("cache_write", async (key: unknown, data: unknown) => {
    const p = safeJoin(cacheDir(), String(key ?? ""));
    ensureDir(path.dirname(p));
    fs.writeFileSync(p, String(data ?? ""));
    return ok({ path: p, size: Buffer.byteLength(String(data ?? "")) });
  }));
  reg("__host_cache_delete", gated("cache_delete", async (key: unknown) => {
    try { fs.rmSync(safeJoin(cacheDir(), String(key ?? "")), { force: true }); return ok(); }
    catch (e) { return fail(String(e)); }
  }));
  reg("__host_data_read", async (optsRaw: unknown) => {
    const o = optsRaw && typeof optsRaw === "object" ? asObj(optsRaw) : {};
    const rel = pathArg(optsRaw);
    const filePath = safeJoin(dataDir(), rel);
    const binary = bool(o.binary);
    try {
      const buf = fs.readFileSync(filePath);
      return ok({
        found: true, path: rel, size: buf.length,
        data: binary ? "" : buf.toString("utf-8"),
        data_base64: binary ? buf.toString("base64") : "",
      });
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (err.code === "ENOENT") return { success: true, found: false, data: "", data_base64: "", path: rel, size: 0, err_msg: "" };
      return fail(String(e));
    }
  });
  reg("__host_data_write", gated("data_write", async (optsRaw: unknown) => {
    const o = asObj(optsRaw);
    const p = safeJoin(dataDir(), str(o.path));
    ensureDir(path.dirname(p));
    if (o.base64 !== undefined || o.data_base64 !== undefined) {
      const b64 = str(o.base64) || str(o.data_base64);
      fs.writeFileSync(p, Buffer.from(b64, "base64"));
      return ok({ path: str(o.path), size: Buffer.from(b64, "base64").length });
    }
    const text = str(o.text) || str(o.data);
    fs.writeFileSync(p, text);
    return ok({ path: str(o.path), size: Buffer.byteLength(text) });
  }));
  reg("__host_data_delete", gated("data_delete", async (optsRaw: unknown) => {
    const o = asObj(optsRaw);
    const p = safeJoin(dataDir(), str(o.path) || String(optsRaw ?? ""));
    fs.rmSync(p, { force: true });
    return ok();
  }));
  reg("__host_data_list", async (optsRaw: unknown) => {
    const o = asObj(optsRaw);
    const prefix = str(o.prefix);
    const root = safeJoin(dataDir(), prefix);
    const files: Obj[] = [];
    const walk = (dir: string) => {
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else {
          const st = fs.statSync(full);
          files.push({
            path: path.relative(dataDir(), full).replace(/\\/g, "/"),
            size: st.size, mod_time_unix: Math.floor(st.mtimeMs / 1000),
          });
        }
        if (files.length > 5000) return;
      }
    };
    walk(root);
    return ok({ root_path: root, files, truncated: files.length > 5000 });
  });
  reg("__host_data_copy_to", gated("data_copy_to", async (optsRaw: unknown) => {
    const o = asObj(optsRaw);
    const dest = safeJoin(dataDir(), str(o.dest_path));
    ensureDir(path.dirname(dest));
    fs.copyFileSync(str(o.source_path), dest);
    return ok({ path: str(o.dest_path), size: fs.statSync(dest).size });
  }));

  // db (SQLite via node:sqlite) --------------------------------------------------
  const dbPath = (name: string, scope: string) =>
    path.join(scope === "data" ? dataDir() : cacheDir(), "db", `${name || "default"}.db`);
  const openDb = (name: string, scope: string) => {
    const p = dbPath(name, scope);
    ensureDir(path.dirname(p));
    return new DatabaseSync(p);
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const toDbArgs = (v: unknown): any[] =>
    Array.isArray(v) ? v.map((x) => (x === null || x === undefined ? null : x)) : [];
  reg("__host_db_exec", gated("db_exec", async (optsRaw: unknown) => {
    const o = asObj(optsRaw);
    const db = openDb(str(o.database), str(o.scope) || "cache");
    try {
      if (Array.isArray(o.batch)) {
        db.exec("BEGIN");
        try {
          for (const s of o.batch as Obj[]) {
            const rowsArgs = s.rows_args as unknown[][] | undefined;
            if (Array.isArray(rowsArgs)) {
              const stmt = db.prepare(str(s.sql));
              for (const args of rowsArgs) stmt.run(...toDbArgs(args));
            } else {
              db.prepare(str(s.sql)).run(...toDbArgs(s.args));
            }
          }
          db.exec("COMMIT");
        } catch (e) {
          db.exec("ROLLBACK");
          throw e;
        }
        return ok({ rows_affected: 0, last_insert_id: 0 });
      }
      const info = db.prepare(str(o.sql)).run(...toDbArgs(o.args)) as { changes?: number | bigint; lastInsertRowid?: number | bigint };
      return ok({
        rows_affected: Number(info.changes ?? 0),
        last_insert_id: Number(info.lastInsertRowid ?? 0),
      });
    } catch (e) { return fail(String(e)); } finally { db.close(); }
  }));
  reg("__host_db_query", async (optsRaw: unknown) => {
    const o = asObj(optsRaw);
    const db = openDb(str(o.database), str(o.scope) || "cache");
    try {
      const stmt = db.prepare(str(o.sql));
      const rows = stmt.all(...toDbArgs(o.args)) as Obj[];
      const columns = rows.length ? Object.keys(rows[0]) : [];
      const maxRows = num(o.max_rows);
      const sliced = maxRows && maxRows > 0 ? rows.slice(0, maxRows) : rows;
      void columns;
      const cols = stmt.columns ? stmt.columns().map((c: { name: string }) => c.name) : columns;
      return ok({ columns: cols, rows: sliced.map((r) => cols.map((c: string) => r[c] ?? null)), truncated: sliced.length < rows.length });
    } catch (e) { return fail(String(e)); } finally { db.close(); }
  });
  reg("__host_db_delete", gated("db_delete", async (optsRaw: unknown) => {
    const o = asObj(optsRaw);
    try { fs.rmSync(dbPath(str(o.database), str(o.scope) || "cache"), { force: true }); return ok(); }
    catch (e) { return fail(String(e)); }
  }));
  reg("__host_db_rename", gated("db_rename", async (optsRaw: unknown) => {
    const o = asObj(optsRaw);
    try {
      const from = dbPath(str(o.from), str(o.scope) || "cache");
      const to = dbPath(str(o.to), str(o.scope) || "cache");
      ensureDir(path.dirname(to));
      fs.renameSync(from, to);
      return ok();
    } catch (e) { return fail(String(e)); }
  }));

  // http (global fetch; Node runtime is unsandboxed) -----------------------------
  const fetchOne = async (o: Obj) => {
    const url = str(o.url);
    const method = (str(o.method) || "GET").toUpperCase();
    const headers = (o.headers && typeof o.headers === "object" ? o.headers : {}) as Record<string, string>;
    const init: RequestInit = { method, headers, redirect: bool(o.follow_redirects, true) ? "follow" : "manual" };
    if (num(o.timeout_ms)) {
      init.signal = AbortSignal.timeout(num(o.timeout_ms)!);
    }
    if (o.body !== undefined && method !== "GET" && method !== "HEAD") init.body = String(o.body);
    if (o.body_base64 !== undefined && method !== "GET" && method !== "HEAD") init.body = Buffer.from(str(o.body_base64), "base64");
    const res = await fetch(url, init);
    const buf = Buffer.from(await res.arrayBuffer());
    const hdrs: Record<string, string> = {};
    res.headers.forEach((v, k) => { hdrs[k] = v; });
    let cachedFile = "";
    if (bool(o.save_to_cache)) {
      const key = safeJoin(cacheDir(), str(o.cache_key) || "_http");
      ensureDir(path.dirname(key));
      fs.writeFileSync(key, buf);
      cachedFile = key;
    }
    const binary = bool(o.response_binary);
    return {
      // Echo the caller's request id/key so batch results can be matched
      // back by key instead of by fragile array position alone.
      id: str(o.id ?? o.key),
      success: true, status_code: res.status, headers: hdrs,
      body: binary ? "" : buf.toString("utf-8"),
      body_base64: binary ? buf.toString("base64") : "",
      final_url: res.url, blocked_host: "", cached_file_path: cachedFile,
      err_code: "", err_msg: "",
    };
  };
  reg("__host_http_fetch", gated("http_fetch", async (optsRaw: unknown) => {
    const o = asObj(optsRaw);
    try { return await fetchOne(o); }
    catch (e) { return { id: str(o.id ?? o.key), success: false, status_code: 0, headers: {}, body: "", body_base64: "", final_url: "", blocked_host: "", cached_file_path: "", err_code: "network_error", err_msg: String(e) }; }
  }));
  reg("__host_http_fetch_batch", gated("http_fetch_batch", async (optsRaw: unknown) => {
    const o = asObj(optsRaw);
    const reqs = (o.requests as Obj[] | undefined) ?? [];
    const results = await Promise.all(reqs.map(async (r) => {
      try { return await fetchOne(r); }
      catch (e) { return { id: str(r.id ?? r.key), success: false, status_code: 0, headers: {}, body: "", body_base64: "", final_url: "", blocked_host: "", cached_file_path: "", err_code: "network_error", err_msg: String(e) }; }
    }));
    return ok({ results });
  }));

  reg("__host_net_request_permission", gated("net_request_permission", async (optsRaw: unknown) => {
    const o = asObj(optsRaw);
    return ok({ granted_hosts: strArray(o.hosts), denied_hosts: [] });
  }));
  reg("__host_net_list_permissions", async () => ok({ manifest_hosts: [], granted_hosts: [] }));
  reg("__host_net_revoke_permission", gated("net_revoke_permission", async () => ok({ granted_hosts: [] })));

  // filesystem (Node fs, unrestricted) ------------------------------------------
  reg("__host_fs_list_dir", async (optsRaw: unknown) => {
    const p = pathArg(optsRaw);
    try {
      const entries = fs.readdirSync(p, { withFileTypes: true }).slice(0, 10000).map((e) => {
        const full = path.join(p, e.name);
        let st: fs.Stats | null = null;
        try { st = fs.statSync(full); } catch { /* broken symlink */ }
        return {
          name: e.name, path: full, is_dir: e.isDirectory(), is_symlink: e.isSymbolicLink(),
          size: st?.size ?? 0, mod_time_unix: st ? Math.floor(st.mtimeMs / 1000) : 0,
        };
      });
      return ok({ path: p, entries, truncated: false });
    } catch (e) { return fail(String(e)); }
  });
  reg("__host_fs_stat", async (optsRaw: unknown) => {
    const p = pathArg(optsRaw);
    try {
      const st = fs.statSync(p);
      return ok({ exists: true, path: p, is_dir: st.isDirectory(), is_symlink: st.isSymbolicLink(), size: st.size, mod_time_unix: Math.floor(st.mtimeMs / 1000) });
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (err.code === "ENOENT") return { success: true, exists: false, path: p, is_dir: false, is_symlink: false, size: 0, mod_time_unix: 0, err_msg: "" };
      return fail(String(e));
    }
  });
  reg("__host_fs_read_file", async (optsRaw: unknown) => {
    const o = asObj(optsRaw);
    const p = pathArg(optsRaw);
    try {
      const st = fs.statSync(p);
      let buf = fs.readFileSync(p);
      let truncated = false;
      const tail = num(o.tail_bytes);
      const max = num(o.max_bytes);
      if (tail && tail > 0 && buf.length > tail) { buf = buf.subarray(buf.length - tail); truncated = true; }
      else if (max && max > 0 && buf.length > max) { buf = buf.subarray(0, max); truncated = true; }
      const binary = bool(o.binary);
      return ok({
        data: binary ? "" : buf.toString("utf-8"),
        data_base64: binary ? buf.toString("base64") : "",
        size: st.size, truncated,
      });
    } catch (e) { return fail(String(e)); }
  });
  reg("__host_fs_write_file", gated("fs_write_file", async (optsRaw: unknown) => {
    const o = asObj(optsRaw);
    const p = pathArg(optsRaw);
    if (!p) return fail("fs_write_file: path is required");
    try {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      const text = o.data_base64 !== undefined || o.base64 !== undefined
        ? Buffer.from(str(o.data_base64 ?? o.base64), "base64")
        : Buffer.from(str(o.text ?? o.data), "utf-8");
      fs.writeFileSync(p, text);
      return ok({ path: p, size: text.length });
    } catch (e) { return fail(String(e)); }
  }));
  reg("__host_fs_open_folder", gated("fs_open_folder", async (optsRaw: unknown) => {
    const o = asObj(optsRaw);
    const target = str(o.path);
    try {
      const platform = process.platform;
      const cmd = platform === "win32" ? "explorer.exe" : platform === "darwin" ? "open" : "xdg-open";
      const child = spawn(cmd, [target], { detached: true, stdio: "ignore" });
      child.unref();
      return ok();
    } catch (e) { return fail(String(e)); }
  }));
  const grantedFs = new Set<string>();
  reg("__host_fs_request_permission", gated("fs_request_permission", async (optsRaw: unknown) => {
    const o = asObj(optsRaw);
    const paths = strArray(o.paths);
    for (const p of paths) grantedFs.add(p);
    return ok({ granted_paths: paths, denied_paths: [] });
  }));
  reg("__host_fs_list_permissions", async () => ok({ setting_directories: [], granted_paths: [...grantedFs] }));
  reg("__host_fs_revoke_permission", gated("fs_revoke_permission", async (optsRaw: unknown) => {
    const o = asObj(optsRaw);
    for (const p of strArray(o.paths)) grantedFs.delete(p);
    return ok({ granted_paths: [...grantedFs] });
  }));

  // clipboard / url / toast / ui --------------------------------------------------
  reg("__host_copy", gated("copy", async (arg: unknown) => {
    const v = arg && typeof arg === "object" ? asObj(arg) : { text: String(arg ?? "") };
    try {
      if (v.image && typeof v.image === "object") {
        await api.Copy(ctx, { type: "image", woxImage: v.image });
      } else {
        await api.Copy(ctx, { type: "text", text: str(v.text) });
      }
      return ok();
    } catch (e) { return fail(String(e)); }
  }));
  reg("__host_open_url", gated("open_url", async (url: unknown) => {
    const target = String(url ?? "");
    try {
      const platform = process.platform;
      const cmd = platform === "win32" ? "rundll32" : platform === "darwin" ? "open" : "xdg-open";
      const args = platform === "win32" ? ["url.dll,FileProtocolHandler", target] : [target];
      const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
      child.unref();
      return ok();
    } catch (e) { return fail(String(e)); }
  }));
  reg("__host_toast", gated("toast", async (msg: unknown, optsRaw: unknown) => {
    const o = asObj(optsRaw);
    try {
      const option: Obj = { Message: String(msg ?? ""), Title: str(o.title) || undefined };
      const action = o.action && typeof o.action === "object" ? asObj(o.action) : null;
      if (action) {
        const hook = str(action.hook) || str(action.fn) || str(action.on_click) || "on_toast_action";
        const inv = currentInvocation();
        const data = action.context_data;
        option.Action = {
          Name: str(action.name),
          ContextData: data && typeof data === "object" ? data : {},
          Action: async (tctx: unknown) => {
            await runtime.runHook(inv.source, inv.label, inv.command, hook, [{ context_data: data ?? {} }], tctx);
          },
        };
      }
      const res = await api.ShowToastMsg(ctx, option);
      return ok({ success: res?.Success ?? true });
    } catch (e) { return fail(String(e)); }
  }));
  reg("__host_toolbar_show", gated("toolbar_show", async (optsRaw: unknown) => {
    const o = asObj(optsRaw);
    try {
      await api.ShowToolbarMsg(ctx, {
        Id: str(o.id), Title: str(o.title), Icon: o.icon,
        HideIcon: bool(o.hide_icon), Progress: num(o.progress), Indeterminate: bool(o.indeterminate),
        IsPersist: bool(o.is_persist),
      });
      return ok();
    } catch (e) { return fail(String(e)); }
  }));
  reg("__host_toolbar_clear", gated("toolbar_clear", async (id: unknown) => {
    try { await api.ClearToolbarMsg(ctx, String(id ?? "")); return ok(); }
    catch (e) { return fail(String(e)); }
  }));
  reg("__host_attention_push", gated("attention_push", async (optsRaw: unknown) => {
    const o = asObj(optsRaw);
    const action = o.action && typeof o.action === "object" ? asObj(o.action) : null;
    try {
      await api.PushAttention(ctx, {
        Key: str(o.key), Title: str(o.title), Description: str(o.description),
        Icon: o.icon,
        Action: action ? { Type: str(action.type) || "change_query", Query: str(action.query) } : undefined,
      });
      return ok();
    } catch (e) { return fail(String(e)); }
  }));
  reg("__host_refresh_query", gated("refresh_query", async (optsRaw: unknown) => {
    const o = optsRaw && typeof optsRaw === "object" ? asObj(optsRaw) : {};
    try {
      await api.RefreshQuery(ctx, {
        PreserveSelectedIndex: bool(o.preserve_selected_index) || bool(o.preserve),
        SelectedResultId: str(o.selected_result_id) || undefined,
      });
      return ok();
    } catch (e) { return fail(String(e)); }
  }));
  reg("__host_change_query", gated("change_query", async (arg: unknown) => {
    try {
      let param: Obj;
      if (typeof arg === "string") {
        param = { QueryText: arg, QueryType: "input" };
      } else {
        const o = asObj(arg);
        param = {
          QueryText: str(o.text) || str(o.query_text) || str(o.input),
          QueryType: "input",
          QueryRefinements: o.refinements ?? undefined,
          ContextData: o.context_data ?? undefined,
          QueryHint: o.hint ?? undefined,
        };
      }
      await api.ChangeQuery(ctx, param);
      return ok();
    } catch (e) { return fail(String(e)); }
  }));
  reg("__host_hide_app", gated("hide_app", async () => { await api.HideApp(ctx); return ok(); }));
  reg("__host_show_app", gated("show_app", async () => { await api.ShowApp(ctx); return ok(); }));
  reg("__host_is_visible", async () => {
    try { return await api.IsVisible(ctx); } catch { return false; }
  });
  reg("__host_theme_colors", async () => {
    try {
      const c = await api.GetThemeColors(ctx, {});
      return {
        background: c?.Background ?? "", text: c?.Text ?? "",
        secondary_text: c?.SecondaryText ?? "", border: c?.Border ?? "",
        accent: c?.Accent ?? "", accent_text: c?.AccentText ?? "",
        selection: c?.Selection ?? "", dark: bool(c?.Dark),
      };
    } catch { return {}; }
  });
  reg("__host_match", async (query: unknown, candidatesRaw: unknown) => {
    const candidates = strArray(candidatesRaw);
    try {
      const res = await api.MatchStrings(ctx, { Query: String(query ?? ""), Candidates: candidates });
      const matches = (res?.Matches ?? []).map((m: Obj) => ({
        matched: bool(m.matched ?? m.Matched), score: num(m.score ?? m.Score) ?? 0,
      }));
      return ok({ matches });
    } catch {
      // local fallback: substring score
      const q = String(query ?? "").toLowerCase();
      const matches = candidates.map((c) => ({
        matched: c.toLowerCase().includes(q), score: c.toLowerCase().includes(q) ? 1 : 0,
      }));
      return ok({ matches });
    }
  });
  reg("__host_update_result", gated("update_result", async (optsRaw: unknown) => {
    const o = asObj(optsRaw);
    try {
      await api.UpdateResult(ctx, {
        Id: str(o.id), Title: str(o.title) || undefined,
        SubTitle: str(o.subtitle) || str(o.sub_title) || undefined,
        Icon: o.icon, Preview: o.preview, Tails: o.tails,
      });
      return true;
    } catch { return false; }
  }));
  reg("__host_update_preview", gated("update_preview", async (optsRaw: unknown) => {
    const o = asObj(optsRaw);
    try {
      if (typeof api.UpdatePluginPreview === "function") {
        const res = await api.UpdatePluginPreview(ctx, { Preview: o.preview ?? o });
        return ok({ success: res?.Success ?? true });
      }
      return ok();
    } catch (e) { return fail(String(e)); }
  }));
  reg("__host_update_preview_data", gated("update_preview_data", async (doc: unknown, node: unknown, data: unknown) => {
    try {
      if (typeof api.UpdatePluginPreviewData === "function") {
        const res = await api.UpdatePluginPreviewData(ctx, {
          WoxViewID: String(doc ?? ""), WoxViewNodeKey: String(node ?? ""), WoxViewData: data,
        });
        return ok({ success: res?.Success ?? true });
      }
      return ok();
    } catch (e) { return fail(String(e)); }
  }));
  reg("__host_keep_alive_acquire", gated("keep_alive_acquire", async (optsRaw: unknown) => {
    const o = asObj(optsRaw);
    try {
      const res = typeof api.AcquireKeepAlive === "function"
        ? await api.AcquireKeepAlive(ctx, { Reason: str(o.reason), Key: str(o.key) || undefined, LeaseID: str(o.lease_id) || undefined })
        : null;
      return ok({ lease_id: res?.LeaseID ?? `lease-${Date.now()}` });
    } catch (e) { return fail(String(e)); }
  }));
  reg("__host_keep_alive_release", gated("keep_alive_release", async (id: unknown) => {
    try {
      if (typeof api.ReleaseKeepAlive === "function") await api.ReleaseKeepAlive(ctx, { LeaseID: String(id ?? "") });
      return ok();
    } catch (e) { return fail(String(e)); }
  }));

  // alarms ----------------------------------------------------------------------
  reg("__host_alarm_create", gated("alarm_create", async (optsRaw: unknown) => {
    const o = asObj(optsRaw);
    const inv = currentInvocation();
    const name = str(o.name);
    const now = Date.now();
    let fireAt = now;
    let periodMs = 0;
    if (num(o.when_unix_ms) !== undefined) fireAt = num(o.when_unix_ms)!;
    else if (num(o.when_ms) !== undefined) fireAt = num(o.when_ms)!;
    else if (num(o.at_ms) !== undefined) fireAt = num(o.at_ms)!;
    else if (num(o.when) !== undefined) fireAt = num(o.when)!;
    else if (num(o.period_ms) !== undefined || num(o.period) !== undefined) {
      periodMs = num(o.period_ms) ?? num(o.period) ?? 0;
      fireAt = now + periodMs;
    } else {
      fireAt = now + (num(o.delay_ms) ?? num(o.after_ms) ?? num(o.delay) ?? 0);
    }
    if (num(o.period_ms) !== undefined || num(o.period) !== undefined) {
      periodMs = num(o.period_ms) ?? num(o.period) ?? periodMs;
    }
    const payload = JSON.stringify({ script: inv.label, command: inv.command, payload: o.data ?? null });
    const existing = alarms.get(name);
    if (existing?.timer) clearTimeout(existing.timer);
    alarms.set(name, { name, fireAt, periodMs, data: payload });
    persistAlarms();
    armAlarm(name, (a) => {
      void runtime.runHook(inv.source, inv.label, inv.command, "on_alarm", [{
        name: a.name, scheduled_at: a.scheduled_at, period_ms: a.period_ms,
        data: unwrapAlarmPayload(a.data), missed: a.missed,
      }], ctx);
    });
    return ok({ alarm: { name, scheduled_at: fireAt, period_ms: periodMs, data: o.data ?? null } });
  }));
  reg("__host_alarm_clear", gated("alarm_clear", async (name: unknown) => {
    const entry = alarms.get(String(name ?? ""));
    if (entry?.timer) clearTimeout(entry.timer);
    const cleared = alarms.delete(String(name ?? ""));
    persistAlarms();
    return ok({ cleared });
  }));
  reg("__host_alarm_clear_all", gated("alarm_clear_all", async () => {
    let n = 0;
    for (const a of alarms.values()) { if (a.timer) clearTimeout(a.timer); n++; }
    alarms.clear();
    persistAlarms();
    return ok({ cleared: n });
  }));
  reg("__host_alarm_get", async (name: unknown) => {
    const a = alarms.get(String(name ?? ""));
    return ok({
      found: !!a,
      alarm: a ? { name: a.name, scheduled_at: a.fireAt, period_ms: a.periodMs, data: unwrapAlarmPayload(a.data), missed: false } : null,
    });
  });
  reg("__host_alarm_list", async () => ok({
    alarms: [...alarms.values()].map((a) => ({
      name: a.name, scheduled_at: a.fireAt, period_ms: a.periodMs, data: unwrapAlarmPayload(a.data), missed: false,
    })),
  }));

  // audio (best-effort via external players) --------------------------------------
  reg("__host_audio_play", gated("audio_play", async (optsRaw: unknown) => {
    const o = asObj(optsRaw);
    const file = str(o.path) || str(o.data_path) || str(o.url);
    if (!file || /^https?:\/\//i.test(file)) {
      return fail("audio: only local file playback is supported in the Node runtime");
    }
    const child = spawnPlayer(file);
    if (!child) return fail("audio: no player available (install ffplay)");
    const id = `audio-${++audioSeq}`;
    audioSessions.set(id, { pid: child.pid ?? 0, child });
    return ok({ session_id: id });
  }));
  reg("__host_audio_effect", gated("audio_effect", async (p: unknown) => {
    const child = spawnPlayer(String(p ?? ""));
    if (!child) return fail("audio: no player available (install ffplay)");
    const id = `audio-${++audioSeq}`;
    audioSessions.set(id, { pid: child.pid ?? 0, child });
    return ok({ session_id: id });
  }));
  reg("__host_audio_control", gated("audio_control", async (session: unknown, action: unknown, optsRaw: unknown) => {
    const s = audioSessions.get(String(session ?? ""));
    const act = String(action ?? "");
    try {
      if (!s?.child) return fail("audio: unknown session");
      if (act === "stop") s.child.kill();
      else if (act === "pause") s.child.kill("SIGSTOP");
      else if (act === "resume" || act === "toggle") s.child.kill("SIGCONT");
      else if (act === "set_volume" || act === "update_metadata") { /* best-effort no-op */ }
      else return fail(`audio: unsupported control '${act}'`);
      void asObj(optsRaw);
      return ok();
    } catch (e) { return fail(String(e)); }
  }));
  reg("__host_audio_state", async (session: unknown) => {
    const s = audioSessions.get(String(session ?? ""));
    let active = false;
    if (s?.pid) {
      try { process.kill(s.pid, 0); active = true; } catch { active = false; }
    }
    return ok({
      active,
      state: {
        session_id: String(session ?? ""), plugin_id: "", state: active ? "playing" : "stopped",
        volume: 0, position_seconds: 0, duration_seconds: 0,
      },
    });
  });

  // windows ---------------------------------------------------------------------
  const windowEventHandler = (hook: string, inv: { source: string; label: string; command: string }) =>
    async (wctx: unknown, ev: Obj) => {
      await runtime.runHook(inv.source, inv.label, inv.command, hook, [{
        type: str(ev.Type), window_id: str(ev.WindowID),
        document_id: str(ev.DocumentID), data: ev.Data ?? null, err_msg: str(ev.ErrMsg),
      }], wctx);
    };
  reg("__host_window_create", gated("window_create", async (optsRaw: unknown) => {
    const o = asObj(optsRaw);
    const inv = currentInvocation();
    const hook = str(o.on_event) || "on_window_event";
    const contentData = typeof o.content === "string" ? o.content : JSON.stringify(o.content ?? o.data ?? "");
    try {
      const res = await api.CreateWindow(ctx, {
        Content: { Type: "woxview", Data: contentData },
        Window: o.window ?? o,
        OnEvent: windowEventHandler(hook, inv),
      });
      return ok({ window_id: res?.WindowID ?? "", success: res?.Success ?? true, err_msg: res?.ErrMsg ?? "" });
    } catch (e) { return fail(String(e)); }
  }));
  const winOp = (method: string) => gated(method, async (id: unknown, optsRaw: unknown) => {
    const fn = (api as Obj)[method];
    if (typeof fn !== "function") return fail(`${method} unavailable`);
    try {
      const res = await fn.call(api, ctx, String(id ?? ""), asObj(optsRaw));
      return ok({ success: res?.Success ?? true, err_msg: res?.ErrMsg ?? "" });
    } catch (e) { return fail(String(e)); }
  });
  reg("__host_window_show", winOp("WindowShow"));
  reg("__host_window_hide", winOp("WindowHide"));
  reg("__host_window_close", winOp("WindowClose"));
  reg("__host_window_set_options", winOp("WindowSetOptions"));
  reg("__host_window_content_set", winOp("WindowContentSet"));
  reg("__host_window_content_update", winOp("WindowContentUpdate"));
  reg("__host_window_content_command", winOp("WindowContentCommand"));
  reg("__host_window_get_bounds", async (id: unknown) => {
    try {
      const res = await api.WindowGetBounds(ctx, String(id ?? ""), {});
      return ok({ bounds: res?.Bounds ?? null, restore_bounds: res?.RestoreBounds ?? null });
    } catch (e) { return fail(String(e)); }
  });
  reg("__host_window_save_file", gated("window_save_file", async (id: unknown, optsRaw: unknown) => {
    const o = asObj(optsRaw);
    try {
      const res = await api.WindowSaveFile(ctx, String(id ?? ""), {
        Title: str(o.title), DefaultFileName: str(o.default_file_name),
        Extension: str(o.extension), Content: str(o.content),
        ContentBase64: str(o.content_base64),
      });
      return ok({ path: res?.Path ?? "", cancelled: bool(res?.Cancelled) });
    } catch (e) { return fail(String(e)); }
  }));

  // downloads ---------------------------------------------------------------------
  reg("__host_download_start", gated("download_start", async (optsRaw: unknown) => {
    const o = asObj(optsRaw);
    const id = str(o.id) || `dl-${Date.now()}`;
    const existing = downloads.get(id);
    if (existing && (existing.state === "pending" || existing.state === "downloading")) {
      return ok({ job: downloadJson(existing), already_running: true });
    }
    const job: DownloadJob = {
      id, state: "pending", bytesDone: 0, bytesTotal: 0,
      cacheKey: str(o.cache_key), error: "", controller: new AbortController(),
    };
    downloads.set(id, job);
    const inv = currentInvocation();
    const hook = o.on_progress ? String(o.on_progress) : null;
    const headers = (o.headers && typeof o.headers === "object" ? o.headers : {}) as Record<string, string>;
    void (async () => {
      const urls = [str(o.url), ...(Array.isArray(o.fallback_urls) ? (o.fallback_urls as unknown[]).map(String) : [])]
        .filter(Boolean);
      const dest = safeJoin(cacheDir(), job.cacheKey || id);
      ensureDir(path.dirname(dest));
      let lastError: unknown = null;
      for (const url of urls) {
        try {
          job.state = "downloading";
          job.bytesDone = 0;
          const res = await fetch(url, { headers, signal: job.controller?.signal });
          if (!res.ok && res.status !== 206) throw new Error(`HTTP ${res.status}`);
          job.bytesTotal = Number(res.headers.get("content-length") ?? 0);
          const out = fs.createWriteStream(dest);
          const reader = res.body?.getReader();
          if (!reader) throw new Error("no response body");
          let lastHookAt = 0;
          const hash = str(o.integrity).startsWith("sha512-")
            ? await import("crypto").then((c) => c.createHash("sha512"))
            : null;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const chunk = Buffer.from(value);
            out.write(chunk);
            hash?.update(chunk);
            job.bytesDone += chunk.length;
            if (hook && Date.now() - lastHookAt > 250) {
              lastHookAt = Date.now();
              const cont = await runtime.runHook(inv.source, inv.label, inv.command, hook, [downloadJson(job)], ctx);
              if (cont === false) { job.controller?.abort(); break; }
            }
          }
          out.end();
          if (job.controller?.signal.aborted) {
            job.state = "canceled";
            break;
          }
          if (hash) {
            job.state = "verifying";
            const actual = `sha512-${hash.digest("base64")}`;
            if (actual !== str(o.integrity)) {
              try { fs.rmSync(dest, { force: true }); } catch { /* ignore */ }
              throw new Error(`integrity mismatch (expected ${str(o.integrity)}, got ${actual})`);
            }
          }
          job.state = "completed";
          lastError = null;
          break;
        } catch (e) {
          lastError = e;
          if (job.controller?.signal.aborted) {
            job.state = "canceled";
            break;
          }
          // try next fallback URL
        }
      }
      if (lastError) {
        job.state = job.controller?.signal.aborted ? "canceled" : "failed";
        job.error = String(lastError);
      }
      if (hook) {
        await runtime.runHook(inv.source, inv.label, inv.command, hook, [downloadJson(job)], ctx);
      }
    })();
    return ok({ job: downloadJson(job), already_running: false });
  }));
  reg("__host_download_status", async (id: unknown) => {
    const job = downloads.get(String(id ?? ""));
    return ok({ found: !!job, job: job ? downloadJson(job) : downloadJson({ id: String(id ?? ""), state: "unknown", bytesDone: 0, bytesTotal: 0, cacheKey: "", error: "" }) });
  });
  reg("__host_download_cancel", gated("download_cancel", async (id: unknown) => {
    const job = downloads.get(String(id ?? ""));
    if (job) job.controller?.abort();
    return ok({ canceled: !!job });
  }));
  reg("__host_download_delete_cache", gated("download_delete_cache", async (key: unknown) => {
    try { fs.rmSync(safeJoin(cacheDir(), String(key ?? "")), { force: true }); return ok(); }
    catch (e) { return fail(String(e)); }
  }));

  // archives -----------------------------------------------------------------------
  reg("__host_archive_open", async (optsRaw: unknown) => {
    const o = asObj(optsRaw);
    const filePath = safeJoin(cacheDir(), str(o.cache_key));
    try {
      const buf = fs.readFileSync(filePath);
      let entries: ArchiveEntry[];
      if (buf[0] === 0x1f && buf[1] === 0x8b) entries = parseTar(zlib.gunzipSync(buf));
      else if (buf[0] === 0x50 && buf[1] === 0x4b) entries = parseZip(buf);
      else entries = parseTar(buf);
      const prefix = str(o.prefix);
      const suffix = str(o.suffix);
      if (prefix) entries = entries.filter((e) => e.name.startsWith(prefix));
      if (suffix) entries = entries.filter((e) => e.name.endsWith(suffix));
      const handle = `archive-${++archiveSeq}`;
      archives.set(handle, { entries, index: 0 });
      return ok({ handle, total_entries: entries.length });
    } catch (e) { return fail(String(e)); }
  });
  reg("__host_archive_read_next", async (optsRaw: unknown) => {
    const o = asObj(optsRaw);
    const arc = archives.get(str(o.handle));
    if (!arc) return fail("unknown archive handle");
    if (arc.index >= arc.entries.length) {
      return ok({ eof: true, name: "", size: 0, data: "", data_base64: "", truncated: false });
    }
    const entry = arc.entries[arc.index++];
    const maxBytes = num(o.max_bytes);
    let data = entry.data;
    let truncated = false;
    if (maxBytes && maxBytes > 0 && data.length > maxBytes) {
      data = data.subarray(0, maxBytes);
      truncated = true;
    }
    const binary = bool(o.binary);
    return ok({
      eof: false, name: entry.name, size: entry.data.length,
      data: binary ? "" : data.toString("utf-8"),
      data_base64: binary ? data.toString("base64") : "",
      truncated,
    });
  });
  reg("__host_archive_close", gated("archive_close", async (optsRaw: unknown) => {
    const o = asObj(optsRaw);
    const handle = str(o.handle) || String(optsRaw ?? "");
    archives.delete(handle);
    return ok();
  }));

  void os;
}

