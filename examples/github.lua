-- github.lua — search GitHub from anywhere: just type `gh <query>`.
--
-- The result's Enter action opens the search in your browser (the `url`
-- field becomes an Open action automatically); the panel can also copy
-- the URL or the raw query. No Lua networking needed here.

return {
	name = "gh",
	aliases = { "github" },
	description = "Search GitHub code, repos and issues (`gh lua wox`)",
	icon = "🐙",
	global = true,

	on_query = function(q)
		local query = q:rest()
		if query == "" then
			return {
				{
					title = "Search GitHub",
					subtitle = "Type `gh <query>` — or `lua gh` for code search",
					icon = "🐙",
				},
			}
		end
		local encoded = string.gsub(string.gsub(query, "%%", "%%%%"), " ", "+")
		local url = "https://github.com/search?q=" .. encoded .. "&type=repositories"
		return {
			{
				title = "GitHub: " .. query,
				subtitle = url,
				icon = "🐙",
				url = url, -- implicit Open action (default)
				actions = {
					{ name = "Open in browser", url = url, default = true },
					{ name = "Copy URL", copy = url },
					{ name = "Copy query", copy = query },
				},
			},
		}
	end,
}
