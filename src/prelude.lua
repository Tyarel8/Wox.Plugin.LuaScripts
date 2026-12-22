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
-- Host-backed when available (sync_status on results), local otherwise.
wox.data = {
	read = A(__host_data_read),
	write = A(__host_data_write),
	delete = A(__host_data_delete),
	list = A(__host_data_list),
	copy_to = A(__host_data_copy_to),
	ensure = A(__host_data_ensure),
	sync = A(__host_data_sync),
	open = A(__host_data_open),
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
	-- Streaming request: starts in the background, chunk events go to the
	-- on_event hook (return false from it to cancel). status(id) reports
	-- progress and, once completed, the retained body/body_base64.
	start = A(__host_http_start),
	status = A(__host_http_status),
	cancel = A(__host_http_cancel),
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
		return nil, "invalid JSON: " .. tostring(data), res, res.body
	end
	-- Always return the raw response (and body) as extra values so callers
	-- can cache the verbatim payload or inspect status/headers on success
	-- without dropping down to raw wox.http.fetch.
	return data, nil, res, res.body
end
-- fetch_batch is rewrapped after to_lua is defined (below) to add a by_id
-- index; keep a handle on the host-backed version here.
local fetch_batch_host = wox.http.fetch_batch

local function fnv_hash(s)
	local h = 2166136261
	for i = 1, #s do
		h = ((h ~ s:byte(i)) * 16777619) & 0xffffffff
	end
	return string.format("%08x", h)
end

-- fetch_cached(req): wox.http.fetch + TTL cache + stale-on-error fallback,
-- the pattern scripts otherwise reimplement per API. Options extend the
-- fetch request table: ttl_ms (60000), cache_key, stale_if_error (true),
-- retry_after_ms (throttle after a failed attempt), retries (0), force,
-- json (decode body into res.decoded on success). Always returns a
-- fetch-style result table with from_cache/stale flags.
wox.http.fetch_cached = function(req)
	req = req or {}
	local url = req.url or ""
	local ttl_ms = req.ttl_ms or 60000
	local stale_if_error = req.stale_if_error ~= false
	local key = req.cache_key or ("httpcache/" .. fnv_hash(
		(req.method or "GET") .. "\n" .. url .. "\n" .. (req.body or "")))
	local meta_key = key .. "#meta"
	local now = wox.now()
	local env = wox.cache.read_json(key)
	local have_env = type(env) == "table" and env.body ~= nil
	local function from_env(stale, throttled)
		local r = {
			success = true,
			status_code = env.status_code or 200,
			headers = env.headers or {},
			body = env.body or "",
			body_base64 = env.body_base64 or "",
			final_url = url,
			err_code = "",
			err_msg = "",
			from_cache = true,
			stale = stale == true,
			throttled = throttled == true,
		}
		if req.json then
			local okd, decoded = pcall(wox.json.decode, r.body)
			if okd then r.decoded = decoded end
		end
		return r
	end
	if have_env and not req.force and (now - (env.at or 0)) < ttl_ms then
		return from_env(false)
	end
	if not req.force and req.retry_after_ms then
		local meta = wox.cache.read_json(meta_key)
		if type(meta) == "table" and meta.last_attempt_ms and (now - meta.last_attempt_ms) < req.retry_after_ms then
			if have_env and stale_if_error then return from_env(true, true) end
			return { success = false, status_code = 0, body = "", headers = {}, err_code = "throttled", err_msg = "fetch throttled", from_cache = have_env, stale = false, throttled = true }
		end
	end
	-- Record the attempt before fetching, so a killed invocation still throttles.
	pcall(wox.cache.write_json, meta_key, { last_attempt_ms = now })
	local res
	local attempts = 1 + (req.retries or 0)
	for _ = 1, attempts do
		res = wox.http.fetch({
			url = url,
			method = req.method,
			headers = req.headers,
			body = req.body,
			body_base64 = req.body_base64,
			timeout_ms = req.timeout_ms,
			response_binary = req.response_binary,
			id = req.id,
		})
		local status = res and res.status_code or 0
		if res and res.success and status >= 200 and status < 300 then break end
	end
	if res and res.success then
		local status = res.status_code or 0
		if status >= 200 and status < 300 then
			pcall(wox.cache.write_json, key, {
				at = wox.now(),
				status_code = status,
				body = res.body or "",
				body_base64 = res.body_base64 or "",
				headers = res.headers or {},
			})
			res.from_cache = false
			res.stale = false
			if req.json then
				local okd, decoded = pcall(wox.json.decode, res.body or "")
				if okd then res.decoded = decoded end
			end
			return res
		end
	end
	if have_env and stale_if_error then
		local r = from_env(true)
		if res then
			r.err_msg = (res.err_msg and res.err_msg ~= "" and res.err_msg) or res.err_code or ""
			if (res.status_code or 0) ~= 0 then r.status_code = res.status_code end
		end
		return r
	end
	if type(res) == "table" then
		res.from_cache = false
		res.stale = false
		return res
	end
	return { success = false, status_code = 0, body = "", headers = {}, err_code = "network_error", err_msg = "fetch failed", from_cache = false, stale = false }
end

-- cache.get_or_fetch(key, ttl_ms, fn) or (key, {ttl_ms=…, fn=…}):
-- fresh cached value -> fn() result (stored) -> stale value on fn error.
-- Returns value, err, stale.
wox.cache.get_or_fetch = function(key, ttl_ms, fn)
	if type(ttl_ms) == "table" then
		fn = ttl_ms.fn
		ttl_ms = ttl_ms.ttl_ms or 60000
	end
	local env = wox.cache.read_json(key)
	local have = type(env) == "table" and env.value ~= nil
	if have and (wox.now() - (env.at or 0)) < (ttl_ms or 60000) then
		return env.value, nil, false
	end
	local v, err = fn()
	if v ~= nil then
		pcall(wox.cache.write_json, key, { at = wox.now(), value = v })
		return v, nil, false
	end
	if have then
		return env.value, err or "fetch failed", true
	end
	return nil, err, false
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
	if type(req) == "string" then
		return resolve_script_path(req)
	end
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
	write_file = A(__host_fs_write_file),
	open_folder = A(__host_fs_open_folder),
	request_permission = A(__host_fs_request_permission),
	list_permissions = A(__host_fs_list_permissions),
	revoke_permission = A(__host_fs_revoke_permission),
}

-- fs conveniences: boolean checks and text IO without result-table plumbing.
wox.fs.exists = function(p)
	local st = wox.fs.stat(p)
	return (type(st) == "table" or type(st) == "userdata") and st.exists == true and st.is_dir ~= true
end
wox.fs.is_dir = function(p)
	local st = wox.fs.stat(p)
	return (type(st) == "table" or type(st) == "userdata") and st.exists == true and st.is_dir == true
end
wox.fs.read_text = function(p, max_bytes)
	local r = wox.fs.read_file({ path = p, max_bytes = max_bytes or 262144 })
	if (type(r) ~= "table" and type(r) ~= "userdata") or r.success == false or type(r.data) ~= "string" then
		return nil
	end
	return r.data
end
wox.fs.write_text = function(p, text)
	return wox.fs.write_file({ path = p, text = tostring(text or "") })
end
wox.fs.exists_any = function(paths)
	for _, p in ipairs(paths or {}) do
		if wox.fs.exists(p) then return p end
	end
	return nil
end
wox.fs.stat_many = function(paths)
	local out = {}
	for i, p in ipairs(paths or {}) do
		out[i] = wox.fs.stat(p)
	end
	return out
end

-- Filtered listings: subdirectories / files of a folder. Returns nil
-- when the listing itself fails, so callers keep their own handling.
local function fs_filtered(p, want_dir)
	local res = wox.fs.list_dir(p)
	if not wox.util.is_table(res) or res.success == false or not wox.util.is_table(res.entries) then
		return nil
	end
	local out = {}
	for _, e in ipairs(res.entries) do
		if wox.util.is_table(e) and (e.is_dir == true) == want_dir then
			out[#out + 1] = e
		end
	end
	return out
end
wox.fs.dirs = function(p)
	return fs_filtered(p, true)
end
wox.fs.files = function(p)
	return fs_filtered(p, false)
end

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
-- Stream result specs into the running query (bound to the current query;
-- from deferred handlers synthesized from ctx.query.id). Returns
-- {success, pushed}. Envelope extras (refinements/layout) are ignored:
-- the host pushes results only.
wox.push_results = A(__host_push_results)
wox.remove_result = A(__host_remove_result)
wox.get_updatable_result = A(__host_get_updatable_result)
wox.notify = A(__host_notify)
wox.attention_mark_read = A(__host_attention_mark_read)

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
-- Host APIs with no local fallback (fail tables when the host lacks them).
wox.speech = {
	speak = A(__host_speech_speak),
	stop = A(__host_speech_stop),
}
local speech_voices = A(__host_speech_voices)
wox.speech.voices = function(language)
	return speech_voices({ language = language })
end
wox.screenshot = A(__host_screenshot)
wox.clipboard = {
	revision = A(__host_clipboard_revision),
	copy_if_unchanged = A(__host_clipboard_copy_if_unchanged),
}
wox.plugin_info = A(__host_plugin_info)
wox.os_permission = {
	status = A(__host_os_permission_status),
	request = A(__host_os_permission_request),
}
wox.tools = {
	list = A(__host_tools_list),
	invoke = A(__host_tools_invoke),
	unregister = A(__host_tools_unregister),
}
wox.result_action = {
	unregister = A(__host_result_action_unregister),
}
wox.register_query_commands = A(__host_query_commands_register)
wox.ai = {
	-- chat_stream{model={provider=…,name=…} or "provider:model" JSON string,
	-- conversations={{role=…,text=…},…}, options={thinking_mode=…,loop_policy=…},
	-- on_chunk="on_ai_event"}: chunks go to the named hook as
	-- {status, data, reasoning, tool_calls}; awaits the whole stream.
	chat_stream = A(__host_ai_chat_stream),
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

-- fetch_batch gains a by_id index (results stay positional too) plus counts.
wox.http.fetch_batch = function(req)
	local res = fetch_batch_host(req)
	local plain = to_lua(res)
	if type(plain) == "table" and type(plain.results) == "table" then
		local by_id, ok_count = {}, 0
		for _, r in ipairs(plain.results) do
			if type(r) == "table" then
				if r.success then ok_count = ok_count + 1 end
				local id = r.id
				if id and id ~= "" then by_id[id] = r end
			end
		end
		plain.by_id = by_id
		plain.ok_count = ok_count
		plain.total = #plain.results
		return plain
	end
	return res
end

-- Accent-folding map for wox.util.fold: Latin-1 Supplement and Latin
-- Extended-A letters fold to their ASCII base (multi-char where needed).
local fold_map = {}
local function fold_range(lo, hi, base)
	for cp = lo, hi do fold_map[cp] = base end
end
fold_range(0xC0, 0xC5, "a"); fold_range(0xC8, 0xCB, "e"); fold_range(0xCC, 0xCF, "i")
fold_range(0xD2, 0xD6, "o"); fold_range(0xD9, 0xDC, "u")
fold_range(0xE0, 0xE5, "a"); fold_range(0xE8, 0xEB, "e"); fold_range(0xEC, 0xEF, "i")
fold_range(0xF2, 0xF6, "o"); fold_range(0xF9, 0xFC, "u"); fold_range(0xFD, 0xFD, "y")
fold_map[0xC6] = "ae"; fold_map[0xE6] = "ae"
fold_map[0xC7] = "c"; fold_map[0xE7] = "c"
fold_map[0xD0] = "d"; fold_map[0xF0] = "d"
fold_map[0xD1] = "n"; fold_map[0xF1] = "n"
fold_map[0xD8] = "o"; fold_map[0xF8] = "o"
fold_map[0xDE] = "th"; fold_map[0xFE] = "th"
fold_map[0xDF] = "ss"; fold_map[0xFF] = "y"; fold_map[0xDD] = "y"
fold_range(0x100, 0x105, "a"); fold_range(0x106, 0x10D, "c")
fold_range(0x10E, 0x111, "d"); fold_range(0x112, 0x11B, "e")
fold_range(0x11C, 0x123, "g"); fold_range(0x124, 0x127, "h")
fold_range(0x128, 0x131, "i"); fold_range(0x134, 0x137, "j")
fold_range(0x139, 0x142, "l"); fold_range(0x143, 0x148, "n"); fold_range(0x14A, 0x151, "n")
fold_range(0x154, 0x158, "r"); fold_range(0x15A, 0x161, "s")
fold_range(0x162, 0x167, "t"); fold_range(0x168, 0x173, "u")
fold_range(0x174, 0x175, "w"); fold_range(0x176, 0x177, "y")
fold_range(0x179, 0x17E, "z")
fold_map[0x132] = "ij"; fold_map[0x133] = "ij"
fold_map[0x138] = "k"; fold_map[0x149] = "n"
fold_map[0x152] = "oe"; fold_map[0x153] = "oe"
fold_map[0x178] = "y"; fold_map[0x17F] = "s"

local function fold_string(s)
	s = tostring(s or "")
	if not utf8.len(s) then
		return s:lower()
	end
	local out = {}
	for _, cp in utf8.codes(s) do
		if cp >= 65 and cp <= 90 then
			out[#out + 1] = string.char(cp + 32)
		elseif fold_map[cp] then
			out[#out + 1] = fold_map[cp]
		else
			out[#out + 1] = utf8.char(cp)
		end
	end
	return table.concat(out)
end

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
	-- Lowercase + fold Latin-1/Latin Extended-A accents to ASCII, for search
	-- keys ("salon" finds "salón", "lodz" finds "Łódź", "strasse" finds "Straße").
	fold = fold_string,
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
-- wox.util.normalize_hotkey is assigned from the host implementation
-- (__host_normalize_hotkey) in the sync-helpers section below, so the
-- Lua and host-side normalizers can never drift apart.

-- Google favicons (PNG) for a host: trim, drop trailing dots, encode.
wox.util.favicon_url = function(host, size)
	local clean = wox.util.trim(tostring(host or "")):gsub("%.+$", "")
	return "https://www.google.com/s2/favicons?domain="
		.. wox.util.percent_encode(clean, false) .. "&sz=" .. tostring(size or 64)
end

local function fuzzy_field_score(token, text)
	if text == token then return 100 end
	local word_prefix = false
	for w in text:gmatch("%S+") do
		if w == token then return 80 end
		if wox.util.starts_with(w, token) then word_prefix = true end
	end
	if wox.util.starts_with(text, token) then return 70 end
	if word_prefix then return 60 end
	if wox.util.contains(text, token) then return 40 end
	local j = 1
	for i = 1, #text do
		if text:sub(i, i) == token:sub(j, j) then
			j = j + 1
			if j > #token then return 15 end
		end
	end
	return 0
end

-- fuzzy_score(query, fields): multi-token AND scoring over candidate fields.
-- query is a string or token array; fields are strings or {text=…, weight=…}.
-- Both sides are folded, so accent/case differences do not matter. Returns
-- 0 when any token matches no field. Tiers per token: exact 100, whole-word
-- 80, prefix 70, word-prefix 60, substring 40, subsequence 15 (times weight).
wox.util.fuzzy_score = function(query, fields)
	local tokens
	if type(query) == "table" then
		tokens = {}
		for _, t in ipairs(query) do
			local f = fold_string(t)
			if f ~= "" then tokens[#tokens + 1] = f end
		end
	else
		tokens = {}
		for t in fold_string(query):gmatch("%S+") do
			tokens[#tokens + 1] = t
		end
	end
	local norm = {}
	for _, f in ipairs(fields or {}) do
		if type(f) == "table" then
			norm[#norm + 1] = { text = fold_string(f.text or ""), weight = f.weight or 1 }
		else
			norm[#norm + 1] = { text = fold_string(f), weight = 1 }
		end
	end
	local total = 0
	for _, token in ipairs(tokens) do
		local best = 0
		for _, f in ipairs(norm) do
			local s = fuzzy_field_score(token, f.text) * f.weight
			if s > best then best = s end
		end
		if best == 0 then return 0 end
		total = total + best
	end
	return total
end
wox.util.fuzzy_match = function(query, fields)
	return wox.util.fuzzy_score(query, fields) > 0
end

-- parse_ini(text, section?): sections map to key/value tables (keys before
-- any section live under ""). Values have surrounding double quotes stripped.
-- With a section argument, returns just that section's table ({} if absent).
wox.util.parse_ini = function(text, section)
	local out = {}
	local cur = nil
	local function ensure(name)
		if not out[name] then out[name] = {} end
		return out[name]
	end
	for line in tostring(text or ""):gmatch("[^\r\n]+") do
		local t = wox.util.trim(line)
		local first = t:sub(1, 1)
		if t ~= "" and first ~= ";" and first ~= "#" then
			local sec = t:match("^%[(.-)%]%s*$")
			if sec then
				cur = ensure(wox.util.trim(sec))
			else
				local k, v = t:match("^([^=]+)=(.*)$")
				if k then
					v = wox.util.trim(v)
					if #v >= 2 and v:sub(1, 1) == '"' and v:sub(-1) == '"' then
						v = v:sub(2, -2)
					end
					(cur or ensure(""))[wox.util.trim(k)] = v
				end
			end
		end
	end
	if section ~= nil then
		return out[section] or {}
	end
	if cur == nil and out[""] then
		return out[""]
	end
	return out
end

-- Result/action/preview factories for the shapes every script rebuilds.
wox.preview = {
	markdown = function(title, fields, opts)
		opts = opts or {}
		local lines = { "# " .. tostring(title or ""), "" }
		if opts.image then
			lines[#lines + 1] = "![" .. tostring(opts.alt or "") .. "](" .. tostring(opts.image) .. ")"
			lines[#lines + 1] = ""
		end
		if type(fields) == "table" then
			if fields[1] ~= nil then
				for _, f in ipairs(fields) do
					local lab = f.label or f[1]
					local val = f.value ~= nil and f.value or f[2]
					if lab and val ~= nil and tostring(val) ~= "" then
						lines[#lines + 1] = "- **" .. tostring(lab) .. ":** " .. tostring(val)
					end
				end
			else
				for k, v in pairs(fields) do
					if v ~= nil and tostring(v) ~= "" then
						lines[#lines + 1] = "- **" .. tostring(k) .. ":** " .. tostring(v)
					end
				end
			end
		end
		if opts.body then
			lines[#lines + 1] = ""
			lines[#lines + 1] = tostring(opts.body)
		end
		return { type = "markdown", data = table.concat(lines, "\n") .. "\n" }
	end,
}
wox.action = {
	copy = function(text, opts)
		opts = opts or {}
		return {
			name = opts.name or "Copy",
			copy = tostring(text or ""),
			toast = opts.toast,
			hotkey = opts.hotkey and wox.util.normalize_hotkey(opts.hotkey) or nil,
			default = opts.default,
			show_in_toolbar = opts.show_in_toolbar,
			icon = opts.icon,
			data = opts.data,
		}
	end,
	open = function(url, opts)
		opts = opts or {}
		return {
			name = opts.name or "Open",
			url = tostring(url or ""),
			default = opts.default,
			show_in_toolbar = opts.show_in_toolbar,
			icon = opts.icon,
			data = opts.data,
		}
	end,
	-- Scope-to-self action: rewrites the query to this command
	-- (`lua <command> …`, or the bare form when the command is
	-- registered as its own trigger keyword), optionally carrying
	-- filter args. prevent_hide defaults true (the list that follows
	-- is the point); pass prevent_hide=false in opts to hide instead.
	scope = function(args, opts)
		opts = opts or {}
		return {
			name = opts.name or "Scope",
			change_query = { args = args or {} },
			default = opts.default,
			show_in_toolbar = opts.show_in_toolbar,
			prevent_hide = opts.prevent_hide ~= false,
			icon = opts.icon,
			hotkey = opts.hotkey and wox.util.normalize_hotkey(opts.hotkey) or nil,
			data = opts.data,
		}
	end,
}
-- Result payload factories for cross-plugin result actions (see
-- result.payloads); opts may carry title/data.
wox.payload = {
	text = function(text, opts)
		opts = opts or {}
		return { type = "text", text = tostring(text or ""), title = opts.title, data = opts.data }
	end,
	url = function(url, opts)
		opts = opts or {}
		return { type = "url", url = tostring(url or ""), title = opts.title, data = opts.data }
	end,
	file = function(path, opts)
		opts = opts or {}
		return { type = "file", path = tostring(path or ""), title = opts.title, data = opts.data }
	end,
	directory = function(path, opts)
		opts = opts or {}
		return { type = "directory", path = tostring(path or ""), title = opts.title, data = opts.data }
	end,
	files = function(paths, opts)
		opts = opts or {}
		return { type = "files", paths = paths or {}, title = opts.title, data = opts.data }
	end,
	image = function(path_or_url, opts)
		opts = opts or {}
		local v = tostring(path_or_url or "")
		local spec = { type = "image", title = opts.title, data = opts.data }
		if v:sub(1, 4) == "http" then spec.url = v else spec.path = v end
		return spec
	end,
	custom = function(custom_type, data, opts)
		opts = opts or {}
		return { type = "custom", custom_type = tostring(custom_type or ""), data = data, title = opts.title }
	end,
}
wox.result = {
	error = function(title, err, opts)
		opts = opts or {}
		local msg = tostring(err or "")
		local actions = {}
		if opts.actions then
			for _, a in ipairs(opts.actions) do actions[#actions + 1] = a end
		end
		table.insert(actions, 1, wox.action.copy(msg, { name = "Copy Error", default = true }))
		return {
			title = tostring(title or "Error"),
			subtitle = wox.util.truncate(msg, 140),
			icon = opts.icon,
			preview = { type = opts.preview_type or "text", data = msg },
			actions = actions,
			data = opts.data,
		}
	end,
}

-- defer(fn, delay_ms, data): run actions[fn] after delay_ms via a one-shot
-- alarm, so on_query can return first and finish later (wox.update_result /
-- wox.refresh_query from the deferred handler). Returns the alarm result.
local defer_seq = 0
wox.defer = function(fn, delay_ms, data)
	defer_seq = defer_seq + 1
	return wox.alarm.create({
		name = "wox_deferred_" .. tostring(defer_seq) .. "_" .. tostring(wox.now()),
		delay_ms = delay_ms or 0,
		data = { __wox_deferred = tostring(fn), data = data or {} },
	})
end

-- memo(key, ttl_ms, fn): persist-backed TTL cache for persist=true
-- specs. Returns the cached value while fresh; otherwise calls fn(),
-- caches and returns its result. nil results are never cached (a
-- failed scan retries on the next query instead of sticking).
wox.memo = function(key, ttl_ms, fn)
	if type(wox.persist) ~= "table" then
		return fn()
	end
	local store = wox.persist.__wox_memo
	if type(store) ~= "table" then
		store = {}
		wox.persist.__wox_memo = store
	end
	local now = wox.now()
	local hit = store[key]
	if hit and (now - (hit.at or 0)) < (tonumber(ttl_ms) or 0) then
		return hit.value
	end
	local value = fn()
	if value ~= nil then
		store[key] = { at = now, value = value }
	end
	return value
end

wox.exec = __host_exec
wox.spawn = __host_spawn
wox.now = __host_now
wox.util.normalize_hotkey = __host_normalize_hotkey
wox.util.hotkey = wox.util.normalize_hotkey
wox.version = __host_plugin_version
-- True when a newer query for the same command has superseded this
-- invocation (query hooks only). Poll after slow awaits to bail out early.
wox.is_canceled = function()
	if __host_is_canceled then
		return __host_is_canceled() == true
	end
	return false
end
wox.env = function()
	return __host_env()
end
wox.plugin_dir = function()
	return __host_plugin_dir()
end
wox.data_dir = function()
	return __host_data_dir()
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
	if plain.context_data ~= nil then
		plain.context_data = to_lua(plain.context_data)
	end
	-- Guarantee one query shape on every path (query, restore, actions):
	-- args/search/refinements/context_data always present and consistent.
	if type(plain.args) ~= "table" and type(plain.args) ~= "userdata" then
		plain.args = {}
	end
	if type(plain.search) ~= "string" then
		plain.search = table.concat(plain.args, " ")
	end
	plain.query_text = plain.query_text or plain.search
	if type(plain.refinements) ~= "table" and type(plain.refinements) ~= "userdata" then
		plain.refinements = {}
	end
	if plain.context_data == nil then
		plain.context_data = {}
	end
	if plain.input == nil then
		plain.input = plain.search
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
	-- Action/tool contexts carry the originating query as ctx.query: give it
	-- the same guaranteed shape (args/search/refinements + methods).
	if type(call_args[1]) == "table" and type(call_args[1].query) == "table" then
		call_args[1].query = attach_query(call_args[1].query)
	end
	return f(table.unpack(call_args))
end)
