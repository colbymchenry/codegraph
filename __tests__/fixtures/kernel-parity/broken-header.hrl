%% A header: fragments, no -module, some of them broken.
-define(TIMEOUT, 5000).
-define(CALL(M, F), M:F()).
-record(conn, {socket, state = idle, peer = undefined :: term()}).
-record(opts, {a = , b = 1}).
-type conn() :: #conn{}.
-ifdef(TEST).
-define(DEBUG(X), io:format("~p~n", [X])).
-else.
-define(DEBUG(X), ok).
-endif.
-spec helper(term()) -> ok.
helper(X) -> ?DEBUG(X), net:send(X, , ).
other() -> ?CALL(m, f).
-record(req, {method, path, headers = [], body = <<>>, opts = #{}
