# Wox Plugin LuaScripts

Custom commands for [Wox](https://github.com/Wox-launcher/Wox) written in **Lua**, with the full Wox plugin API available to scripts as `wox.*` — plus direct process execution (`wox.exec`/`wox.spawn`). Node.js plugin (`@wox-launcher/wox-plugin` SDK) embedding [wasmoon](https://github.com/kyren/wasmoon) (Lua 5.4 compiled to WASM).

Inspired by [Wox.Custom.Commands.Plugin](https://github.com/sachadvr/Wox.Custom.Commands.Plugin): where that runs shell strings, LuaScripts runs real Lua scripts that return rich results (previews, actions, forms, refinements) and can use HTTP, clipboard, files, SQLite, alarms, downloads, windows, process execution, and more.

> **Trust model**: like sachadvr's plugin, this is an *unsandboxed* Node.js plugin — scripts run with your full user privileges (including `wox.exec`). Only install scripts you wrote or trust, exactly as you would a shell command.

## Usage

Triggers: `lua` and `*` (global, for scripts marked `global = true`). Each global command (except `match_exact` launchers, which stay exact-only via the global path) is also registered as a runtime trigger keyword under its own name/aliases (setting *Register global commands as trigger keywords*, on by default), so bare `<command> …` arrives as a directed query — authored result order is preserved (no per-result usage boost) and previews stay available. Keywords owned by another plugin fail to register and the command keeps working via `lua <command>` and the global path. LuaScripts deliberately declares no static plugin `Commands` in `plugin.json`: core's indicator plugin would otherwise emit `<trigger> <builtin>` candidate rows for every runtime trigger. The `lua` builtins (`list`, `help`, `new`, …) are dispatched by LuaScripts itself under the `lua` trigger, and their tab completions come from an explicit lua trigger query hint.

| Query | Action |
| --- | --- |
| `lua` | Browse all commands (fuzzy-filter by typing more words) |
| `lua <command> <args>` | Run a Lua command |
| `<command> <args>` | Same, for global commands only (e.g. `gh rust`), anywhere in Wox |
| `<prefix>` (still typing) | Completion option for the matching global command (≥2 chars; `match_exact` commands excluded); Enter completes it to the scoped `lua <command> ` |
| `lua list` / `lua help` | List commands / scripting cheat sheet |
| `lua new [name]` | Create a script in Wox (editor form) |
| `lua edit <name>` | Edit a Wox-managed script in Wox |
| `lua run <code>` | Evaluate a Lua snippet as an ephemeral command |
| `lua reload` | Rescan script files now (also automatic) |
| `lua doctor` | Diagnostics: scripts, permissions, load errors |
| `lua open` | Open the configured scripts folder |

Built-in names (`list help new edit run reload doctor open`) are reserved and shadow same-named scripts when typed as the first word after `lua`.

On any listed command, the action panel (Enter menu) offers **Run command** (changes the query to `lua <name> `), **Copy command name**, **Edit in Wox…** (Wox-managed scripts), or **Open scripts folder** (folder scripts).

Three example scripts (`hi`, `gh`, `calc`) are seeded into the plugin's data folder on first run.

## Where scripts live

1. **Wox data folder** (`scripts/*.lua`, plugin-private, durable) — managed from Wox with `lua new`/`lua edit`. Best for getting started.
2. **Scripts folder** (Settings → *Scripts folder*, a `dirPath` setting) — pick any folder; every `*.lua` file in it becomes a command. Read-only from Wox (edit in your editor/repo). A folder script with the same file stem as a data script **wins**.

Scripts are discovered on init and rescanned automatically when files change (2 s throttle; `lua reload` forces it). Sibling scripts can `require` each other by file stem (`require("lib")` loads `lib.lua` in the same VM). A file that only holds shared helpers should return a spec with `library = true` (plus the helper fields): library scripts load through `require` but are not commands — they don't appear in `lua list` or PluginTools, can't be dispatched, and don't count as load errors in `lua doctor`. Keep library top levels pure (function definitions and constants), as with registration mode.

During load, a script's top level runs in *registration mode*: `wox.command{...}`/return-value specs are collected, and mutating `wox.*` calls (HTTP, clipboard, writes…) are inert. Top-level code should only register commands.

## Writing a script

A script returns a command spec (or calls `wox.command(spec)` once per command):

```lua
return {
  name = "gh",                  -- first word after `lua` (single token)
  aliases = { "github" },       -- optional
  description = "Search GitHub",
  icon = "🐙",                  -- emoji string, "url:…"/"svg:…" prefixed,
                                -- or { type = "url", data = "…" }
  global = true,                -- also trigger without the `lua` prefix (registered as a runtime trigger keyword, so bare queries are directed, not global)
  match_exact = true,           -- only surface when the full name is typed (no fuzzy listing)
  persist = true,               -- optional: pooled engine + wox.persist warm state (see below)
  timeout_ms = 10000,           -- optional: wall-clock budget for every hook of this command
  budgets = { query = 2000, action = 30000 }, -- optional per-hook overrides (query/action/tick/alarm/restore/tool/result_action); falls back to timeout_ms, then the Max Script Time setting
  debounce_ms = 150,        -- optional: coalesce fast typing; superseded queries are canceled (see wox.is_canceled)
  alarms = { { name = "refresh", period_ms = 86400000, data = {} } }, -- optional declarative alarms, registered at load

  on_query = function(q)
    -- q.args: word array · q:rest(): args joined by space
    -- q.search: args string · q.input: everything after the trigger
    -- q.raw_query, q.command, q.trigger_keyword, q.refinements,
    -- q.context_data, q.selection {type,text,file_paths},
    -- q.env {active_window_title, active_window_pid, active_browser_url, …}
    local query = q:rest()
    return {
      {
        title = "GitHub: " .. query,
        subtitle = "https://github.com/search?q=" .. query,
        url = "https://github.com/search?q=" .. query,  -- implicit Open action
        actions = {
          { name = "Open", url = "…", default = true },
          { name = "Copy query", copy = query },
          { name = "Save…", action = "save", form = {
              { key = "text", label = "Text", max_lines = 3 } } },
        },
        preview = { type = "markdown", data = "# " .. query }, -- or text/image/…
        data = { id = "42" },        -- reached by actions as ctx.data
        identity_key = "gh:" .. query, -- MRU identity (with restore data)
      },
    }
  end,

  actions = {
    save = function(ctx)  -- ctx.data, ctx.form, ctx.query, ctx.result, ctx.env
      wox.toast("saved: " .. ctx.form.text)
      return { refresh = true }   -- effects: toast/copy/open_url/refresh/change_query
    end,
  },

  on_tool = function(input) return { ok = true } end,   -- PluginTools
  on_alarm = function(a) end,                            -- wox.alarm.create
  on_tick = function() end,                              -- every 60 s (scheduled)
  on_restore = function(req) return { title = req.title } end,
  on_result_action = function(payload, form) end,        -- cross-plugin action
  widgets = { { id = "clock1", name = "Clock", template = "status" } }, -- optional
  on_widget_snapshot = function(req) return { status = { title = "OK" } } end,
  on_widget_action = function(req) return true end,
  -- lifecycle (optional): on_enter_query · on_leave_query · on_deep_link(args) ·
  -- on_unload() · on_drag_out(ev) · on_mru_restore(req) · on_get_dynamic_setting(key)
}
```

`on_query` may return an array of result tables, a single result table, a string, or `{ results = {…}, refinements = {…}, layout = {…}, plugin_preview = {…} }`.

Result fields: `title` (required), `subtitle`, `icon`, `id`, `score` (relative within a command: explicitly invoked commands get an additive 1,000,000 boost, so authored differences keep their order; equal or absent scores are made strictly descending by returned position, so returned order is preserved), `group` (string or `{name, score}`), `tails` (strings or `{text=…}`/`{image=…, tooltip=…, width=…, height=…}`), `preview`, `drag` (native file drag-out: a path, a list of paths, or `{files={…}, prevent_hide_after_drag=true}`; alias `drag_data`), `payloads` (cross-plugin result-action payloads — strings are text; use the `wox.payload.*` factories or `{type="url|file|directory|files|image|custom", …}`; without payloads other plugins' result actions never appear on your results), `identity_key`, `dynamic`/`exclude_from_homepage` (MRU restore), `restore_cache = true` (snapshot the result so restore rebuilds it verbatim — no `on_restore` needed), `data`/`context_data` (values keep their Lua types — numbers, booleans, nested tables — through actions and `on_restore`; no manual JSON encode/decode needed), `actions`, plus shorthands `url` (implicit Open) and `copy` (implicit Copy; added automatically when a result has no actions). For icons, `{ type = "fileicon", data = "<path to exe/file>" }` (or the string `"fileicon:<path>"`) makes Wox extract the file's own OS icon — no image files needed. Relative icon paths (`{ type = "relative", data = "icon.png" }`, or an `absolute` type with a relative path) resolve against the script's folder and are embedded as base64, so a PNG sitting next to the `.lua` file just works; the same relative resolution applies to `wox.fs.read_file/list_dir/stat` paths (`wox.script_dir()` returns that folder).

Action fields: `name` (required), `action`/`run`/`fn` (named Lua function in the command's `actions` table, or a global), `data` (per-action payload merged over the result's `data`; reaches Lua as `ctx.data`, action keys win), `copy`, `open_url`/`url`, `change_query` (+ `refinements`) — a string, or a table `{ text = "…", context_data = { page = 2 } }` / `{ args = { "x" }, command = "self" }` where the host fills the `lua <command>` prefix and passes `context_data` through to the next query's `q.context_data`, `refresh`, `toast`, `form`/`fields` (textbox/select/checkbox/password field specs), `default`, `prevent_hide`, `show_in_toolbar` (also show this non-default action in the toolbar; execute and form actions), `hotkey` (use `primary+…` for the platform modifier), `icon`, `id`, `search_aliases`. Forms submit their values as `ctx.form`.

Every invocation runs in a **fresh VM** (reloading the script source) by default: actions are addressed by function name, and scripts should not rely on module-level mutable state surviving between keystrokes. Use `wox.data`, `wox.cache`, `wox.db`, or `wox.setting` for durable state.

Scripts that re-process a large data set per keystroke (a decoded catalogue, say) can opt into an **engine pool** with `persist = true` in the spec. The script then runs on a long-lived engine (one per script, invocations serialized), the chunk still reloads per call — locals/upvalues reset as usual — but the `wox.persist` table survives: build warm caches lazily (`if not wox.persist.idx then … end`) and clear them yourself when the underlying data refreshes (e.g. in `on_tick`). Treat `wox.persist` purely as a cache: the engine is discarded on timeout, Lua error, source/`require()` change, or after 500 uses (max 8 pooled engines), so anything there must be rebuildable from `wox.data`/`wox.cache` on demand. Only rely on `wox.persist` for surviving state — other globals a pooled script sets may linger until the engine is recycled.

### The `wox.*` API

| Area | Functions |
| --- | --- |
| Log/i18n | `wox.log(level,msg)`, `wox.log_info/debug/warn/error`, `wox.translate(key)` |
| UI | `wox.toast(msg,{title,action})`, `wox.notify(msg)`, `wox.toolbar_show/clear`, `wox.attention_push`, `wox.attention_mark_read(key)`, `wox.refresh_query`, `wox.change_query`, `wox.hide_app/show_app/is_visible`, `wox.theme_colors`, `wox.update_result` (full spec conversion: icon/preview/tails/payloads/drag/actions), `wox.remove_result(id[,selected])`, `wox.get_updatable_result(id)`, `wox.push_results(results)` (stream result specs into the running query), `wox.update_preview(_data)`, `wox.screenshot{hide_annotation_toolbar,auto_confirm}`, `wox.window.create/show/hide/close/set_options/content_set/content_update/content_command/get_bounds/save_file` (WoxView windows; events go to `on_window_event`) |
| Clipboard/launch | `wox.copy(text)` / `wox.copy{image=…}`, `wox.open_url(url)`, `wox.clipboard.revision()`, `wox.clipboard.copy_if_unchanged{expected_revision,text}` |
| Network | `wox.http.fetch({url,method,headers,body,timeout_ms,…})`, `wox.http.fetch_batch` (each request's `id`/`key` is echoed on its result; the result also carries `by_id`/`ok_count`), `wox.http.fetch_json(url[,opts])` (decoded data, or `nil,err,res,body`; the raw response + body are extra returns on success too), `wox.http.fetch_cached{url,ttl_ms,stale_if_error,retry_after_ms,retries,force,json}` (TTL cache + stale-on-error in one call; result gains `from_cache`/`stale`), `wox.http.start{…,on_event="on_http_event"}/status(id)/cancel(id)` (background streaming requests; chunk events via the hook — return `false` to cancel — and the completed body is retained on the status result), `wox.ai.chat_stream{model,conversations,options,on_chunk="on_ai_event"}` (host AI streaming), `wox.net.request_permission/list_permissions/revoke_permission` (runtime host grants), `wox.download.start{…,on_progress="hook"}/status/cancel/delete_cache`, `wox.archive.open/read_next/close` |
| Files | `wox.fs.list_dir/dirs/files/stat/read_file/write_file/read_text/exists/is_dir/exists_any/stat_many/open_folder/request_permission/list_permissions/revoke_permission` (relative paths resolve against the script's folder; `wox.script_dir()`); `wox.data.read/write/delete/list/copy_to/ensure/sync/open` (private durable storage; host-backed with `sync_status` when the host offers it, local fallback otherwise), `wox.data_dir()`; `wox.cache.read/write/delete`, `wox.cache.read_json/write_json`, `wox.cache.get_or_fetch(key,ttl,fn)` (fresh → `fn()` → stale) |
| State | `wox.setting.get/set/list/set_many`, `wox.db.exec/query/delete/rename` (private SQLite, `scope="data"` for durable), `wox.match(query,candidates)`, `wox.json.encode/decode` (`decode` returns plain Lua tables; `wox.json.to_lua(v)` converts other host values), `wox.tools.list(plugin_id?)/invoke(plugin_id,name,args)/unregister(name)` (call other plugins' PluginTools), `wox.result_action.unregister(id)`, `wox.register_query_commands(commands)`, `wox.plugin_info(plugin_id)`, `wox.os_permission.status/request(permission[,reason])`, `wox.speech.speak{text,…,on_event}/voices(language?)/stop(task_id?)`, `wox.util.trim/truncate/fold/cap_first/is_table/percent_encode/replace_all/contains/starts_with/ends_with/split/fuzzy_score/fuzzy_match/parse_ini/normalize_hotkey/favicon_url`, `q:refinement(id)` (first refinement value as a string). `q.args`/`q.search`/`q.refinements`/`q.context_data` are guaranteed present and normalized on every path |
| Factories | `wox.preview.markdown(title, fields, opts)`, `wox.action.copy(text,opts)` / `wox.action.open(url,opts)` / `wox.action.scope(args,opts)` (rewrite the query to this command; all accept `show_in_toolbar=true`), `wox.payload.text/url/file/directory/files/image/custom` (result payloads for cross-plugin actions), `wox.result.error(title,err,opts)` |
| Time/misc | `wox.alarm.create/clear/get/list/clear_all` (fires `on_alarm` with `a.data` = the exact payload passed to `create`, on both the live and restart paths), `wox.defer(fn,delay_ms,data)` (run `actions[fn]` later; pair with `wox.update_result`/`wox.push_results` — `ctx.query.id` carries the originating query), `wox.memo(key,ttl_ms,fn)` (persist-backed TTL cache; nil results are never cached), `wox.audio.play/effect/control/state`, `wox.keep_alive_acquire/release`, `wox.now()`, `wox.is_canceled()` (true when a newer query superseded this invocation), `wox.version()`, `wox.env()`, `wox.command(spec)`, `wox.plugin_dir()`, `wox.data_dir()`, `wox.platform()` |

Streaming, widgets, and lifecycle: `wox.push_results` streams new results into the live query (no defer+refresh loop needed); `wox.http.start` runs background streaming requests whose chunk/completed events arrive at the named hook. Scripts can also provide Homepage widgets: declare `widgets = {{id=…, name=…, template=…}}` in the spec and implement `on_widget_snapshot(req)` (return a snapshot spec) and `on_widget_action(req)`. Core only instantiates widgets declared statically in `plugin.json`, so LuaScripts ships one generic `LuaScripts widget (<template>)` slot per template — set the instance's **Script or command** setting to your command (template matching against your `widgets` declarations, the optional declared-id setting, and global `on_widget_snapshot` functions also route). Lifecycle hooks — `on_enter_query`, `on_leave_query`, `on_deep_link(args)`, `on_unload()`, `on_drag_out({result_id,files,status})`, `on_mru_restore(req)`, `on_get_dynamic_setting(key)`, `on_submit` — run as top-level globals (broadcast to every script) and/or as spec fields/actions for their command. APIs the host/build lacks return `{success=false, err_msg=…}` instead of raising, so scripts can feature-detect.

Option-table APIs return a result table (`{success=…, err_msg=…, …}`) instead of raising, so scripts can pattern-match failures. `wox.json.decode` and malformed patterns raise Lua errors.

### Lua environment

Full Lua 5.4 (wasmoon): the complete standard library including `string` patterns, `table.sort`, `math`, `utf8`, `coroutine`, `os.time/os.date`, `require` (sibling scripts by stem), `load`, and `print` (routed to the Wox log). Colon syntax works everywhere (`s:upper()`, `q:rest()`).

Deliberately removed: `io`, `debug`, `dofile`/`loadfile`, `package.loadlib`, `os.getenv`, `os.exit`. File access goes through `wox.fs`/`wox.data`; process execution through `wox.exec`/`wox.spawn` (`os.execute` forwards to `wox.exec`).

Host calls from Lua look synchronous: the prelude awaits the underlying async host functions transparently (wasmoon coroutine wrapper), so scripts never deal with promises. Each invocation gets a fresh VM (~1 ms to create; pooled engines for `persist = true` scripts are re-prepared instead) and is bounded by a wall-clock budget (`maxExecMs` setting, default 2 s) enforced by killing the engine on timeout.

## PluginTools and cross-plugin actions

- `list_lua_commands` — list registered commands.
- `run_lua_command({command, input})` — call a command's `on_tool(input)`.
- `run_lua_snippet({code, input})` — run a Lua chunk as a tool (disable in settings if unwanted).
- **Run Lua script…** appears in the action panel of text/URL/file results from other plugins. Pick a command and it receives `on_result_action(payload, form)` with the typed payload (text/url/path/paths/source).

## Permissions

This is an **unsandboxed Node.js plugin**: it runs with your user privileges, like sachadvr's Custom Commands. `wox.fs`, `wox.http`, and `wox.exec` are unrestricted — treat every script as shell code you personally vouch for. (The `wox.net.*`/`wox.fs.request_permission` calls still exist for API compatibility and simply report success.)

- **Global commands need Wox's background-running approval.** Wox strips the `*` trigger for plugins without it, so `global = true` scripts silently never trigger until you approve the plugin in Wox's process/plugin permissions review (the `lua`-prefixed path keeps working either way). Related host gotchas found while testing: `TriggerDebounceMs` must not contain a `"*"` key (the host rejects the whole manifest), and a `scheduled` lifecycle needs a `Reason` field plus its own approval — the shipped manifest therefore stays `on_demand` and ticks are driven by an internal 60 s timer instead, so `on_tick` hooks fire whenever the plugin process is alive.

## Build

Requires Node.js 20+ (the Wox Node.js runtime), pnpm, and Wox 2.5.2+.

```
make test      # build + harness test (query/action/global/exec round-trips)
make package   # produces wox.plugin.luascripts.wox — sideload it in Wox
```

The bundle is a single `index.js` (ncc) plus wasmoon's `glue.wasm` and `prelude.lua` beside it.

## Differences from Wox.Custom.Commands.Plugin

- Lua scripts instead of shell strings; results can carry previews, multiple actions, forms, refinements, MRU restore, groups, tails, and scores.
- Commands are subcommands of `lua` by default; `global = true` scripts also trigger bare (like the reference plugin's `*`), individually opt-in per script rather than all-or-nothing.
- Direct execution when you want it: `wox.exec`/`wox.spawn` (and `os.execute`) run real commands from Lua — same trust model as the reference plugin's shell snippets, but with Lua logic around them.
- Scripts live as real `.lua` files (data folder or your own folder) with modules via `require`, hot-reload on change, and `$@`/`$1` substitution is replaced by `q.args`/`q:rest()`.
