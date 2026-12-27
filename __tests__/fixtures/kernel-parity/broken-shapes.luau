--!strict
-- A Luau module with local parse errors, one shape each (kernel-error-trees.md, Luau's table).
local Players = game:GetService("Players")
local Signal = require(script.Parent.Signal)
local Promise = require(script.Parent.Promise)

function .--[[detached]]detached(): number return Promise.resolve() end

export type Options = {
	name: string,
	retries: number?,
}

type Callback<T = any> = (T) -> ()

type = number

local Store = {}
Store.__index = Store

--- Creates a store.
function Store.new(options: Options): Store
	local self = setmetatable({}, Store)
	self.changed = Signal.new()
	return self
end

function outer()
	function () Promise.inner() end
	return Store.new({ name = "x" })
end

function Store:get<T>(key: string): T?
	return self.state[key]
end

local function apply(cb: Callback<string>)
	Store.callback = cb
end

Store.reducers = {
	add = function(state, action) return state + action.value end,
	nested = { reset = function() return apply(Store.new) end },
}

export type Final = string

function Store:dispatch(action: { type: string }): ()
	self.changed:Fire(action
