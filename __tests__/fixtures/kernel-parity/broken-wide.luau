--!strict
-- Grüße: a Luau file outside ASCII with one parse error.
local greet = require(script.Parent.Grüße)

export type Größe = number

local M = {}

function M.hallo(name: string): string
	return greet.format("ü😀", name)
end

function M.run()
	print(M.hallo("ü😀"
end

return M
