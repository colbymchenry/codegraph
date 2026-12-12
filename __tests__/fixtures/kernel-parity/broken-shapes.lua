-- A Lua module with local parse errors, one shape each (kernel-error-trees.md, Lua's table).
local http = require("net.http")
local json = require "cjson"
local Signal = require(script.Parent.Signal)

local M = {}

function .--[[orphan]]orphan() return M.start(8080) end

--- Starts the server.
-- @param port number
function M.start(port)
  local server = http.new(port)
  server:listen()
  return server
end

function outer()
  function () http.inner() end
  return M.start(1)
end

local = json.decode("{}")

local x: number = 5
local function typed(a: string): number
  return tonumber(a)
end

x += 1

M.callbacks = {
  on_stop = function() M:stop() end,
  nested = { deep = function() return M.start(1) end },
}

local function register(cb)
  M.callbacks.cb = cb
  M.cb = cb
end

function M:stop()
  self.server:close()
end end

for i = 1, do
  http.log(i)
end

function M.last(a)
  return json.encode(a
