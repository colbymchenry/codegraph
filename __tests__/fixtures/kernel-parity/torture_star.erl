%% Docstrings whose comments hold runs of U+2028 / U+2029 before a `*`
%% (the `^\s*\*\s?` line strip). The test derives lone-CR variants.
-module(torture_star).
-export([run_x/0, two_lines/0]).
%                                                  x
run_x() -> ok.
%                                                  * starred
run_star() -> ok.
%                                                            *  two
run_sp_star() -> ok.
% a   *b  *c    * d
many_stars() -> ok.
% 　  ﻿*x *
mixed_spaces() -> ok.
% only     
run_at_end() -> ok.
%* * *
markers_only() -> ok.
%% %% *  ** y
pct_then_star() -> ok.
% p 	 *q
vt_ff() -> ok.
% *    z
star_then_run() -> ok.
% a  *b
nel_in_run() -> ok.
% ** **   **
star_star_run() -> ok.
% first  
%  *second
-spec two_lines() -> ok.
% between   *x
two_lines() -> ok.
