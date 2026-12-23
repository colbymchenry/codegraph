%%% @doc Module doc.
-module(torture).
-behaviour(gen_server).
-behavior(supervisor).
-export([start/0, start/1, init/1, 'quoted fn'/2, handle_call/3]).
-import(lists, [map/2, foldl/3]).
-include("t1.hrl").
-include_lib("kernel/include/file.hrl").
-define(SERVER, ?MODULE).
-define(STORE, kv_store).
-define(QSTORE, 'q store').
-define(TIMEOUT, 5000).
-define(LOG(E), logger:info(E)).
-define(LOG2(A, B), begin io:format(A), helper(B) end).
-record(state, {count = 0 :: integer(), name :: binary(), pid}).
-record(empty, {}).
-type id() :: integer() | atom().
-opaque handle() :: {handle, pid()}.
-spec start() -> ok.
-callback do_it(term()) -> ok.

%% @doc Start it.
%% Second line.
-spec start(Arg :: term()) -> {ok, pid()}.
start(Arg) ->
    gen_server:start_link({local, ?SERVER}, ?MODULE, Arg, []).

start() -> start(default).

init(Args) when is_list(Args) ->
    {ok, #state{count = length(Args)}};
init(Arg) ->
    S = #state{},
    S2 = S#state{count = 1},
    _ = S2#state.count,
    _ = #state.name,
    ?LOG(Arg),
    ?LOG2(Arg, ?TIMEOUT),
    {ok, S2}.

init(A, B) -> {A, B}.

'quoted fn'(X, Y) -> lists:map(fun(Z) -> Z + 1 end, [X, Y]).

handle_call(get, _From, State) ->
    Reply = do_get(State),
    {reply, Reply, State};
handle_call({put, K, V}, _From, State) ->
    ok = ?MODULE:store(K, V),
    Mod = some_mod,
    Mod:dyn(K),
    F = fun do_get/1,
    G = fun other_mod:remote_fn/2,
    H = fun Mod:x/1,
    F(State),
    spawn(?MODULE, worker, [K, V]),
    proc_lib:spawn_link(other_mod, other_worker, []),
    erlang:apply(t1, applied, Args),
    rpc:call(node(), rmod, rfun, [1]),
    gen_server:call(?SERVER, ping),
    gen_server:cast(?STORE, ping),
    gen_server:call(other_srv, ping),
    gen_server:call(?QSTORE, ping),
    gen_server:send_request(self(), ping),
    gen_server:call(Pid, ping),
    {reply, {G, H}, State}.

do_get(#state{count = C}) -> C.

store(K, V) ->
    case K of
        a -> io:format("~p~n", [V]);
        _ -> receive X -> X after 100 -> timeout end
    end,
    try risky(K) of
        R -> R
    catch
        error:E:Stack -> {E, Stack}
    after
        cleanup()
    end.

-ifdef(TEST).
test_fn() -> ok.
-endif.

-include(?INC_FILE).
-include("a" "b.hrl").
-include_lib("").
-nominal meters() :: integer().
-dialyzer({nowarn_function, f/1}).
-on_load(init_load/0).
-wild(some_call(1)).
-if(?OTP_RELEASE >= 21).
-define(HAS_X, true).
-elif(check(2)).
-endif.
-define(NOREPL, ok).
-define('quoted mac', 1).
-define(SELF, ?MODULE).
-define(FNS(X), a(X) -> b(X); c(X) -> d(X)).
-define(GUARD(X), is_integer(X)).
-record(?RECNAME, {a = default_val() :: t()}).
-record(r2, {
    %% leading comment
    f1 = 1,
    f2 % trailing
}).
-spec mod:remote_spec(integer()) -> ok.
-spec multi(integer()) -> ok; (atom()) -> ok.
-type t() :: ?MACRO_TYPE.
-export_type([t/0]).
-export([f/?ARITY]).

?MACRO_FUN(X) -> X.

'' (X) -> X.

multi(X) when is_integer(X) -> ok;
multi(X) -> ok.

multi(X, Y) -> {X, Y}.
multi(Z) -> zz(Z).

%% comment between
-spec spaced(integer()) -> ok.
%% comment after spec
spaced(N) ->
    f(N, % a comment
      2),
    gen_server:call(% c
                    ?SELF, x),
    spawn(% c
          mod, fn, [1]),
    ?MODULE:local(N),
    (fun_ret())(N),
    M:fn(N),
    fun ?MODULE:loc/1,
    fun m:f/?AR,
    fun F/1,
    #?RECNAME{a = 1},
    #mod:qrec{a = 1},
    #_{a = 1},
    X = <<"bin", (bit())/binary>>,
    [g(Y) || Y <- l()],
    #{key => m()},
    'quoted'(N),
    'quoted mod':call(N),
    ?FNS(1),
    ?'quoted mac',
    erlang:spawn_monitor(fun() -> inner() end),
    timer:apply_after(10, tmod, tfun, Args),
    apply(?MODULE, localapp, []),
    gen_server:cast(?MODULE, y),
    case catch risky() of _ -> ok end,
    maybe
        {ok, A} ?= step(),
        A
    else
        _ -> err()
    end.

'emoji😀'(X) -> io:format("😀😀", [after_emoji(X)]).

remote_shapes(X) ->
    ?M:f(X),
    m:?F(X),
    (m):f(X),
    m:f(X)(Y),
    (m:f)(X),
    m:(f)(X),
    {m, f}:g(X),
    m:f:g(X),
    lists:map(fun ?MODULE:h/1, X),
    erlang:F(X),
    fun m:F/1,
    fun M:f/1.

%% gen_server targets and MFA edge shapes
-define(PIDMAC, self()).
targets(Pid) ->
    gen_server:call(?PIDMAC, x),
    gen_server:send_request(?STORE, y),
    gen_server:cast('', z),
    ?MODULE:spawn(?MODULE, local_spawned, [a, b, c]),
    spawn(node(), mod, fn),
    proc_lib:start(m, f, % c
                   [1]),
    rpc:cast(n, m, f, [1, % c
                       2]),
    fun ?MODULE:loc/1,
    #state.count,
    ?LOG().

-behaviour('').
-import('', [x/1]).
-record('', {a}).
-type ''() :: atom().
-define(EMPTYCALL(), ok).

clause_only(X) when X > 0; X < -10 ->
    first;
clause_only(_) ->
    second.
-define(BETWEEN, 1).
clause_only(a) -> third.

'continued'(1) -> one;
'continued'(2) ->
    two.
