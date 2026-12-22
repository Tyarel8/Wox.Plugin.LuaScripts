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
  path.join(scriptsDir, "trigtest.lua"),
  `return {
  name = "trigtest",
  aliases = { "tt" },
  description = "dynamic trigger probe",
  icon = "🧪",
  global = true,
  on_query = function(q)
    return { { title = "trigprobe trig=" .. tostring(q.trigger_keyword) .. " search=" .. tostring(q.search) .. " args=" .. table.concat(q.args or {}, "|"), copy = "x" } }
  end,
}`,
);
fs.writeFileSync(
  path.join(scriptsDir, "failtest.lua"),
  `return {
  name = "failtest",
  description = "trigger registration failure probe",
  global = true,
  on_query = function(q)
    return { { title = "FailTitle", copy = "x" } }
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
  path.join(scriptsDir, "memotest.lua"),
  `return {
  name = "memotest",
  description = "memo probe",
  persist = true,
  on_query = function(q)
    local n = wox.memo("counter", 60000, function()
      wox.persist.memo_n = (wox.persist.memo_n or 0) + 1
      return wox.persist.memo_n
    end)
    local m = wox.memo("short", 1, function()
      wox.persist.memo_m = (wox.persist.memo_m or 0) + 1
      return wox.persist.memo_m
    end)
    return { { title = "memo=" .. n .. "/" .. m, copy = "x" } }
  end,
}`,
);
fs.mkdirSync(path.join(scriptsDir, "probedir"), { recursive: true });
fs.writeFileSync(
  path.join(scriptsDir, "apitest.lua"),
  `return {
  name = "apitest",
  description = "api probe",
  on_query = function(q)
    local dirs = wox.fs.dirs(".") or {}
    local files = wox.fs.files(".") or {}
    local has_dir, has_file = false, false
    for _, e in ipairs(dirs) do if e.name == "probedir" then has_dir = true end end
    for _, e in ipairs(files) do if e.name == "apitest.lua" then has_file = true end end
    return { {
      title = wox.util.normalize_hotkey("primary+c") .. "|" .. wox.version() .. "|" .. tostring(has_dir) .. "|" .. tostring(has_file),
      preview = { type = "text", data = "probe preview", default_hidden = true },
      copy = "x",
      actions = { wox.action.scope({ "hello" }, { name = "Scope" }) },
    } }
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
  global = true,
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
  path.join(scriptsDir, "scopeplain.lua"),
  `return {
  name = "scopeplain",
  description = "non-global structured change_query probe",
  on_query = function(q)
    return {
      {
        title = "ScopePlainProbe",
        copy = "x",
        actions = {
          { name = "Scope", change_query = { args = { "hello" } }, default = true },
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

fs.writeFileSync(
  path.join(scriptsDir, "features.lua"),
  `return {
  name = "features",
  description = "new host APIs probe (tools/data/screenshot/speech/clipboard/ai/http/push/update)",
  on_query = function(q)
    local function b(x) return x and "1" or "0" end
    if q.args[1] == "status" then
      local st = wox.http.status(q.args[2] or "stream1")
      local has = st ~= nil and st.found and st.body ~= nil and st.body:find("ok", 1, true) ~= nil
      return { { title = "streamstate=" .. tostring(st and st.status and st.status.state) .. " hasbody=" .. b(has), copy = "x" } }
    end
    if q.args[1] == "startbig" then
      local hs = wox.http.start({ id = "stream-big", url = "http://127.0.0.1:${testPort}/fast", max_response_bytes = 1, on_event = "on_http_event" })
      return { { title = "big=" .. tostring(hs.success), copy = "x" } }
    end
    if q.args[1] == "startcancel" then
      local hs = wox.http.start({ id = "stream-cancel", url = "http://127.0.0.1:${testPort}/fast", on_event = "on_http_event" })
      return { { title = "cancelstart=" .. tostring(hs.success), copy = "x" } }
    end
    if q.args[1] == "localdata" then
      local w = wox.data.write({ path = "local.txt", text = "local-ok" })
      local r = wox.data.read("local.txt")
      local e = wox.data.ensure({ path = "missing.txt" })
      local ok = w.success and r.found and r.data == "local-ok" and r.sync_status == "local_only" and e.found == false
      return { { title = "localdata=" .. b(ok), copy = "x" } }
    end
    local tl = wox.tools.list()
    local tools_ok = tl.success and tl.tools and tl.tools[1] and tl.tools[1].plugin_id == "p1" and tl.tools[1].tool.name == "echo"
    local ti = wox.tools.invoke("p1", "echo", { text = "hi" })
    local invoke_ok = ti.success and ti.output and ti.output.echo == "hi"
    local tu = wox.tools.unregister("echo")
    local dr = wox.data.read("host.txt")
    local data_ok = dr.success and dr.found and dr.data == "host-data" and dr.sync_status == "synced"
    local dw = wox.data.write({ path = "host2.txt", text = "abc" })
    local write_ok = dw.success and dw.sync_status == "synced"
    local de = wox.data.ensure({ path = "host.txt" })
    local ensure_ok = de.found and de.sync_status == "synced"
    local ss = wox.screenshot({ auto_confirm = true })
    local shot_ok = ss.success and ss.path == "C:/tmp/shot.png"
    local sv = wox.speech.voices()
    local voices_ok = sv.success and sv.voices and sv.voices[1] and sv.voices[1].id == "v1"
    local sp = wox.speech.speak({ text = "hello", on_event = "on_speech_event" })
    local speak_ok = sp.success and sp.task_id == "t1"
    local stp = wox.speech.stop("t1")
    local stop_ok = stp.success and stp.stopped
    local rev = wox.clipboard.revision()
    local rev_ok = rev.success and rev.revision == "r1"
    local cu = wox.clipboard.copy_if_unchanged({ expected_revision = "r1", text = "x" })
    local cu_ok = cu.written and cu.status == "written"
    local nt = wox.notify("hello notify")
    local notify_ok = nt.success
    local am = wox.attention_mark_read("k1")
    local am_ok = am.success
    local pi = wox.plugin_info("p1")
    local pi_ok = pi.installed and pi.name == "Plugin1"
    local op = wox.os_permission.status("microphone")
    local op_ok = op.status == "granted"
    local opr = wox.os_permission.request({ permission = "microphone", reason = "test" })
    local opr_ok = opr.status == "granted"
    local rm = wox.remove_result("r-old")
    local rm_ok = rm.success
    local gu = wox.get_updatable_result("r1")
    local gu_ok = gu.found and gu.result and gu.result.title == "UpTitle"
    local ua = wox.result_action.unregister("some-action")
    local ua_ok = ua.success
    local qc = wox.register_query_commands({ { command = "featcmd", description = "Feat", aliases = { "fc" } } })
    local qc_ok = qc.success
    local ai = wox.ai.chat_stream({ model = { provider = "openai", name = "gpt-x" }, conversations = { { role = "user", text = "hi" } }, on_chunk = "on_ai_event" })
    local ai_ok = ai.success and ai.chunks == 2
    local hs = wox.http.start({ id = "stream1", url = "http://127.0.0.1:${testPort}/fast", on_event = "on_http_event" })
    local http_ok = hs.success and hs.id == "stream1"
    local hc = wox.http.cancel("nope-id")
    local cancel_ok = hc.success and hc.canceled == false
    wox.update_result({ id = "r1", title = "NewTitle", icon = "🔥", drag = "C:/a.txt", payloads = { { type = "text", text = "pay1" } } })
    local pr = wox.push_results({ { title = "Pushed1", drag = { "C:/x.mp4" }, payloads = { wox.payload.file("C:/x.mp4") } } })
    local push_ok = pr.success and pr.pushed
    local parts = { tools_ok, invoke_ok, tu.success, data_ok, write_ok, ensure_ok, shot_ok, voices_ok, speak_ok, stop_ok, rev_ok, cu_ok, notify_ok, am_ok, pi_ok, op_ok, opr_ok, rm_ok, gu_ok, ua_ok, qc_ok, ai_ok, http_ok, cancel_ok, push_ok }
    local flags = {}
    for _, v in ipairs(parts) do flags[#flags + 1] = b(v) end
    return {
      {
        title = "flags=" .. table.concat(flags, "/"),
        drag = { files = { "C:/drag.txt" }, prevent_hide_after_drag = true },
        payloads = { wox.payload.text("hello"), { type = "url", url = "https://example.com" }, wox.payload.file("C:/f.txt") },
        tails = { { text = "hot", text_category = "danger", id = "tail-hot", tooltip = "tip" } },
        actions = {
          { name = "Main", copy = "x", default = true },
          { name = "Tool", copy = "y", show_in_toolbar = true },
          { name = "Formy", action = "save", show_in_toolbar = true, form = { { key = "t", label = "T" } } },
        },
      },
    }
  end,
  on_speech_event = function(ev) wox.toast("speech=" .. tostring(ev.type) .. ":" .. tostring(ev.task_id)) end,
  on_ai_event = function(ev) wox.toast("ai=" .. tostring(ev.status) .. ":" .. tostring(ev.data)) end,
  on_http_event = function(ev)
    if ev.type == "completed" then wox.toast("httpdone=" .. tostring(ev.id) .. ":" .. tostring(ev.bytes_received)) end
    if ev.type == "failed" or ev.type == "canceled" then wox.toast("httpterm=" .. tostring(ev.id) .. ":" .. tostring(ev.type) .. ":" .. tostring(ev.err_code)) end
    if ev.id == "stream-cancel" and ev.type == "chunk" then return false end
    if ev.type == "chunk" then return true end
  end,
  actions = {
    save = function(ctx) wox.toast("saved=" .. tostring(ctx.form and ctx.form.t)) end,
  },
}`,
);
fs.writeFileSync(
  path.join(scriptsDir, "widgettest.lua"),
  `return {
  name = "widgettest",
  description = "widget probe",
  widgets = { { id = "clock1", name = "Clock", template = "status" } },
  on_query = function(q)
    return { { title = "WidgetProbe", copy = "x" } }
  end,
  on_widget_snapshot = function(req)
    return { title = "W:" .. tostring(req.widget_id), updated_at_ms = 1234, status = { title = "OK:" .. tostring(req.settings and req.settings.script) }, actions = { { id = "act1", title = "Act" } } }
  end,
  on_widget_action = function(req)
    wox.toast("wact=" .. tostring(req.action_id) .. ":" .. tostring(req.instance_id))
    return true
  end,
}`,
);
fs.writeFileSync(
  path.join(scriptsDir, "lifetest.lua"),
  `function on_enter_query(ev) wox.toast("entered") end
function on_leave_query(ev) wox.toast("left") end
function on_deep_link(args) wox.toast("deeplink=" .. tostring(args and args.foo)) end
function on_unload(ev) wox.toast("unloaded") end
return {
  name = "lifetest",
  description = "lifecycle probe",
  on_query = function(q)
    return { { title = "LifeProbe", copy = "x" } }
  end,
  on_drag_out = function(ev) wox.toast("dragout=" .. tostring(ev.status) .. ":" .. tostring(ev.files and ev.files[1])) end,
  on_mru_restore = function(req) return { title = "MRU:" .. tostring(req.title) } end,
  on_get_dynamic_setting = function(key) return { type = "textbox", key = key, label = "Dyn " .. key, default = "dv" } end,
}`,
);

const calls = { toast: [], copy: [], log: [], changeQuery: [], triggerRegistered: [], triggerUnregistered: [], triggerOptions: [], pushResults: [], updated: [], notify: [], markRead: [], removed: [], unregTool: [], unregAction: [], queryCmds: [] };
const lifeCbs = {};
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
  UpdateResult: async (_ctx, r) => { calls.updated.push(r); },
  PushResults: async (_ctx, q, results) => { calls.pushResults.push({ q, results }); return true; },
  ListPluginTools: async () => ({ Tools: [{ PluginId: "p1", PluginName: "Plugin1", Tool: { Name: "echo", Description: "Echo", InputSchema: {}, OutputSchema: {}, Annotations: {} } }] }),
  InvokePluginTool: async (_ctx, o) => ({ Output: { echo: o.Arguments.text } }),
  UnregisterPluginTool: async (_ctx, o) => { calls.unregTool.push(o); return {}; },
  UnregisterResultAction: async (_ctx, o) => { calls.unregAction.push(o); return { Success: true }; },
  RegisterQueryCommands: async (_ctx, cmds) => { calls.queryCmds.push(cmds); },
  GetDataFolder: async () => ({ Success: true, Path: path.join(tmpRoot, "data") }),
  ReadDataFile: async (_ctx, o) => (o.Path === "host.txt"
    ? { Success: true, Found: true, Data: "host-data", Path: o.Path, Size: 9, SyncStatus: "synced" }
    : { Success: true, Found: false, Path: o.Path }),
  WriteDataFile: async (_ctx, o) => ({ Success: true, Path: o.Path, Size: String(o.Data ?? "").length, SyncStatus: "synced" }),
  DeleteDataFile: async () => ({ Success: true }),
  ListDataFiles: async () => ({ Success: true, RootPath: "r", Files: [{ Path: "host.txt", Size: 9, ModTimeUnix: 5, SyncStatus: "synced" }] }),
  EnsureDataFile: async (_ctx, o) => ({ Success: true, Found: o.Path === "host.txt", Path: o.Path, Size: 9, SyncStatus: "synced" }),
  SyncDataFile: async () => ({ Success: true, SyncStatus: "synced" }),
  OpenDataFile: async () => ({ Success: true }),
  CopyFileToData: async () => ({ Success: true, SyncStatus: "synced" }),
  Screenshot: async () => ({ Success: true, ScreenshotPath: "C:/tmp/shot.png", ErrMsg: "" }),
  SpeakText: async (_ctx, o) => { await o.OnEvent(_ctx, { TaskID: "t1", Type: "completed" }); return { Success: true, TaskID: "t1" }; },
  ListSpeechVoices: async () => ({ Success: true, Supported: true, Voices: [{ ID: "v1", Name: "Voice 1", Language: "en-US", IsDefault: true }] }),
  StopSpeech: async () => ({ Success: true, Stopped: true }),
  GetClipboardRevision: async () => ({ Success: true, Supported: true, Revision: "r1" }),
  CopyIfUnchanged: async () => ({ Success: true, Written: true, Status: "written", NewRevision: "r2" }),
  Notify: async (_ctx, m) => { calls.notify.push(m); },
  MarkAttentionRead: async (_ctx, o) => { calls.markRead.push(o); return { success: true }; },
  GetPluginInfo: async (_ctx, o) => ({ PluginId: o.PluginId, Installed: true, Enabled: true, Ready: true, Name: "Plugin1", Version: "2.0", TriggerKeywords: ["p1"] }),
  GetOSPermissionStatus: async () => ({ Status: "granted" }),
  RequestOSPermission: async () => ({ Status: "granted" }),
  RemoveResult: async (_ctx, o) => { calls.removed.push(o); return { Success: true }; },
  GetUpdatableResult: async () => ({ Id: "r1", Title: "UpTitle" }),
  AIChatStream: async (_ctx, _model, _convs, _opts, cb) => {
    await cb({ Status: "streaming", Data: "Hel", Reasoning: "", ToolCalls: [] });
    await cb({ Status: "finished", Data: "Hello", Reasoning: "", ToolCalls: [] });
  },
  OnEnterPluginQuery: async (_ctx, cb) => { lifeCbs.enter = cb; },
  OnLeavePluginQuery: async (_ctx, cb) => { lifeCbs.leave = cb; },
  OnDeepLink: async (_ctx, cb) => { lifeCbs.deep = cb; },
  OnUnload: async (_ctx, cb) => { lifeCbs.unload = cb; },
  OnDragOut: async (_ctx, o) => { lifeCbs.drag = o.Callback; },
  OnMRURestore: async (_ctx, cb) => { lifeCbs.mru = cb; },
  OnGetDynamicSetting: async (_ctx, cb) => { lifeCbs.dyn = cb; },
  GetThemeColors: async () => ({ Background: "#000", Text: "#fff", Dark: true }),
  MatchStrings: async () => ({ Success: true, Matches: [] }),
  AcquireKeepAlive: async () => ({ Success: true, LeaseID: "lease-1" }),
  ReleaseKeepAlive: async () => ({ Success: true }),
  OnSettingChanged: async () => {},
  // Simulates core-persisted runtime triggers from a previous plugin
  // process: a stale keyword and a match_exact keyword that must be
  // cleaned up by the first sync (neither is desired anymore).
  _runtimeTriggers: new Set(["staleold", "exacttest"]),
  GetTriggerKeywords: async function (_ctx, _option) {
    return { TriggerKeywords: ["lua", "*", ...this._runtimeTriggers] };
  },
  RegisterTriggerKeyword: async function (_ctx, option) {
    if (option.Keyword === "failtest") return { Success: false };
    calls.triggerRegistered.push(option.Keyword);
    calls.triggerOptions.push(option);
    this._runtimeTriggers.add(option.Keyword.toLowerCase());
    return { Success: true };
  },
  UnregisterTriggerKeyword: async function (_ctx, option) {
    calls.triggerUnregistered.push(option.Keyword);
    this._runtimeTriggers.delete(option.Keyword.toLowerCase());
    return { Success: true };
  },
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

// dynamic triggers: global commands (incl. match_exact and aliases) are
// registered as runtime trigger keywords; non-global commands are not.
assert.ok(calls.triggerRegistered.includes("exectest"), `exectest trigger registered: ${calls.triggerRegistered.join(",")}`);
assert.ok(!calls.triggerRegistered.includes("exacttest"), "match_exact global not registered (exact-only semantics stay LuaScripts-side)");
assert.ok(calls.triggerRegistered.includes("trigtest"), "trigtest trigger registered");
assert.ok(calls.triggerRegistered.includes("tt"), "trigtest alias trigger registered");
assert.ok(!calls.triggerRegistered.includes("persisttest"), "non-global command not registered");
assert.ok(!calls.triggerRegistered.includes("failtest"), "refused trigger registration is not recorded as registered");
assert.ok(!calls.triggerRegistered.includes("lua"), "meta trigger not registered");
{
  const trigOpt = calls.triggerOptions.find((o) => o.Keyword === "trigtest");
  assert.equal(trigOpt?.Description, "dynamic trigger probe", "trigger registration carries the description subtitle");
  assert.equal(trigOpt?.Icon?.ImageType, "emoji", "trigger registration carries the command icon");
  assert.equal(trigOpt?.Icon?.ImageData, "🧪", "trigger registration icon is the command's own icon");
}
assert.ok(calls.triggerUnregistered.includes("staleold"), "stale persisted trigger unregistered on first sync");
assert.ok(calls.triggerUnregistered.includes("exacttest"), "persisted match_exact trigger unregistered on first sync");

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

// global prefix completion: exectest is registered as a trigger keyword, so
// core's indicator plugin offers it while typing — LuaScripts must not also
// emit its own completion row or the user sees the command twice.
res = await queryFn(ctx, {
  Type: "input", TriggerKeyword: "", Command: "", Search: "exe", RawQuery: "exe",
});
assert.ok(
  !res.Results.some((r) => r.Title === "exectest"),
  "registered trigger command gets no LuaScripts prefix completion (indicator offers it)",
);
// manifest invariants behind that behavior: no declared static Commands
// (indicator would emit "<trigger> <builtin>" rows for every runtime
// trigger), an explicit lua trigger hint carries the builtin tab
// completions instead, and generated command hints are not disabled.
{
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf-8"));
  assert.equal(manifest.Commands, undefined, "no static Commands declared in plugin.json");
  const luaHintSuggestions = manifest.TriggerQueryHints?.lua?.Elements?.[0]?.Suggestions ?? [];
  assert.ok(luaHintSuggestions.includes("list") && luaHintSuggestions.includes("run"), "lua trigger hint carries builtin suggestions");
  assert.ok(
    !(manifest.Features ?? []).some((f) => f.Name === "disableAutoCommandHint"),
    "disableAutoCommandHint not set (it would suppress the lua hint)",
  );
}
// failtest's registration was refused, so the LuaScripts completion remains
// as the fallback: still-typing `fai` offers it; Enter completes scoped.
res = await queryFn(ctx, {
  Type: "input", TriggerKeyword: "", Command: "", Search: "fai", RawQuery: "fai",
});
const completion = res.Results.find((r) => r.Title === "failtest");
assert.ok(completion, "unregistered global command keeps its prefix completion");
const compAction = completion.Actions.find((a) => a.IsDefault) ?? completion.Actions[0];
await compAction.Action(ctx, {});
assert.equal(calls.changeQuery.at(-1)?.QueryText, "lua failtest ", "completion rewrites to the scoped lua invocation");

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

// additive score boost + positional transform: authored score stays
// primary (30 > 10), returned position breaks ties, un-scored results
// get strictly descending scores by position (Low idx0, High idx1,
// Plain idx2; authored+boost scaled by n+1=4, minus index)
res = await queryFn(ctx, {
  Type: "input", TriggerKeyword: "lua", Command: "", Search: "scoretest", RawQuery: "lua scoretest",
});
const scoreOf = (title) => res.Results.find((r) => r.Title === title)?.Score;
assert.equal(scoreOf("High"), 4000119, "authored score 30 primary, position tiebreak");
assert.equal(scoreOf("Low"), 4000040, "authored score 10 primary, position tiebreak");
assert.equal(scoreOf("Plain"), 3999998, "un-scored result ordered by position");
assert.ok(scoreOf("High") > scoreOf("Low") && scoreOf("Low") > scoreOf("Plain"), "scores strictly ordered");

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

// wox.memo: long-TTL value stays cached across queries, 1ms-TTL value
// recomputes on the next query
{
  const q = (s) => queryFn(ctx, {
    Type: "input", TriggerKeyword: "lua", Command: "", Search: s, RawQuery: "lua " + s,
  });
  const m1 = await q("memotest");
  assert.equal(m1.Results[0]?.Title, "memo=1/1", `memo first compute, got ${m1.Results[0]?.Title}`);
  await new Promise((r) => setTimeout(r, 20));
  const m2 = await q("memotest");
  assert.equal(m2.Results[0]?.Title, "memo=1/2", `memo long TTL cached, short TTL recomputed, got ${m2.Results[0]?.Title}`);
}

// prelude helpers: host normalize_hotkey, wox.version, wox.fs.dirs/files,
// wox.action.scope (defaults: prevent_hide, lua prefix for non-global)
{
  res = await queryFn(ctx, {
    Type: "input", TriggerKeyword: "lua", Command: "", Search: "apitest", RawQuery: "lua apitest",
  });
  const api_title = res.Results[0]?.Title ?? "";
  const parts = api_title.split("|");
  const want_hotkey = process.platform === "darwin" ? "cmd+c" : "ctrl+c";
  const want_version = JSON.parse(fs.readFileSync(new URL("../plugin.json", import.meta.url), "utf-8")).Version;
  assert.equal(parts[0], want_hotkey, `host normalize_hotkey, got ${api_title}`);
  assert.equal(parts[1], want_version, `wox.version() matches plugin.json, got ${api_title}`);
  assert.equal(parts[2], "true", `wox.fs.dirs finds probedir, got ${api_title}`);
  assert.equal(parts[3], "true", `wox.fs.files finds apitest.lua, got ${api_title}`);
  assert.equal(res.Layout?.ResultPreviewWidthRatio, undefined, "no plugin-wide preview width default");
  assert.equal(res.Results[0]?.Preview?.DefaultHidden, true, "preview default_hidden forwarded");
  const api_action = res.Results[0]?.Actions?.find((a) => a.Name === "Scope");
  assert.ok(api_action, "apitest scope action present");
  assert.equal(api_action.PreventHideAfterAction, true, "wox.action.scope defaults prevent_hide");
  await api_action.Action(ctx, {});
  assert.equal(calls.changeQuery.at(-1)?.QueryText, "lua apitest hello", "wox.action.scope fills the lua form with args");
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

// structured change_query: host fills the bare prefix for a registered
// trigger command (lua prefix otherwise); context_data and normalized
// hotkeys pass through; restore_cache rebuilds without on_restore
{
  res = await queryFn(ctx, {
    Type: "input", TriggerKeyword: "lua", Command: "", Search: "scopetest", RawQuery: "lua scopetest",
  });
  const probe = res.Results.find((r) => r.Title === "ScopeProbe");
  assert.ok(probe, "scopetest result present");
  assert.ok(probe.Restore?.Data?.["__wox_restore_spec"], "restore_cache snapshot stored in Restore.Data");
  const scopeAction = probe.Actions.find((a) => a.Name === "Scope");
  await scopeAction.Action(ctx, {});
  assert.equal(calls.changeQuery.at(-1)?.QueryText, "scopetest hello", "structured change_query uses the bare form for a registered trigger command");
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

// structured change_query for a non-global command keeps the lua prefix
// (no trigger is registered for it, so the bare form would not dispatch)
{
  res = await queryFn(ctx, {
    Type: "input", TriggerKeyword: "lua", Command: "", Search: "scopeplain", RawQuery: "lua scopeplain",
  });
  const plainProbe = res.Results.find((r) => r.Title === "ScopePlainProbe");
  assert.ok(plainProbe, "scopeplain result present");
  const plainAction = plainProbe.Actions.find((a) => a.Name === "Scope");
  await plainAction.Action(ctx, {});
  assert.equal(calls.changeQuery.at(-1)?.QueryText, "lua scopeplain hello", "non-global structured change_query fills the lua prefix");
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
  assert.ok(doctorLint.includes("dynamic trigger 'failtest'"), `doctor warns about refused trigger registration, got: ${doctorLint.slice(0, 400)}`);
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

// dynamic trigger dispatch: query arrives directed (TriggerKeyword set,
// Search excludes the command word) and routes to the script by trigger
{
  res = await queryFn(ctx, {
    Type: "input", TriggerKeyword: "trigtest", Command: "", Search: "hello world", RawQuery: "trigtest hello world",
  });
  assert.equal(
    res.Results[0]?.Title,
    "trigprobe trig=trigtest search=hello world args=hello|world",
    `trigger dispatch routes by TriggerKeyword, got ${res.Results[0]?.Title}`,
  );
  res = await queryFn(ctx, {
    Type: "input", TriggerKeyword: "tt", Command: "", Search: "x", RawQuery: "tt x",
  });
  assert.equal(
    res.Results[0]?.Title,
    "trigprobe trig=tt search=x args=x",
    `alias trigger dispatch routes to same command, got ${res.Results[0]?.Title}`,
  );
}

// dynamic trigger sync: deleting the script and reloading unregisters it
{
  fs.rmSync(path.join(scriptsDir, "trigtest.lua"));
  res = await queryFn(ctx, {
    Type: "input", TriggerKeyword: "lua", Command: "", Search: "reload", RawQuery: "lua reload",
  });
  const reloadAction = res.Results[0]?.Actions?.find((a) => a.Id === "reload_scripts") ?? res.Results[0]?.Actions?.[0];
  assert.ok(reloadAction, "reload action present");
  await reloadAction.Action(ctx, {});
  assert.ok(calls.triggerUnregistered.includes("trigtest"), `trigtest unregistered on reload: ${calls.triggerUnregistered.join(",")}`);
  assert.ok(calls.triggerUnregistered.includes("tt"), "alias trigger unregistered on reload");
}

// new host APIs: forwarding (drag/payloads/toolbar/tails), PushResults,
// update_result conversion, tools/data/screenshot/speech/clipboard/ai/http
{
  res = await queryFn(ctx, {
    Type: "input", TriggerKeyword: "lua", Command: "", Search: "features", RawQuery: "lua features", Id: "feat-q1",
  });
  const fr = res.Results.find((r) => String(r.Title).startsWith("flags="));
  assert.ok(fr, `features result present, got ${res.Results[0]?.Title}`);
  const flagParts = String(fr.Title).slice("flags=".length).split("/");
  assert.equal(flagParts.length, 25, `features probes ran, got ${fr.Title}`);
  assert.ok(!String(fr.Title).includes("0"), `all features probes pass, got ${fr.Title} / ${fr.SubTitle}`);
  assert.equal(fr.DragData?.Type, "files", "drag forwarded");
  assert.equal(fr.DragData?.Files?.[0], "C:/drag.txt", "drag files forwarded");
  assert.equal(fr.DragData?.PreventHideAfterDrag, true, "drag prevent-hide forwarded");
  assert.deepEqual((fr.Payloads ?? []).map((p) => p.Type), ["text", "url", "file"], "payload types forwarded");
  assert.equal(fr.Payloads?.[0]?.Text, "hello", "text payload forwarded");
  assert.equal(fr.Payloads?.[1]?.URL, "https://example.com", "url payload forwarded");
  assert.equal(fr.Payloads?.[2]?.Path, "C:/f.txt", "file payload forwarded");
  assert.equal(fr.Tails?.[0]?.TextCategory, "danger", "tail text_category forwarded");
  assert.equal(fr.Tails?.[0]?.Id, "tail-hot", "tail id forwarded");
  const toolAct = fr.Actions.find((a) => a.Name === "Tool");
  const formAct = fr.Actions.find((a) => a.Name === "Formy");
  assert.equal(toolAct?.ShowInToolbar, true, "execute show_in_toolbar forwarded");
  assert.equal(formAct?.ShowInToolbar, true, "form show_in_toolbar forwarded");
  assert.ok(formAct?.ContextData && typeof formAct.ContextData === "object", "form action carries ContextData");

  assert.equal(calls.pushResults.length, 1, "push_results reached the host once");
  assert.equal(calls.pushResults[0].q?.Id, "feat-q1", "push_results targets the running query");
  assert.equal(calls.pushResults[0].results?.[0]?.Title, "Pushed1", "pushed result title");
  assert.equal(calls.pushResults[0].results?.[0]?.DragData?.Files?.[0], "C:/x.mp4", "pushed drag forwarded");
  assert.equal(calls.pushResults[0].results?.[0]?.Payloads?.[0]?.Type, "file", "pushed payload forwarded");

  assert.equal(calls.updated.length, 1, "update_result reached the host once");
  assert.equal(calls.updated[0]?.Title, "NewTitle", "update title converted");
  assert.equal(calls.updated[0]?.Icon?.ImageData, "🔥", "update icon spec converted (wasmoon proxy no longer passed raw)");
  assert.equal(calls.updated[0]?.DragData?.Files?.[0], "C:/a.txt", "update drag converted");
  assert.equal(calls.updated[0]?.Payloads?.[0]?.Text, "pay1", "update payloads converted");

  assert.ok(calls.notify.includes("hello notify"), "notify routed to host Notify");
  assert.equal(calls.markRead[0]?.key, "k1", "attention_mark_read reached host");
  assert.equal(calls.removed[0]?.ResultId, "r-old", "remove_result reached host");
  assert.equal(calls.unregTool[0]?.Name, "echo", "tools.unregister reached host");
  assert.equal(calls.unregAction[0]?.Id, "some-action", "result_action.unregister reached host");
  assert.equal(calls.queryCmds[0]?.[0]?.Command, "featcmd", "register_query_commands reached host");
  assert.ok(calls.toast.some((t) => t.Message === "ai=finished:Hello"), `ai chunk hook fired: ${calls.toast.map((t) => t.Message).join(" | ")}`);
  assert.ok(calls.toast.some((t) => t.Message === "speech=completed:t1"), "speech event hook fired");

  // streaming http: background job completes and reports via hook + status
  await new Promise((r) => setTimeout(r, 900));
  assert.ok(
    calls.toast.some((t) => String(t.Message).startsWith("httpdone=stream1:")),
    `http completed event reached hook: ${calls.toast.map((t) => t.Message).join(" | ")}`,
  );
  res = await queryFn(ctx, {
    Type: "input", TriggerKeyword: "lua", Command: "", Search: "features status stream1", RawQuery: "lua features status stream1",
  });
  assert.equal(res.Results[0]?.Title, "streamstate=completed hasbody=1", `http status retains body, got ${res.Results[0]?.Title}`);

  // streaming terminal states: response_too_large fails (does not stick in
  // "streaming"), and a chunk hook returning false cancels with an event
  res = await queryFn(ctx, {
    Type: "input", TriggerKeyword: "lua", Command: "", Search: "features startbig", RawQuery: "lua features startbig",
  });
  assert.equal(res.Results[0]?.Title, "big=true", "startbig accepted");
  await new Promise((r) => setTimeout(r, 700));
  assert.ok(
    calls.toast.some((t) => t.Message === "httpterm=stream-big:failed:response_too_large"),
    `too-large terminal event fired: ${calls.toast.map((t) => t.Message).join(" | ")}`,
  );
  res = await queryFn(ctx, {
    Type: "input", TriggerKeyword: "lua", Command: "", Search: "features status stream-big", RawQuery: "lua features status stream-big",
  });
  assert.equal(res.Results[0]?.Title, "streamstate=failed hasbody=0", `too-large job ends failed, got ${res.Results[0]?.Title}`);

  res = await queryFn(ctx, {
    Type: "input", TriggerKeyword: "lua", Command: "", Search: "features startcancel", RawQuery: "lua features startcancel",
  });
  assert.equal(res.Results[0]?.Title, "cancelstart=true", "startcancel accepted");
  await new Promise((r) => setTimeout(r, 700));
  assert.ok(
    calls.toast.some((t) => t.Message === "httpterm=stream-cancel:canceled:canceled"),
    `chunk-cancel terminal event fired: ${calls.toast.map((t) => t.Message).join(" | ")}`,
  );
  res = await queryFn(ctx, {
    Type: "input", TriggerKeyword: "lua", Command: "", Search: "features status stream-cancel", RawQuery: "lua features status stream-cancel",
  });
  assert.equal(res.Results[0]?.Title, "streamstate=canceled hasbody=0", `chunk-cancelled job ends canceled, got ${res.Results[0]?.Title}`);

  // data files: local fallback when host methods vanish
  const savedRead = fakeApi.ReadDataFile;
  const savedWrite = fakeApi.WriteDataFile;
  const savedEnsure = fakeApi.EnsureDataFile;
  fakeApi.ReadDataFile = undefined;
  fakeApi.WriteDataFile = undefined;
  fakeApi.EnsureDataFile = undefined;
  res = await queryFn(ctx, {
    Type: "input", TriggerKeyword: "lua", Command: "", Search: "features localdata", RawQuery: "lua features localdata",
  });
  assert.equal(res.Results[0]?.Title, "localdata=1", `local data fallback round-trip, got ${res.Results[0]?.Title}`);
  fakeApi.ReadDataFile = savedRead;
  fakeApi.WriteDataFile = savedWrite;
  fakeApi.EnsureDataFile = savedEnsure;

  // manifest: ai/deepLink features + generic widget slots
  const manifest2 = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf-8"));
  const featNames = (manifest2.Features ?? []).map((f) => f.Name);
  assert.ok(featNames.includes("ai") && featNames.includes("deepLink"), `ai/deepLink features declared: ${featNames.join(",")}`);
  const widgetIds = (manifest2.Widgets ?? []).map((w) => w.Id);
  assert.deepEqual(widgetIds, ["lua-stats", "lua-gauges", "lua-charts", "lua-list", "lua-status", "lua-timer", "lua-media"], "generic widget slots declared");
}

// widgets: plugin hooks route to the script via the slot + Script setting,
// and via template matching against the spec declaration
{
  assert.equal(typeof plugin.getWidgetSnapshots, "function", "getWidgetSnapshots implemented");
  assert.equal(typeof plugin.runWidgetAction, "function", "runWidgetAction implemented");
  const snapRes = await plugin.getWidgetSnapshots(ctx, {
    Reason: "open",
    Instances: [{ InstanceId: "i1", WidgetId: "lua-status", Settings: { script: "widgettest" } }],
  });
  const snap = snapRes.Snapshots?.[0];
  assert.equal(snap?.Title, "W:lua-status", `widget snapshot returned, got ${JSON.stringify(snap)}`);
  assert.equal(snap?.Status?.Title, "OK:widgettest", "widget snapshot settings passed through");
  assert.equal(snap?.UpdatedAtMs, 1234, "widget updated_at_ms converted");
  assert.equal(snap?.Actions?.[0]?.Id, "act1", "widget actions converted");

  const snap2 = await plugin.getWidgetSnapshots(ctx, {
    Reason: "interval",
    Instances: [{ InstanceId: "i2", WidgetId: "lua-status", Settings: {} }],
  });
  assert.equal(snap2.Snapshots?.[0]?.Title, "W:lua-status", "widget routed by template declaration without Script setting");

  const wa = await plugin.runWidgetAction(ctx, {
    InstanceId: "i1", WidgetId: "lua-status", ActionId: "act1", Settings: { script: "widgettest" },
  });
  assert.equal(wa.Success, true, "widget action succeeds");
  assert.ok(calls.toast.some((t) => t.Message === "wact=act1:i1"), "widget action hook fired");
}

// lifecycle callbacks: enter/leave/deep-link/submit/drag-out/mru/dynamic/unload
{
  for (const name of ["enter", "leave", "deep", "unload", "drag", "mru", "dyn"]) {
    assert.equal(typeof lifeCbs[name], "function", `lifecycle callback registered: ${name}`);
  }
  await lifeCbs.enter(ctx);
  await lifeCbs.leave(ctx);
  await lifeCbs.deep(ctx, { foo: "bar" });
  await lifeCbs.drag(ctx, { ResultId: "lua:lifetest:lifetest:0", Files: ["C:/x.txt"], Status: "success" });
  const toasts = calls.toast.map((t) => t.Message);
  assert.ok(toasts.includes("entered"), "on_enter_query fired");
  assert.ok(toasts.includes("left"), "on_leave_query fired");
  assert.ok(toasts.includes("deeplink=bar"), "on_deep_link fired with args");
  assert.ok(toasts.includes("dragout=success:C:/x.txt"), "on_drag_out routed to owning command");

  const mruRes = await lifeCbs.mru(ctx, {
    PluginID: "p", Title: "T", SubTitle: "", Icon: { ImageType: "emoji", ImageData: "x" }, ContextData: {},
  });
  assert.equal(mruRes?.Title, "MRU:T", "on_mru_restore result built");

  const dyn = await lifeCbs.dyn(ctx, "dyn1");
  assert.equal(dyn?.Type, "textbox", "on_get_dynamic_setting returns a field definition");
  assert.equal(dyn?.Value?.Key, "dyn1", "dynamic setting key");
  assert.equal(dyn?.Value?.DefaultValue, "dv", "dynamic setting default");

  await lifeCbs.unload(ctx);
  assert.ok(calls.toast.map((t) => t.Message).includes("unloaded"), "on_unload fired");
}

slowServer.close();
slowServer.closeAllConnections?.();

console.log("harness: all assertions passed");
