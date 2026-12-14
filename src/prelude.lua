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
wox.fs = {
	list_dir = A(__host_fs_list_dir),
	stat = A(__host_fs_stat),
	read_file = A(__host_fs_read_file),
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
wox.json = { encode = __host_json_encode, decode = __host_json_decode }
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

__invoke = async_helper(function(target, args)
	if target.kind == "snippet" then
		local f = find_fn({ field = "on_query" }) or find_fn({ field = "main" })
		if f then
			if args and args[1] and type(args[1]) == "table" then
				setmetatable(args[1], wox_query_mt)
			end
			return f(table.unpack(args or {}))
		end
		return __chunk_return
	end
	local f = find_fn(target)
	if not f then
		error("script has no function '" .. tostring(target.field) .. "'")
	end
	if target.attach_query_mt and args and args[1] and type(args[1]) == "table" then
		setmetatable(args[1], wox_query_mt)
	end
	return f(table.unpack(args or {}))
end)
