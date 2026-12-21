import assert from "node:assert";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wox-luascripts-test-"));
// Hermetic home: plugin data dir derives from homedir() at init time.
process.env.USERPROFILE = tmpRoot;
process.env.HOME = tmpRoot;
const scriptsDir = path.join(tmpRoot, "scripts-src");
fs.mkdirSync(scriptsDir, { recursive: true });
// Local HTTP fixture: /slow answers after 2s, everything else immediately.
const slowServer = http.createServer((req, res) => {
  const delay = req.url === "/slow" ? 2000 : req.url.startsWith("/medium") ? 700 : 0;
  setTimeout(() => {
    if (res.destroyed) return;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true }));
  }, delay);
});
await new Promise((resolve, reject) => {
  slowServer.once("error", reject);
  slowServer.listen(0, "127.0.0.1", resolve);
});
const testPort = slowServer.address().port;
fs.writeFileSync(
  path.join(scriptsDir, "exectest.lua"),
  `return {
  name = "exectest",
  description = "exec probe",
  global = true,
  on_query = function(q)
    local r = wox.exec({ cmd = "node", args = { "-e", "process.stdout.write('ok42')" } })
    local has_time = os.time() ~= nil and os.time() > 0
    local year = os.date("%Y")
    return { { title = "code=" .. r.code .. " out=" .. (r.stdout or "") .. " time=" .. tostring(has_time and year ~= nil), copy = "x" } }
  end,
}`,
);
fs.writeFileSync(
  path.join(scriptsDir, "exacttest.lua"),
  `return {
  name = "exacttest",
  description = "match_exact probe",
  global = true,
  match_exact = true,
  on_query = function(q)
    return { { title = "ExactTitle", copy = "x" } }
  end,
}`,
);
fs.writeFileSync(
  path.join(scriptsDir, "persisttest.lua"),
  `return {
  name = "persisttest",
  description = "persist probe",
  persist = true,
  on_query = function(q)
    wox.persist.n = (wox.persist.n or 0) + 1
    return { { title = "n=" .. wox.persist.n, copy = "x" } }
  end,
}`,
);
fs.writeFileSync(
  path.join(scriptsDir, "persistother.lua"),
  `return {
  name = "persistother",
  description = "persist probe (second script)",
  persist = true,
  on_query = function(q)
    wox.persist.n = (wox.persist.n or 0) + 1
    return { { title = "n=" .. wox.persist.n, copy = "x" } }
  end,
}`,
);
fs.writeFileSync(
  path.join(scriptsDir, "localtest.lua"),
  `local n = 0
return {
  name = "localtest",
  description = "non-persist probe",
  on_query = function(q)
    n = n + 1
    return { { title = "n=" .. n, copy = "x" } }
  end,
}`,
);
fs.writeFileSync(path.join(scriptsDir, "helper-data.txt"), "sibling-ok");
fs.writeFileSync(
  path.join(scriptsDir, "helper-icon.png"),
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=",
    "base64",
  ),
);
fs.writeFileSync(
  path.join(scriptsDir, "helpertest.lua"),
  `return {
  name = "helpertest",
  description = "ease helpers probe",
  icon = { type = "relative", data = "helper-icon.png" },
  on_query = function(q)
    local dir_ok = wox.script_dir():find("scripts%-src") ~= nil
    local r = wox.fs.read_file({ path = "helper-data.txt" })
    local file_ok = r ~= nil and r.success and r.data == "sibling-ok"
    local d = wox.json.decode('{"a":[1,2,{"b":true}],"o":{"x":[3]}}')
    local json_ok = type(d.a) == "table" and d.a[2] == 2 and type(d.a[3]) == "table"
      and d.a[3].b == true and type(d.o.x) == "table" and d.o.x[1] == 3
    local fv, ferr, fres = wox.http.fetch_json("http://127.0.0.1:1/nope", { timeout_ms = 300 })
    local fetch_ok = fv == nil and ferr ~= nil and wox.util.is_table(fres) and fres.success == false
    local batch = wox.http.fetch_batch({ requests = { { url = "http://127.0.0.1:1/nope", id = "req-a", timeout_ms = 300 } } })
    local batch_ok = batch ~= nil and batch.results ~= nil and batch.results[1] ~= nil and batch.results[1].id == "req-a"
    wox.cache.write_json("helpertest/k.json", { n = 42, arr = { 1, 2 } })
    local back = wox.cache.read_json("helpertest/k.json")
    local cache_ok = back ~= nil and back.n == 42 and type(back.arr) == "table" and back.arr[2] == 2
    local util_ok = wox.util.percent_encode("a b+c~d%") == "a%20b%2Bc~d%25"
      and wox.util.percent_encode("a b", true) == "a+b"
      and wox.util.trim("  x ") == "x"
      and wox.util.replace_all("a-b-a", "a", "z") == "z-b-z"
      and wox.util.contains("hello", "ell")
      and wox.util.starts_with("hello", "he") and wox.util.ends_with("hello", "lo")
      and wox.util.split("a,b,,c", ",")[4] == "c"
      and wox.util.truncate("hello world", 5) == "hell…"
      and wox.util.fold("Salón Ñandú") == "salon nandu"
      and wox.util.cap_first("open") == "Open"
      and wox.util.is_table({}) and not wox.util.is_table("x")
    local ref_ok = q:refinement("category") == ""
    local rest_ok = q:rest() == "" and q:arg(1) == nil
    local batch_by_id_ok = batch ~= nil and batch.by_id ~= nil and batch.by_id["req-a"] ~= nil and batch.ok_count == 0 and batch.total == 1
    -- v1.7 helpers: fs sugar, unicode fold, fuzzy, ini, hotkeys, factories,
    -- fetch_json success returns, fetch_cached, cache.get_or_fetch, query shape.
    local fs_e1 = wox.fs.exists("helper-data.txt")
    local fs_e2 = not wox.fs.exists("nope.txt")
    local fs_rt = wox.fs.read_text("helper-data.txt") == "sibling-ok"
    local fs_ea = wox.fs.exists_any({ "nope.txt", "helper-data.txt" }) == "helper-data.txt"
    local fs_ok = fs_e1 and fs_e2 and fs_rt and fs_ea
    local fs_detail = (fs_e1 and "1" or "0") .. (fs_e2 and "1" or "0") .. (fs_rt and "1" or "0") .. (fs_ea and "1" or "0")
    local fold2_ok = wox.util.fold("Łódź Æther Œuvre Straße") == "lodz aether oeuvre strasse"
    local fuzzy_ok = wox.util.fuzzy_score("salon persiana", { { text = "Persiana 1 del salón", weight = 10 }, { text = "cover.x", weight = 2 } }) == 1600
      and wox.util.fuzzy_score("zzzqq", { "alpha beta" }) == 0
      and wox.util.fuzzy_match("pers", { "Persiana" })
    local ini = wox.util.parse_ini('[General]\\nname="A B"\\nn=1\\n[Other]\\nx=2\\n')
    local ini_ok = ini.General ~= nil and ini.General.name == "A B" and ini.General.n == "1" and ini.Other.x == "2"
      and wox.util.parse_ini('[General]\\nname="A B"\\n', "General").name == "A B"
    local hk_ok = wox.util.normalize_hotkey("primary+shift+c") == "ctrl+shift+c"
    local md = wox.preview.markdown("T", { { label = "K", value = "V" }, { label = "Skip", value = "" } }, { body = "tail" })
    local factory_ok = md.type == "markdown" and md.data:find("%- %*%*K:%*%* V") ~= nil and md.data:find("tail") ~= nil
      and wox.action.copy("x", { hotkey = "primary+c" }).hotkey == "ctrl+c"
      and wox.result.error("E", "boom").subtitle == "boom"
    local fj_data, fj_err, fj_res, fj_body = wox.http.fetch_json("http://127.0.0.1:${testPort}/fast")
    local fj_ok = fj_data ~= nil and fj_data.ok == true and fj_res ~= nil and fj_res.status_code == 200 and type(fj_body) == "string" and fj_body:find("ok") ~= nil
    local fc1 = wox.http.fetch_cached({ url = "http://127.0.0.1:${testPort}/fast", ttl_ms = 60000, json = true })
    local fc2 = wox.http.fetch_cached({ url = "http://127.0.0.1:${testPort}/fast", ttl_ms = 60000, json = true })
    local fc_ok = fc1 ~= nil and fc1.from_cache == false and fc1.decoded ~= nil and fc1.decoded.ok == true
      and fc2 ~= nil and fc2.from_cache == true and fc2.stale == false
    local gof_calls = 0
    local gof1 = wox.cache.get_or_fetch("helpertest/gof", 60000, function() gof_calls = gof_calls + 1; return { n = 42 } end)
    local gof2 = wox.cache.get_or_fetch("helpertest/gof", 60000, function() gof_calls = gof_calls + 1; return { n = 99 } end)
    local gof_ok = gof1 ~= nil and gof1.n == 42 and gof2 ~= nil and gof2.n == 42 and gof_calls == 1
    local shape_ok = type(q.search) == "string" and type(q.args) == "table" and type(q.context_data) == "table"
      and q:rest() == q.search and q.query_text == q.search
    local function b(x) return x and "1" or "0" end
    local title = "dir=" .. b(dir_ok) .. " file=" .. b(file_ok) .. " json=" .. b(json_ok)
      .. " fetch=" .. b(fetch_ok) .. " batch=" .. b(batch_ok) .. " cache=" .. b(cache_ok) .. " util=" .. b(util_ok)
      .. " ref=" .. b(ref_ok) .. " rest=" .. b(rest_ok) .. " fs=" .. b(fs_ok) .. " fold2=" .. b(fold2_ok)
      .. " fuzzy=" .. b(fuzzy_ok) .. " ini=" .. b(ini_ok) .. " hk=" .. b(hk_ok) .. " fac=" .. b(factory_ok)
      .. " fj=" .. b(fj_ok) .. " fc=" .. b(fc_ok) .. " gof=" .. b(gof_ok) .. " shape=" .. b(shape_ok)
      .. " byid=" .. b(batch_by_id_ok) .. " fsd=" .. fs_detail
    return { { title = title, copy = "x", icon = { type = "relative", data = "helper-icon.png" } } }
  end,
}`,
);

fs.writeFileSync(
  path.join(scriptsDir, "testlib.lua"),
  `return {
  library = true,
  greet = function(name) return "hello " .. name end,
}`,
);
fs.writeFileSync(
  path.join(scriptsDir, "libtest.lua"),
  `return {
  name = "libtest",
  description = "library require probe",
  on_query = function(q)
    local lib = require("testlib")
    return { { title = lib.greet("wox"), copy = "x" } }
  end,
}`,
);

fs.writeFileSync(
  path.join(scriptsDir, "scoretest.lua"),
  `return {
  name = "scoretest",
  description = "score ordering probe",
  on_query = function(q)
    return {
      { title = "Low", score = 10, copy = "x" },
      { title = "High", score = 30, copy = "x" },
      { title = "Plain", copy = "x" },
    }
  end,
}`,
);

fs.writeFileSync(
  path.join(scriptsDir, "datatest.lua"),
  `return {
  name = "datatest",
  description = "per-action data probe",
  on_query = function(q)
    return {
      {
        title = "Probe",
        data = { device = "psalon1", mode = "result", level = 2, label = "x", cfg = { retries = 3, flags = { true, false } } },
        actions = {
          { name = "Open", action = "probe", data = { cmd = "open" } },
          { name = "Close", action = "probe", data = { cmd = "close", mode = "action", level = 5 } },
        },
      },
    }
  end,
  on_restore = function(req)
    local d = req.data or {}
    return { title = "Restored:" .. tostring(d.cfg and d.cfg.retries) .. ":" .. type(d.level) .. ":" .. tostring(d.label) }
  end,
  actions = {
    probe = function(ctx)
      local d = ctx.data or {}
      wox.toast("data=" .. tostring(d.cmd) .. ":" .. tostring(d.device) .. ":" .. tostring(d.mode)
        .. " lvl=" .. tostring(d.level) .. "(" .. type(d.level) .. ")"
        .. " retries=" .. tostring(d.cfg and d.cfg.retries)
        .. " flag2=" .. tostring(d.cfg and d.cfg.flags and d.cfg.flags[2])
        .. " label=" .. tostring(d.label))
      return {}
    end,
  },
}`,
);

fs.writeFileSync(
  path.join(scriptsDir, "alarmtest.lua"),
  `return {
  name = "alarmtest",
  description = "alarm payload probe",
  on_query = function(q)
    return { { title = "AlarmProbe", actions = { { name = "Schedule", action = "schedule", default = true } } } }
  end,
  on_alarm = function(a)
    local d = a.data or {}
    wox.toast("alarm=" .. tostring(d.cmd) .. ":" .. tostring(d.n) .. ":" .. type(a.data) .. ":" .. tostring(a.name))
  end,
  actions = {
    schedule = function(ctx)
      local r = wox.alarm.create({ name = "alarmtest1", delay_ms = 150, data = { cmd = "open", n = 7 } })
      wox.toast("created=" .. tostring(r.success))
      return {}
    end,
  },
}`,
);

fs.writeFileSync(
  path.join(scriptsDir, "budgettest.lua"),
  `return {
  name = "budgettest",
  description = "per-hook budget probe",
  budgets = { query = 300 },
  on_query = function(q)
    local r = wox.http.fetch({ url = "http://127.0.0.1:${testPort}/slow", method = "GET", timeout_ms = 8000 })
    return { { title = "fetch=" .. tostring(r and r.success), copy = "x" } }
  end,
}`,
);
fs.writeFileSync(
  path.join(scriptsDir, "fasttest.lua"),
  `return {
  name = "fasttest",
  description = "un-budgeted fetch probe",
  on_query = function(q)
    local r = wox.http.fetch({ url = "http://127.0.0.1:${testPort}/fast", method = "GET", timeout_ms = 8000 })
    return { { title = "fetch=" .. tostring(r and r.success), copy = "x" } }
  end,
}`,
);

fs.writeFileSync(
  path.join(scriptsDir, "debouncetest.lua"),
  `return {
  name = "debouncetest",
  description = "debounce probe",
  debounce_ms = 200,
  on_query = function(q)
    return { { title = "debounced:" .. q.search, copy = "x" } }
  end,
}`,
);
fs.writeFileSync(
  path.join(scriptsDir, "canceltest.lua"),
  `return {
  name = "canceltest",
  description = "cancellation probe",
  on_query = function(q)
    local r = wox.http.fetch({ url = "http://127.0.0.1:${testPort}/medium", method = "GET", timeout_ms = 5000 })
    return { { title = "canceled=" .. tostring(wox.is_canceled()) .. " fetch=" .. tostring(r and r.success), copy = "x" } }
  end,
}`,
);
fs.writeFileSync(
  path.join(scriptsDir, "alarmdecltest.lua"),
  `return {
  name = "alarmdecltest",
  description = "declarative alarm probe",
  alarms = { { name = "decl1", delay_ms = 250, data = { x = 9 } } },
  on_query = function(q)
    return { { title = "AlarmDeclProbe", copy = "x" } }
  end,
  on_alarm = function(a)
    local d = a.data or {}
    wox.toast("declalarm=" .. tostring(a.name) .. ":" .. tostring(d.x))
  end,
}`,
);
fs.writeFileSync(
  path.join(scriptsDir, "scopetest.lua"),
  `return {
  name = "scopetest",
  description = "structured change_query + restore_cache probe",
  on_query = function(q)
    return {
      {
        title = "ScopeProbe",
        score = 5,
        icon = { type = "url", data = "https://example.com/favicon.ico" },
        restore_cache = true,
        data = { n = 5 },
        actions = {
          { name = "Scope", change_query = { args = { "hello" } }, default = true },
          { name = "Page", change_query = { text = "lua scopetest ", context_data = { page = 3 } }, hotkey = "primary+shift+p" },
        },
      },
    }
  end,
}`,
);
fs.writeFileSync(
  path.join(scriptsDir, "migtest.lua"),
  `return {
  name = "migtest",
  description = "legacy migration probe",
  on_query = function(q)
    return { { title = "MigProbe", copy = "x" } }
  end,
  on_restore = function(req)
    local d = req.data or {}
    return { title = "Mig:" .. tostring(d.cfg and d.cfg.retries) .. ":" .. type(d.cfg) }
  end,
}`,
);
fs.writeFileSync(
  path.join(scriptsDir, "defertest.lua"),
  `return {
  name = "defertest",
  description = "wox.defer probe",
  on_query = function(q)
    return { { title = "DeferProbe", actions = { { name = "Later", action = "later", default = true } } } }
  end,
  actions = {
    later = function(ctx)
      local r = wox.defer("filled", 100, { msg = "hi" })
      return { toast = "deferred=" .. tostring(r.success) }
    end,
    filled = function(ctx)
      wox.toast("filled=" .. tostring(ctx.data and ctx.data.msg))
      return {}
    end,
  },
}`,
);

const calls = { toast: [], copy: [], log: [], changeQuery: [] };
const fakeApi = {
  Log: async (_ctx, level, msg) => { calls.log.push(`${level}: ${msg}`); },
  GetTranslation: async (_ctx, key) => key,
  GetSetting: async (_ctx, key) => (key === "scriptsDir" ? scriptsDir : ""),
  SaveSetting: async () => {},
  SetSetting: async () => ({ Success: true }),
  SetSettings: async () => ({ Success: true }),
  ListSettings: async () => ({ Success: true, Items: [], NextCursor: "" }),
  GetCacheFolder: async () => path.join(tmpRoot, "cache"),
  Copy: async (_ctx, params) => { calls.copy.push(params); return { Success: true }; },
  ShowToastMsg: async (_ctx, opt) => { calls.toast.push(opt); return { Success: true }; },
  ShowToolbarMsg: async () => {},
  ClearToolbarMsg: async () => {},
  PushAttention: async () => {},
  ChangeQuery: async (_ctx, q) => { calls.changeQuery.push(q); },
  HideApp: async () => {},
  ShowApp: async () => {},
  IsVisible: async () => true,
  RefreshQuery: async () => {},
  UpdateResult: async () => {},
  GetThemeColors: async () => ({ Background: "#000", Text: "#fff", Dark: true }),
  MatchStrings: async () => ({ Success: true, Matches: [] }),
  AcquireKeepAlive: async () => ({ Success: true, LeaseID: "lease-1" }),
  ReleaseKeepAlive: async () => ({ Success: true }),
  OnSettingChanged: async () => {},
  RegisterPluginTool: async () => ({ Error: null }),
  RegisterResultAction: async () => ({ Success: true }),
  CreateWindow: async () => ({ Success: true, WindowID: "w1" }),
  WindowShow: async () => ({ Success: true }),
  WindowHide: async () => ({ Success: true }),
  WindowClose: async () => ({ Success: true }),
  WindowSetOptions: async () => ({ Success: true }),
  WindowContentSet: async () => ({ Success: true }),
  WindowContentUpdate: async () => ({ Success: true }),
  WindowContentCommand: async () => ({ Success: true }),
  WindowGetBounds: async () => ({ Success: true, Bounds: { X: 0, Y: 0, Width: 800, Height: 600 } }),
  WindowSaveFile: async () => ({ Success: true, Cancelled: true, Path: "" }),
  UpdatePluginPreview: async () => ({ Success: true }),
  UpdatePluginPreviewData: async () => ({ Success: true }),
};

const require2 = createRequire(import.meta.url);
const bundle = require2(path.resolve("dist/index.js"));
const plugin = bundle.plugin ?? bundle.default ?? bundle;
assert.ok(plugin && typeof plugin.init === "function", "plugin export shape");

const ctx = { SessionId: "test-session" };
const pluginDir = path.resolve("dist");
// Simulate the host extracting methods as bare references (loses `this`).
const initFn = plugin.init;
const queryFn = plugin.query;
await initFn(ctx, { API: fakeApi, PluginDirectory: pluginDir });

// lua-triggered hi command
let res = await queryFn(ctx, {
  Type: "input", TriggerKeyword: "lua", Command: "", Search: "hi Wox", RawQuery: "lua hi Wox",
});
if (res.Results[0]?.Title !== "Hello, Wox!") {
  console.log("DEBUG first result:", JSON.stringify(res.Results[0], null, 2).slice(0, 1500));
}
assert.equal(res.Results[0].Title, "Hello, Wox!", "lua hi title");

// default action (Lua greet) -> toasts
const def = res.Results[0].Actions.find((a) => a.IsDefault) ?? res.Results[0].Actions[0];
await def.Action(ctx, {});
assert.ok(calls.toast.length >= 1, "greet action produced a toast");
assert.ok(calls.copy.length >= 1, "greet action copied greeting");

// global hi command (no trigger)
res = await queryFn(ctx, {
  Type: "input", TriggerKeyword: "", Command: "", Search: "hi Wox", RawQuery: "hi Wox",
});
assert.ok(res.Results.some((r) => r.Title === "Hello, Wox!"), "global hi result present");

// global prefix completion: still-typing `exe` offers exectest; Enter completes into the scoped invocation
res = await queryFn(ctx, {
  Type: "input", TriggerKeyword: "", Command: "", Search: "exe", RawQuery: "exe",
});
const completion = res.Results.find((r) => r.Title === "exectest");
assert.ok(completion, "global prefix completion present for exe");
const compAction = completion.Actions.find((a) => a.IsDefault) ?? completion.Actions[0];
await compAction.Action(ctx, {});
assert.equal(calls.changeQuery.at(-1)?.QueryText, "lua exectest ", "completion rewrites to the scoped lua invocation");

// too-short prefix and prefix-with-args: no completion, no dispatch
res = await queryFn(ctx, {
  Type: "input", TriggerKeyword: "", Command: "", Search: "e", RawQuery: "e",
});
assert.ok(!res.Results.some((r) => r.Title === "exectest"), "1-char prefix gets no completion");
res = await queryFn(ctx, {
  Type: "input", TriggerKeyword: "", Command: "", Search: "exe foo", RawQuery: "exe foo",
});
assert.ok(!res.Results.some((r) => r.Title === "exectest"), "prefix with args gets no completion");
assert.ok(!res.Results.some((r) => String(r.Title).includes("ok42")), "prefix with args is not dispatched");

// match_exact globals: never completed on a prefix, still dispatched on the full name
res = await queryFn(ctx, {
  Type: "input", TriggerKeyword: "", Command: "", Search: "exac", RawQuery: "exac",
});
assert.ok(!res.Results.some((r) => r.Title === "exacttest"), "match_exact command is not completed");
res = await queryFn(ctx, {
  Type: "input", TriggerKeyword: "", Command: "", Search: "exacttest", RawQuery: "exacttest",
});
assert.ok(res.Results.some((r) => r.Title === "ExactTitle"), "match_exact full name dispatches");

// exec from Lua
res = await queryFn(ctx, {
  Type: "input", TriggerKeyword: "", Command: "", Search: "exectest", RawQuery: "exectest",
});
assert.ok(
  res.Results.some((r) => String(r.Title).includes("ok42") && String(r.Title).includes("time=true")),
  `exec+os.time output present, got ${JSON.stringify(res.Results?.[0]?.Title)}`,
);

// persist=true: wox.persist survives across queries (pooled engine)
for (const expected of [1, 2, 3]) {
  res = await queryFn(ctx, {
    Type: "input", TriggerKeyword: "lua", Command: "", Search: "persisttest", RawQuery: "lua persisttest",
  });
  assert.equal(res.Results[0]?.Title, `n=${expected}`, "persist counter survives queries");
}

// a second persist script gets its own pool (counter starts at 1)
for (const expected of [1, 2]) {
  res = await queryFn(ctx, {
    Type: "input", TriggerKeyword: "lua", Command: "", Search: "persistother", RawQuery: "lua persistother",
  });
  assert.equal(res.Results[0]?.Title, `n=${expected}`, "second persist script has its own pool");
}

// non-persist: chunk locals still reset on every invocation
for (let i = 0; i < 2; i++) {
  res = await queryFn(ctx, {
    Type: "input", TriggerKeyword: "lua", Command: "", Search: "localtest", RawQuery: "lua localtest",
  });
  assert.equal(res.Results[0]?.Title, "n=1", "non-persist locals reset per query");
}

// lua reload: query only previews; Enter performs the forced rescan
{
  const toastBefore = calls.toast.length;
  res = await queryFn(ctx, {
    Type: "input", TriggerKeyword: "lua", Command: "", Search: "reload", RawQuery: "lua reload",
  });
  assert.equal(res.Results[0]?.Title, "Reload Lua scripts", "reload query previews without reloading");
  const reloadAction = res.Results[0]?.Actions?.find((a) => a.IsDefault) ?? res.Results[0]?.Actions?.[0];
  assert.equal(reloadAction?.Name, "Reload scripts", "reload default action is Reload (not Pin)");
  assert.equal(calls.toast.length, toastBefore, "reload query does not reload/toast eagerly");
  await reloadAction.Action(ctx, {});
  assert.ok(
    calls.toast.length > toastBefore && /Reloaded:/.test(calls.toast.at(-1)?.Message ?? ""),
    "reload action toasts counts",
  );
  assert.equal(calls.changeQuery.at(-1)?.QueryText, "lua list", "reload action shows updated list");
}

// lua open: query only previews; Enter opens the folder (action not invoked here)
res = await queryFn(ctx, {
  Type: "input", TriggerKeyword: "lua", Command: "", Search: "open", RawQuery: "lua open",
});
assert.equal(res.Results[0]?.Title, "Open scripts folder", "open query previews without opening");
assert.equal(
  res.Results[0]?.Actions?.find((a) => a.IsDefault)?.Name,
  "Open scripts folder",
  "open default action opens folder (not Pin)",
);

// ease helpers: script_dir/relative fs, plain-table JSON decode,
// fetch_json errors, cache JSON, wox.util, q:refinement
res = await queryFn(ctx, {
  Type: "input", TriggerKeyword: "lua", Command: "", Search: "helpertest", RawQuery: "lua helpertest",
});
assert.equal(
  res.Results[0]?.Title,
  "dir=1 file=1 json=1 fetch=1 batch=1 cache=1 util=1 ref=1 rest=1 fs=1 fold2=1 fuzzy=1 ini=1 hk=1 fac=1 fj=1 fc=1 gof=1 shape=1 byid=1 fsd=1111",
  `ease helpers probe, got ${res.Results[0]?.Title} / ${res.Results[0]?.SubTitle}`,
);
const helperIcon = res.Results[0]?.Icon;
assert.equal(helperIcon?.ImageType, "base64", "relative result icon embedded as base64");
assert.ok(
  Buffer.from(helperIcon.ImageData, "base64").subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
  "relative icon carries PNG bytes",
);

// command listing: spec icon relative path resolves against the script folder
res = await queryFn(ctx, {
  Type: "input", TriggerKeyword: "lua", Command: "", Search: "helpert", RawQuery: "lua helpert",
});
const listing = res.Results.find((r) => r.Title === "helpertest");
assert.ok(listing, "listing shows helpertest");
assert.equal(listing.Icon?.ImageType, "base64", "listing icon embedded from relative path");

// library=true: require() loads the sibling module at query time, and the
// library itself registers no command and no doctor error.
res = await queryFn(ctx, {
  Type: "input", TriggerKeyword: "lua", Command: "", Search: "libtest", RawQuery: "lua libtest",
});
assert.equal(res.Results[0]?.Title, "hello wox", `library require probe, got ${res.Results[0]?.Title}`);
res = await queryFn(ctx, {
  Type: "input", TriggerKeyword: "lua", Command: "", Search: "testlib", RawQuery: "lua testlib",
});
assert.ok(
  !res.Results.some((r) => r.Title === "testlib" || r.Title === "hello wox"),
  "library must not surface as a command",
);
res = await queryFn(ctx, {
  Type: "input", TriggerKeyword: "lua", Command: "", Search: "doctor", RawQuery: "lua doctor",
});
const doctorText = res.Results[0]?.Preview?.PreviewData ?? "";
assert.ok(doctorText.includes("1 libraries"), `doctor counts the library, got: ${doctorText}`);
assert.ok(!doctorText.includes("Script errors"), `doctor must not error on the library, got: ${doctorText}`);
const libRow = res.Results.find((r) => r.Title === "testlib.lua");
assert.ok(libRow?.SubTitle?.includes("library"), `doctor labels testlib.lua as library, got: ${libRow?.SubTitle}`);

// additive score boost: authored differences survive (30 vs 10 stay 20 apart
// above the 1,000,000 explicit-command boost; un-scored results land on it)
res = await queryFn(ctx, {
  Type: "input", TriggerKeyword: "lua", Command: "", Search: "scoretest", RawQuery: "lua scoretest",
});
const scoreOf = (title) => res.Results.find((r) => r.Title === title)?.Score;
assert.equal(scoreOf("High"), 1000030, "authored score 30 boosted additively");
assert.equal(scoreOf("Low"), 1000010, "authored score 10 boosted additively");
assert.equal(scoreOf("Plain"), 1000000, "un-scored result lands on the boost floor");

// per-action data: merged over result data in both ContextData and ctx.data
res = await queryFn(ctx, {
  Type: "input", TriggerKeyword: "lua", Command: "", Search: "datatest", RawQuery: "lua datatest",
});
const probeResult = res.Results.find((r) => r.Title === "Probe");
assert.ok(probeResult, "datatest result present");
const openAction = probeResult.Actions.find((a) => a.Name === "Open");
const closeAction = probeResult.Actions.find((a) => a.Name === "Close");
assert.equal(openAction?.ContextData?.cmd, "open", "per-action data lands in action ContextData");
assert.equal(openAction?.ContextData?.device, "psalon1", "result data inherited by action");
assert.equal(closeAction?.ContextData?.mode, "action", "action data wins over result data");
assert.ok(
  String(openAction?.ContextData?.level).startsWith("__wox_typed__:"),
  "non-string data values are type-tagged on the Wox wire",
);
await openAction.Action(ctx, {});
assert.equal(
  calls.toast.at(-1)?.Message,
  "data=open:psalon1:result lvl=2(number) retries=3 flag2=false label=x",
  "ctx.data merges result+action data with types preserved",
);
await closeAction.Action(ctx, {});
assert.equal(
  calls.toast.at(-1)?.Message,
  "data=close:psalon1:action lvl=5(number) retries=3 flag2=false label=x",
  "ctx.data reflects per-action override with types preserved",
);

// restore: authored types survive the string-map round-trip through Wox storage
const restored = await plugin.restoreQueryResult(ctx, {
  Data: probeResult.Restore.Data,
  Title: "Probe",
  SubTitle: "",
  IdentityKey: probeResult.IdentityKey,
});
assert.equal(restored?.Title, "Restored:3:number:x", `on_restore sees typed data, got ${restored?.Title}`);

// alarm: a.data is exactly the payload passed to create (no routing envelope)
res = await queryFn(ctx, {
  Type: "input", TriggerKeyword: "lua", Command: "", Search: "alarmtest", RawQuery: "lua alarmtest",
});
const scheduleAction = res.Results[0]?.Actions?.find((a) => a.IsDefault) ?? res.Results[0]?.Actions?.[0];
await scheduleAction.Action(ctx, {});
assert.equal(calls.toast.at(-1)?.Message, "created=true", "alarm created from action");
await new Promise((r) => setTimeout(r, 900));
assert.equal(
  calls.toast.at(-1)?.Message,
  "alarm=open:7:table:alarmtest1",
  `on_alarm receives the raw payload as a plain table, got ${calls.toast.at(-1)?.Message}`,
);

// per-hook budget: budgets.query=300 cuts off the 2s fetch long before the
// fetch's own 8000ms timeout or the 2000ms plugin default would.
{
  const t0 = Date.now();
  res = await queryFn(ctx, {
    Type: "input", TriggerKeyword: "lua", Command: "", Search: "budgettest", RawQuery: "lua budgettest",
  });
  const elapsed = Date.now() - t0;
  const text = `${res.Results[0]?.Title ?? ""} ${res.Results[0]?.SubTitle ?? ""}`;
  assert.ok(text.includes("timed out after 300ms"), `budget error surfaces, got: ${text}`);
  assert.ok(elapsed < 1800, `budget cut the query short (${elapsed}ms < 2000ms server delay)`);
}
// without a spec budget the same fast fetch succeeds under the default budget
res = await queryFn(ctx, {
  Type: "input", TriggerKeyword: "lua", Command: "", Search: "fasttest", RawQuery: "lua fasttest",
});
assert.equal(res.Results[0]?.Title, "fetch=true", `un-budgeted fast fetch succeeds, got ${res.Results[0]?.Title}`);

// debounce: a second query inside the window cancels the waiting one
{
  const q = (s) => queryFn(ctx, {
    Type: "input", TriggerKeyword: "lua", Command: "", Search: s, RawQuery: "lua " + s,
  });
  const p1 = q("debouncetest one");
  await new Promise((r) => setTimeout(r, 60));
  const p2 = q("debouncetest two");
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.Results.length, 0, "debounced (superseded) query returns empty");
  assert.equal(r2.Results[0]?.Title, "debounced:two", "latest debounced query runs");
}

// cancellation: wox.is_canceled() flips when a newer query supersedes
{
  const q = () => queryFn(ctx, {
    Type: "input", TriggerKeyword: "lua", Command: "", Search: "canceltest", RawQuery: "lua canceltest",
  });
  const p1 = q();
  await new Promise((r) => setTimeout(r, 200));
  const p2 = q();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.Results[0]?.Title, "canceled=true fetch=true", `superseded query sees cancellation, got ${r1.Results[0]?.Title}`);
  assert.equal(r2.Results[0]?.Title, "canceled=false fetch=true", `latest query is not canceled, got ${r2.Results[0]?.Title}`);
}

// structured change_query: host fills the lua prefix; context_data and
// normalized hotkeys pass through; restore_cache rebuilds without on_restore
{
  res = await queryFn(ctx, {
    Type: "input", TriggerKeyword: "lua", Command: "", Search: "scopetest", RawQuery: "lua scopetest",
  });
  const probe = res.Results.find((r) => r.Title === "ScopeProbe");
  assert.ok(probe, "scopetest result present");
  assert.ok(probe.Restore?.Data?.["__wox_restore_spec"], "restore_cache snapshot stored in Restore.Data");
  const scopeAction = probe.Actions.find((a) => a.Name === "Scope");
  await scopeAction.Action(ctx, {});
  assert.equal(calls.changeQuery.at(-1)?.QueryText, "lua scopetest hello", "structured change_query fills the lua prefix");
  const pageAction = probe.Actions.find((a) => a.Name === "Page");
  assert.equal(pageAction?.Hotkey, "ctrl+shift+p", "primary+ hotkey normalized to(ctrl on windows)");
  await pageAction.Action(ctx, {});
  assert.equal(calls.changeQuery.at(-1)?.QueryText, "lua scopetest ", "text change_query verbatim");
  assert.equal(calls.changeQuery.at(-1)?.ContextData?.page, 3, "context_data passed to ChangeQuery");
  const restoredScope = await plugin.restoreQueryResult(ctx, {
    Data: probe.Restore.Data,
    Title: "ScopeProbe",
    SubTitle: "",
    IdentityKey: probe.IdentityKey,
  });
  assert.equal(restoredScope?.Title, "ScopeProbe", "restore_cache rebuilds the result without on_restore");
  assert.ok(restoredScope?.Actions?.some((a) => a.Name === "Scope"), "restored result keeps its actions");
}

// doctor lint: score floor + ICO url icon warnings from the scopetest query
{
  res = await queryFn(ctx, {
    Type: "input", TriggerKeyword: "lua", Command: "", Search: "doctor", RawQuery: "lua doctor",
  });
  const doctorLint = res.Results[0]?.Preview?.PreviewData ?? "";
  assert.ok(doctorLint.includes("Lint warnings"), `doctor shows lint section, got: ${doctorLint.slice(0, 400)}`);
  assert.ok(doctorLint.includes(".ico"), `doctor warns about ICO url icon, got: ${doctorLint.slice(0, 400)}`);
  assert.ok(doctorLint.includes("boost floor"), `doctor warns about score floor, got: ${doctorLint.slice(0, 400)}`);
}

// legacy MRU migration: JSON-string table fields decode on restore only
{
  const migScriptId = `dir:${path.join(scriptsDir, "migtest.lua")}`;
  const migrated = await plugin.restoreQueryResult(ctx, {
    Data: {
      script_id: migScriptId,
      command: "migtest",
      identity: "mig:1",
      cfg: JSON.stringify({ retries: 4 }),
    },
    Title: "MigProbe",
    SubTitle: "",
    IdentityKey: "mig:1",
  });
  assert.equal(migrated?.Title, "Mig:4:table", `legacy JSON-string field migrated on restore, got ${migrated?.Title}`);
}

// declarative alarms: registered from the spec at load, fired with a.data
// as authored and a.name as authored (not the namespaced store key)
{
  const decl = calls.toast.find((t) => String(t.Message ?? "").startsWith("declalarm="));
  assert.ok(decl, `declarative alarm fired, toasts: ${calls.toast.map((t) => t.Message).join(" | ")}`);
  assert.equal(decl.Message, "declalarm=decl1:9", "declarative alarm name/payload as authored");
}

// wox.defer: action schedules a named handler via alarm dispatch
{
  res = await queryFn(ctx, {
    Type: "input", TriggerKeyword: "lua", Command: "", Search: "defertest", RawQuery: "lua defertest",
  });
  const later = res.Results[0]?.Actions?.find((a) => a.IsDefault) ?? res.Results[0]?.Actions?.[0];
  await later.Action(ctx, {});
  assert.equal(calls.toast.at(-1)?.Message, "deferred=true", "defer scheduled from action");
  await new Promise((r) => setTimeout(r, 500));
  assert.ok(
    calls.toast.some((t) => t.Message === "filled=hi"),
    `deferred handler ran, toasts: ${calls.toast.map((t) => t.Message).join(" | ")} logs: ${calls.log.join(" | ")}`,
  );
}

slowServer.close();
slowServer.closeAllConnections?.();

console.log("harness: all assertions passed");
