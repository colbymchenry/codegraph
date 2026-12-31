%% Docstrings whose comments hold U+0085 (NEL) or U+FEFF: JS trim() and
%% \s strip U+FEFF and keep U+0085, the reverse of Rust (checklist Q11).
-module(torture_ws).
-export([f/0, g/0]).
%﻿lead feff
f() -> ok.
%% trailing nel
g() -> ok.
%% ab
%
h() -> ok.
% tail﻿
%% nbsp lead
i() -> ok.
% one %% two   * star --dash #hash // slashes
j() -> ok.
% cr%%after cr# hash﻿* feff star
k() -> ok.
%%% nel then percent
%%%﻿﻿two feffs
-spec l() -> ok.
l() -> ok.
%﻿
-record(r_ws, {a}).
% rec
-record(r_ws2, {a}).
% only feff below
%﻿
m() -> ok.
%　ideographic　
% 
n() -> ok.
