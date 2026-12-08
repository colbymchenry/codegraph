%% A module with a local error in many of its forms (kernel-error-trees.md,
%% Erlang's table): the kernel reads it from the reference's own tree.
-module(broken_shapes).
-behaviour(gen_server).
-behaviour().
-export([start/0, f/1, g/2, h/0, bad/, /1, k/x]).
-export([only_name]).
-import(lists, [map/2, ]).
-import(, [foo/1]).
-include("broken_shapes.hrl").
-include_lib("kernel/include/logger.hrl").
-include("").
-define(SERVER, ?MODULE).
-define(STORE, kv_store).
-define(EMPTY, '').
-define(LOG(X), logger:info(X)).
-define(BROKEN(X), lists:map(X, , )).
-define(, 1).
-record(state, {a = 1 :: integer(), b = f(, ) :: term()}).
-record(user, {name, age = calc:age(), }).
-record(, {x}).
-type id() :: integer(()).
-type ok() :: ok.
-opaque handle() :: #state{}.
-callback init(term() term()) -> ok.

%% Starts the server.
-spec start() -> ok.
start() ->
    gen_server:call(?SERVER, ping),
    gen_server:cast(?STORE, {put, 1}),
    gen_server:call(?EMPTY, x),
    proc_lib:spawn_link(?MODULE, loop, [1, 2]),
    erlang:apply(mod, fn, [a]).

%% Clauses of f/1, a broken one between two good ones.
-spec f(integer()) -> term().
f(1) -> one();
f(2) -> two(, );
f(3) -> three().

g(A, B) ->
    #user{name = A},
    A#user.name,
    #user.age,
    A#user{age = },
    ?LOG(B),
    ?BROKEN(B),
    case A of
        1 -> remote:call(1 2);
        _ -> ok
    end.

h() -> [X || X <- lists:seq(1, ), X > 0], #{a => b(, ), c => d()}, <<A:8, (bin()):>>.

'quoted name'() -> other:fun(1), 'quoted name'().

funs() -> fun h/0, fun other:h/, fun mod:/1, fun /2, fun M:F/A.

remotes() -> :g(1), m:(2), ?MODULE:loop(), Mod:dyn(3), (m):paren(4).

last() -> mod:f(1), ?MODULE:last().

broken(A, -> ok.
