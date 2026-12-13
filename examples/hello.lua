-- hello.lua — a tiny tour of the basics.
--
-- Type `hi` anywhere in Wox (it is a global command), or `lua hi Wox`.
-- Enter copies the greeting; the action panel also has a Lua-powered
-- "Say hello" action that shows a toast, proving named actions work.

return {
	name = "hi",
	description = "Greet someone (`hi`, `hi Wox`)",
	icon = "👋",
	global = true,

	on_query = function(q)
		local who = q.args[1] or "world"
		local greeting = "Hello, " .. who .. "!"
		return {
			{
				title = greeting,
				subtitle = "Enter copies this greeting",
				icon = "👋",
				copy = greeting, -- implicit Copy action (also the default)
				actions = {
					{
						name = "Say hello (Lua action)",
						icon = "💬",
						action = "greet", -- runs actions.greet below in a fresh VM
						default = true,
						prevent_hide = true, -- keep launcher open so the toast is visible
					},
					{ name = "Copy greeting", copy = greeting },
				},
			},
		}
	end,

	actions = {
		greet = function(ctx)
			wox.toast("Lua says: " .. (ctx.result.title or "hi"), { title = "hello.lua" })
			return { toast = "Said hello from Lua", copy = ctx.result.title }
		end,
	},
}
