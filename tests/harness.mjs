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
  const delay = req.url === "/slow" ? 2000 : 0;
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
    local function b(x) return x and "1" or "0" end
    local title = "dir=" .. b(dir_ok) .. " file=" .. b(file_ok) .. " json=" .. b(json_ok)
      .. " fetch=" .. b(fetch_ok) .. " batch=" .. b(batch_ok) .. " cache=" .. b(cache_ok) .. " util=" .. b(util_ok)
      .. " ref=" .. b(ref_ok) .. " rest=" .. b(rest_ok)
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

const calls = { toast: [], copy: [], log: [], changeQuery: [] };
const fakeApi = {
  Log: async () => {},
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
  "dir=1 file=1 json=1 fetch=1 batch=1 cache=1 util=1 ref=1 rest=1",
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

slowServer.close();
slowServer.closeAllConnections?.();

console.log("harness: all assertions passed");
