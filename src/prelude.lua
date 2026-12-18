-- LuaScripts prelude (wasmoon). Runs once per fresh VM before any user
-- script. The JS host registers __host_* functions (async RPC-backed) and
-- a few sync helpers; this file shapes them into the sync-looking `wox.*`
-- API scripts use. Async host calls are awaited through wasmoon's
-- coroutine-based :await(), which is why every entry point (chunk load,
-- on_query, actions, hooks) runs inside the `async()` wrapper below or
-- at the chunk top level.

local function async_helper(callback)
	return function(...)
		local co = coroutine.create(callback)
		local safe, result = coroutine.resume(co, ...)
		return Promise.create(function(resolve, reject)
			local function step()
				if coroutine.status(co) == "dead" then
					local send = safe and resolve or reject
					return send(result)
				end
				safe, result = coroutine.resume(co)
				if safe and result == Promise.resolve(result) then
					result:finally(step)
				else
					step()
				end
			end
			if coroutine.status(co) == "dead" then
				local send = safe and resolve or reject
				send(result)
			else
				result:finally(step)
			end
		end)
	end
end

local function A(fn)
	-- async host function -> sync-looking facade
	return function(...)
		return fn(...):await()
	end
end

wox = { version = "1.0.0" }

-- Opt-in persistent state: __wox_persist survives prelude re-runs on pooled
-- engines (specs with persist = true; see vm.ts). Store warm caches here
-- (e.g. wox.persist.bangs = {...}); everything else still resets per call.
__wox_persist = __wox_persist or {}
wox.persist = __wox_persist

-- logging / translation ------------------------------------------------------
wox.log = A(__host_log)
wox.log_info = function(msg)
	return wox.log("Info", msg)
end
wox.log_debug = function(msg)
	return wox.log("Debug", msg)
end
wox.log_warn = function(msg)
	return wox.log("Warning", msg)
end
wox.log_error = function(msg)
	return wox.log("Error", msg)
end
wox.translate = A(__host_translate)

print = function(...)
	local parts = {}
	for i = 1, select("#", ...) do
		parts[#parts + 1] = tostring(select(i, ...))
	end
	wox.log("Info", table.concat(parts, "\t"))
end
warn = function(...)
	local parts = {}
	for i = 1, select("#", ...) do
		parts[#parts + 1] = tostring(select(i, ...))
	end
	wox.log("Warning", table.concat(parts, "\t"))
end

-- settings / cache / data ----------------------------------------------------
wox.setting = {
	get = A(__host_setting_get),
	set = A(__host_setting_set),
	list = A(__host_setting_list),
	set_many = A(__host_setting_set_many),
}
wox.cache = {
	read = A(__host_cache_read),
	write = A(__host_cache_write),
	delete = A(__host_cache_delete),
}
-- JSON convenience: read_json returns nil (plus error) when missing/corrupt
-- instead of raising; write_json encodes then writes.
wox.cache.read_json = function(key)
	local r = wox.cache.read(key)
	if not r or not r.found then
		return nil
	end
	local ok, v = pcall(wox.json.decode, r.data)
	if not ok then
		return nil, v
	end
	return v
end
wox.cache.write_json = function(key, value)
	return wox.cache.write(key, wox.json.encode(value))
end
wox.data = {
	read = A(__host_data_read),
	write = A(__host_data_write),
	delete = A(__host_data_delete),
	list = A(__host_data_list),
	copy_to = A(__host_data_copy_to),
}
wox.db = {
	exec = A(__host_db_exec),
	query = A(__host_db_query),
	delete = A(__host_db_delete),
	rename = A(__host_db_rename),
}

-- network --------------------------------------------------------------------
wox.http = {
	fetch = A(__host_http_fetch),
	fetch_batch = A(__host_http_fetch_batch),
}
-- fetch + JSON-decode in one call. Accepts a URL string or a fetch request
-- table (extra opts fields are merged in). On failure returns nil, err, res
-- where res is the raw fetch result table (status_code, headers, body, …),
-- so callers can distinguish e.g. 429 from 401 without string-matching err.
wox.http.fetch_json = function(url, opts)
	local req = {}
	if type(url) == "table" then
		for k, v in pairs(url) do
			req[k] = v
		end
	else
		req.url = url
	end
	if opts then
		for k, v in pairs(opts) do
			req[k] = v
		end
	end
	local res = wox.http.fetch(req)
	if not res or not res.success then
		local detail = (res and res.err_msg and res.err_msg ~= "" and res.err_msg)
			or (res and res.err_code) or "fetch failed"
		return nil, "network error: " .. tostring(detail), res
	end
	local status = res.status_code or 0
	if status < 200 or status >= 300 then
		return nil, "HTTP " .. tostring(status), res
	end
	local ok, data = pcall(wox.json.decode, res.body or "")
	if not ok then
		return nil, "invalid JSON: " .. tostring(data), res
	end
	return data
end
wox.net = {
	request_permission = A(__host_net_request_permission),
	list_permissions = A(__host_net_list_permissions),
	revoke_permission = A(__host_net_revoke_permission),
}
wox.download = {
	start = A(__host_download_start),
	status = A(__host_download_status),
	cancel = A(__host_download_cancel),
	delete_cache = A(__host_download_delete_cache),
}
wox.archive = {
	open = A(__host_archive_open),
	read_next = A(__host_archive_read_next),
	close = A(__host_archive_close),
}

-- filesystem (Node-backed, unrestricted) -------------------------------------
-- Relative paths resolve against the running script's directory
-- (__wox_script_dir, set by the host per invocation; "" for snippets).
local function resolve_script_path(p)
	if type(p) ~= "string" or p == "" then
		return p
	end
	local dir = __wox_script_dir
	if not dir or dir == "" then
		return p
	end
	if p:sub(1, 1) == "/" or p:sub(1, 1) == "\\" or p:match("^[%a]:") then
		return p
	end
	return dir .. "/" .. p
end

local function with_resolved_path(req)
	if type(req) ~= "table" or type(req.path) ~= "string" then
		return req
	end
	local copy = {}
	for k, v in pairs(req) do
		copy[k] = v
	end
	copy.path = resolve_script_path(req.path)
	return copy
end

local fs_list_dir = A(__host_fs_list_dir)
local fs_stat = A(__host_fs_stat)
local fs_read_file = A(__host_fs_read_file)

wox.fs = {
	list_dir = function(req)
		return fs_list_dir(with_resolved_path(req))
	end,
	stat = function(req)
		return fs_stat(with_resolved_path(req))
	end,
	read_file = function(req)
		return fs_read_file(with_resolved_path(req))
	end,
	open_folder = A(__host_fs_open_folder),
	request_permission = A(__host_fs_request_permission),
	list_permissions = A(__host_fs_list_permissions),
	revoke_permission = A(__host_fs_revoke_permission),
}

-- UI / clipboard / launch ----------------------------------------------------
wox.copy = A(__host_copy)
wox.open_url = A(__host_open_url)
wox.toast = A(__host_toast)
wox.toolbar_show = A(__host_toolbar_show)
wox.toolbar_clear = A(__host_toolbar_clear)
wox.attention_push = A(__host_attention_push)
wox.refresh_query = A(__host_refresh_query)
wox.change_query = A(__host_change_query)
wox.hide_app = A(__host_hide_app)
wox.show_app = A(__host_show_app)
wox.is_visible = A(__host_is_visible)
wox.theme_colors = A(__host_theme_colors)
wox.match = A(__host_match)
wox.update_result = A(__host_update_result)
wox.update_preview = A(__host_update_preview)
wox.update_preview_data = A(__host_update_preview_data)
wox.keep_alive_acquire = A(__host_keep_alive_acquire)
wox.keep_alive_release = A(__host_keep_alive_release)

wox.alarm = {
	create = A(__host_alarm_create),
	clear = A(__host_alarm_clear),
	clear_all = A(__host_alarm_clear_all),
	get = A(__host_alarm_get),
	list = A(__host_alarm_list),
}
wox.audio = {
	play = A(__host_audio_play),
	effect = A(__host_audio_effect),
	control = A(__host_audio_control),
	state = A(__host_audio_state),
}
wox.window = {
	create = A(__host_window_create),
	show = A(__host_window_show),
	hide = A(__host_window_hide),
	close = A(__host_window_close),
	set_options = A(__host_window_set_options),
	content_set = A(__host_window_content_set),
	content_update = A(__host_window_content_update),
	content_command = A(__host_window_content_command),
	get_bounds = A(__host_window_get_bounds),
	save_file = A(__host_window_save_file),
}

-- sync host helpers ------------------------------------------------------------
-- wasmoon surfaces JS arrays as userdata and objects as proxy tables;
-- normalize decoded JSON into plain Lua tables so scripts can use
-- #/ipairs/pairs uniformly (no type(v)=="userdata" checks needed).
local function to_lua(v, depth)
	depth = depth or 0
	if depth > 100 then
		return v
	end
	local t = type(v)
	if t == "userdata" then
		-- JS arrays report a length > 0; JS objects report #v == 0 (or
		-- error) and enumerate via pairs(). Empty arrays land in the
		-- object branch and become {} — fine either way.
		local ok, len = pcall(function()
			return #v
		end)
		if ok and type(len) == "number" and len > 0 then
			local out = {}
			for i = 1, len do
				out[i] = to_lua(v[i], depth + 1)
			end
			return out
		end
		local out = {}
		local ok2 = pcall(function()
			for k, val in pairs(v) do
				out[k] = to_lua(val, depth + 1)
			end
		end)
		if ok2 then
			return out
		end
		return v
	end
	if t == "table" then
		local out = {}
		for k, val in pairs(v) do
			out[k] = to_lua(val, depth + 1)
		end
		return out
	end
	return v
end

wox.json = {
	encode = __host_json_encode,
	decode = function(s)
		return to_lua(__host_json_decode(s))
	end,
	to_lua = to_lua,
}

-- Small string helpers scripts constantly reimplement.
wox.util = {
	trim = function(s)
		return (tostring(s or ""):match("^%s*(.-)%s*$") or "")
	end,
	-- UTF-8 aware truncation to max_chars total, ellipsis included.
	truncate = function(s, max_chars)
		s = tostring(s or "")
		local len = utf8.len(s)
		if not len or not max_chars or len <= max_chars then
			return s
		end
		local pos = utf8.offset(s, max_chars)
		if not pos then
			return s
		end
		return s:sub(1, pos - 1) .. "…"
	end,
	-- Lowercase + fold common Latin-1 accents to ASCII, for search keys
	-- ("salon" should find "salón"). Byte sequences for áéíóúüñ and ÁÉÍÓÚÜÑ.
	fold = function(s)
		return (tostring(s or ""):lower()
			:gsub("\195\161", "a"):gsub("\195\169", "e"):gsub("\195\173", "i")
			:gsub("\195\179", "o"):gsub("\195\186", "u"):gsub("\195\188", "u")
			:gsub("\195\177", "n"):gsub("\195\129", "a"):gsub("\195\137", "e")
			:gsub("\195\141", "i"):gsub("\195\147", "o"):gsub("\195\154", "u")
			:gsub("\195\156", "u"):gsub("\195\145", "n"))
	end,
	cap_first = function(s)
		s = tostring(s or "")
		if s == "" then
			return s
		end
		return s:sub(1, 1):upper() .. s:sub(2)
	end,
	-- Plain Lua tables and wasmoon host proxies (JS arrays report userdata).
	is_table = function(v)
		local t = type(v)
		return t == "table" or t == "userdata"
	end,
	percent_encode = function(s, space_to_plus)
		return (tostring(s):gsub("[^%w%-%_%.~]", function(c)
			if c == " " and space_to_plus then
				return "+"
			end
			return string.format("%%%02X", string.byte(c))
		end))
	end,
	contains = function(s, needle)
		return tostring(s):find(needle, 1, true) ~= nil
	end,
	starts_with = function(s, prefix)
		return tostring(s):sub(1, #prefix) == prefix
	end,
	ends_with = function(s, suffix)
		return suffix == "" or tostring(s):sub(-#suffix) == suffix
	end,
	replace_all = function(s, needle, repl)
		s = tostring(s)
		if needle == "" then
			return s
		end
		local out, pos = {}, 1
		while true do
			local st, en = s:find(needle, pos, true)
			if not st then
				out[#out + 1] = s:sub(pos)
				break
			end
			out[#out + 1] = s:sub(pos, st - 1)
			out[#out + 1] = repl
			pos = en + 1
		end
		return table.concat(out)
	end,
	split = function(s, sep)
		s = tostring(s)
		local out = {}
		if sep == "" or sep == nil then
			out[1] = s
			return out
		end
		local pos = 1
		while true do
			local st, en = s:find(sep, pos, true)
			if not st then
				out[#out + 1] = s:sub(pos)
				break
			end
			out[#out + 1] = s:sub(pos, st - 1)
			pos = en + 1
		end
		return out
	end,
}
wox.exec = __host_exec
wox.spawn = __host_spawn
wox.now = __host_now
wox.is_canceled = function()
	return false
end
wox.env = function()
	return __host_env()
end
wox.plugin_dir = function()
	return __host_plugin_dir()
end
wox.script_dir = function()
	return __wox_script_dir or ""
end
wox.platform = function()
	return __host_platform()
end

-- command registration (pure Lua; JS reads __wox_commands back) -------------
__wox_commands = {}
__chunk_return = nil
wox.command = function(spec)
	__wox_commands[#__wox_commands + 1] = spec
	return true
end

-- require: load sibling scripts by stem --------------------------------------
package.loaded = package.loaded or {}
function require(name)
	local loaded = package.loaded[name]
	if loaded ~= nil then
		return loaded
	end
	local src = __host_source(name)
	if src == false or src == nil then
		error("module not found: " .. tostring(name), 2)
	end
	local fn, lerr = load(src, "@" .. tostring(name))
	if not fn then
		error(lerr, 2)
	end
	package.loaded[name] = true
	local v = fn()
	if v == nil then
		v = true
	end
	package.loaded[name] = v
	return v
end

-- sandbox tightening: scripts use wox.fs / wox.exec instead of raw io/os ----
io = nil
debug = nil
dofile = nil
loadfile = nil
if package then
	package.loadlib = nil
end
if os then
	os.getenv = function()
		return nil
	end
	os.exit = function()
		error("os.exit is disabled in LuaScripts")
	end
	os.execute = function(cmd)
		local r = wox.exec(cmd)
		if r.code == 0 then
			return true, "exit", 0
		end
		return nil, "exit", r.code
	end
end

-- query table helpers (metatable attached by the host) -----------------------
wox_query_mt = {
	__index = {
		arg = function(self, i)
			return self.args[i]
		end,
		rest = function(self, sep)
			return table.concat(self.args, sep or " ")
		end,
		-- Refinement values arrive as a string or an array depending on
		-- the host/UI; this always returns the first value (or "").
		refinement = function(self, id)
			local refs = self.refinements
			if not refs then
				return ""
			end
			local v = refs[id]
			if type(v) == "table" or type(v) == "userdata" then
				return v[1] or ""
			end
			return v or ""
		end,
	},
}

-- invocation driver ------------------------------------------------------------
local function find_entries()
	local entries = {}
	for _, t in ipairs(__wox_commands) do
		entries[#entries + 1] = t
	end
	local ret = __chunk_return
	if type(ret) == "table" then
		if type(ret.name) == "string" then
			entries[#entries + 1] = ret
		else
			for _, e in ipairs(ret) do
				if type(e) == "table" then
					entries[#entries + 1] = e
				end
			end
		end
	end
	return entries
end

local function find_fn(target)
	local entries = find_entries()
	local ordered = {}
	if target.command then
		for _, e in ipairs(entries) do
			if e.name == target.command then
				ordered[#ordered + 1] = e
			end
		end
	end
	for _, e in ipairs(entries) do
		local dup = false
		for _, o in ipairs(ordered) do
			if o == e then
				dup = true
			end
		end
		if not dup then
			ordered[#ordered + 1] = e
		end
	end
	for _, e in ipairs(ordered) do
		local from_actions = nil
		if type(e.actions) == "table" then
			from_actions = e.actions[target.field]
		end
		local direct = e[target.field]
		local picked
		if target.actions_first then
			picked = from_actions or direct
		else
			picked = direct or from_actions
		end
		if type(picked) == "function" then
			return picked
		end
	end
	local g = _G[target.field]
	if type(g) == "function" then
		return g
	end
	return nil
end

-- The query arrives as a wasmoon JS-object proxy whose metatable is
-- protected, so setmetatable() on it is a no-op (q:rest()/q:arg() never
-- land). Copy into a plain table (converting args/refinements along the
-- way) and attach the helpers there instead.
local function attach_query(q)
	local t = type(q)
	if t ~= "table" and t ~= "userdata" then
		return q
	end
	local plain = {}
	local count = 0
	local ok = pcall(function()
		for k, v in pairs(q) do
			plain[k] = v
			count = count + 1
		end
	end)
	if not ok or count == 0 then
		return q
	end
	if plain.args ~= nil then
		plain.args = to_lua(plain.args)
	end
	if plain.refinements ~= nil then
		plain.refinements = to_lua(plain.refinements)
	end
	return setmetatable(plain, wox_query_mt)
end

-- Call f with a rebuilt Lua args array whose first element is the
-- plain query table (assigning into the JS args array does not stick).
local function call_with_query(f, args)
	local call_args = {}
	local ok = pcall(function()
		for i, v in ipairs(args) do
			call_args[i] = v
		end
	end)
	if not ok or call_args[1] == nil then
		return f(table.unpack(args or {}))
	end
	call_args[1] = attach_query(call_args[1])
	return f(table.unpack(call_args))
end

__invoke = async_helper(function(target, args)
	if target.kind == "snippet" then
		local f = find_fn({ field = "on_query" }) or find_fn({ field = "main" })
		if f then
			return call_with_query(f, args)
		end
		return __chunk_return
	end
	local f = find_fn(target)
	if not f then
		error("script has no function '" .. tostring(target.field) .. "'")
	end
	if target.attach_query_mt and args and args[1] then
		return call_with_query(f, args)
	end
	-- Non-query entry points (actions, restore, alarms, hooks, tools):
	-- convert host proxies/userdata into plain Lua tables first, so
	-- structured payloads (ctx.data, alarm data, restore req.data) behave
	-- like decoded JSON everywhere. Assigning into the JS args array does
	-- not stick, so rebuild a Lua array (same pattern as call_with_query).
	local call_args = {}
	for i, v in ipairs(args or {}) do
		call_args[i] = to_lua(v)
	end
	return f(table.unpack(call_args))
end)
