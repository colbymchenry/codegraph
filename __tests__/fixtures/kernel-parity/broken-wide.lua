-- Grüße: a Lua file outside ASCII with one parse error.
local greet = require("i18n.grüße")

local M = {}

function M.hallo(name)
  return greet.format("ü😀", name)
end

function M.run()
  print(M.hallo("ü😀"
end

return M
