-module(torture_gs_empty).
%% gen_server targets that resolve to the empty atom: the reference's
%% `if (targetModule)` drops '' from every path (direct atom, ?MODULE, a
%% macro defined as ?MODULE, a macro defined as an atom).
-define(E, '').
-define(A, a).
-define(A, '').
-define(B, '').
-define(B, b).
-define(SELF, ?MODULE).
-define(BOTH, ?MODULE).
-define(BOTH, '').
-define(F(), '').
-define(G(), g).
f(X) ->
  gen_server:call(?E, X), gen_server:cast(?E, X), gen_server:send_request(?E, X),
  gen_server:call(?A, X), gen_server:call(?B, X), gen_server:call(?SELF, X), gen_server:call(?BOTH, X),
  gen_server:call(?F(), X), gen_server:call(?G(), X), gen_server:call('', X), 'gen_server':call(?E, X),
  gen_server:call(?UNDEF, X), gen_server:call(?MODULE, X), '':call(X), ''(X), '':''(X),
  spawn('', '', []), spawn(?MODULE, '', [a]), apply('', f, X), erlang:apply(?E, f, []).
g(X) -> gen_server:call(?E, X), gen_server:cast(?E, X).
