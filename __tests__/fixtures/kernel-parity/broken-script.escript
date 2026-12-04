#!/usr/bin/env escript
%% -*- erlang -*-
%%! -smp enable -pa ebin
-mode(compile).

main([File]) ->
    {ok, Bin} = file:read_file(File),
    io:format("~s~n", [Bin]),
    run(Bin;
main(_) ->
    usage().

%% Prints the usage.
usage() -> io:format("usage: script FILE~n"), halt(1).

run(Bin) -> lists:foreach(fun print/1, binary:split(Bin, <<"\n">>, [global])).
