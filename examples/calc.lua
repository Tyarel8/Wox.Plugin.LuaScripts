-- calc.lua — a safe arithmetic calculator: `lua calc 1 + 2 * (3 + 4)`.
--
-- The expression is evaluated by a tiny recursive-descent parser written
-- in Lua (no shell, no `load`). Supports + - * / % ^, parentheses, unary
-- minus, and decimals. Enter copies the result; the panel can also open
-- the expression in WolframAlpha.

local function tokenize(src)
	local tokens = {}
	local i = 1
	while i <= #src do
		local c = string.sub(src, i, i)
		if string.match(c, "%s") then
			i = i + 1
		elseif string.match(c, "[0-9.]") then
			local j = i
			while j <= #src and string.match(string.sub(src, j, j), "[0-9.]") do
				j = j + 1
			end
			local n = tonumber(string.sub(src, i, j - 1))
			if n == nil then
				error("bad number: " .. string.sub(src, i, j - 1))
			end
			tokens[#tokens + 1] = { kind = "num", value = n }
			i = j
		elseif string.match(c, "[%+%-%*/%%%^%(%)]") then
			tokens[#tokens + 1] = { kind = "op", value = c }
			i = i + 1
		else
			error("unexpected character: " .. c)
		end
	end
	tokens[#tokens + 1] = { kind = "eof" }
	return tokens
end

local function evaluate(src)
	local tokens = tokenize(src)
	local pos = 1
	local parse_expr -- forward declaration

	local function peek()
		return tokens[pos]
	end
	local function next_tok()
		local t = tokens[pos]
		pos = pos + 1
		return t
	end

	local parse_atom
	local parse_factor
	local parse_term

	parse_atom = function()
		local t = next_tok()
		if t.kind == "num" then
			return t.value
		end
		if t.kind == "op" and t.value == "(" then
			local v = parse_expr()
			local close = next_tok()
			if not (close.kind == "op" and close.value == ")") then
				error("missing closing parenthesis")
			end
			return v
		end
		if t.kind == "op" and (t.value == "-" or t.value == "+") then
			local v = parse_atom()
			return t.value == "-" and -v or v
		end
		error("expected a number")
	end

	parse_factor = function()
		local v = parse_atom()
		while peek().kind == "op" and peek().value == "^" do
			next_tok()
			v = v ^ parse_factor()
		end
		return v
	end

	parse_term = function()
		local v = parse_factor()
		while peek().kind == "op" and (peek().value == "*" or peek().value == "/" or peek().value == "%") do
			local op = next_tok().value
			local rhs = parse_factor()
			if op == "*" then
				v = v * rhs
			elseif op == "/" then
				if rhs == 0 then
					error("division by zero")
				end
				v = v / rhs
			else
				if rhs == 0 then
					error("modulo by zero")
				end
				v = v % rhs
			end
		end
		return v
	end

	parse_expr = function()
		local v = parse_term()
		while peek().kind == "op" and (peek().value == "+" or peek().value == "-") do
			local op = next_tok().value
			local rhs = parse_term()
			if op == "+" then
				v = v + rhs
			else
				v = v - rhs
			end
		end
		return v
	end

	local value = parse_expr()
	if peek().kind ~= "eof" then
		error("trailing characters in expression")
	end
	return value
end

local function fmt(n)
	if n == math.floor(n) and math.abs(n) < 1e15 then
		return string.format("%d", n)
	end
	return string.gsub(string.format("%.10g", n), "%.$", "")
end

return {
	name = "calc",
	description = "Evaluate an arithmetic expression (`lua calc 1+2*3`)",
	icon = "🧮",

	on_query = function(q)
		local expr = q:rest()
		if expr == "" then
			return {
				{
					title = "Type an expression",
					subtitle = "lua calc 1 + 2 * (3 + 4)   operators: + - * / % ^ ( )",
					icon = "🧮",
				},
			}
		end
		local ok, value = pcall(evaluate, expr)
		if not ok then
			return {
				{
					title = "Error: " .. tostring(value),
					subtitle = expr,
					icon = "⚠",
				},
			}
		end
		local text = fmt(value)
		return {
			{
				title = text,
				subtitle = expr .. "  =  " .. text,
				icon = "🧮",
				copy = text,
				actions = {
					{ name = "Copy result", copy = text, default = true, hotkey = "ctrl+shift+c" },
					{
						name = "Open in WolframAlpha",
						url = "https://www.wolframalpha.com/input?i=" .. string.gsub(expr, " ", "+"),
					},
				},
			},
		}
	end,
}
