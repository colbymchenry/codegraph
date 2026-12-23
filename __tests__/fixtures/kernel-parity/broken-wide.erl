%% Characters outside ASCII in a broken file: positions in UTF-16 columns.
-module(broken_wide).
-export([café/1, 'naïve'/0, über/2]).
-define(MSG, "ünïcödé 😀").

%% Ein Kommentar über café.
café(X) -> io:format("😀 ~p~n", [X]), 'naïve'(.

'naïve'() -> 漢字:call(1), über(1, 2).

über(A, B) -> #'rékord'{a = A}, 'mød':fün(B), ?MSG ⟨ok⟩.

'ok😀'() -> lists:map(fun 'naïve'/0, [1, 2]).
