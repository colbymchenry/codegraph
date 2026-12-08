// Characters outside ASCII in a broken file: in comments, strings and
// docstrings, where the grammar takes them, and in names, where it does
// not (Solidity names are ASCII). Positions are UTF-16 columns.
pragma solidity ^0.8.0;

/// Café ☕ — a docstring 😀 with wide characters
contract Café {
    /// Größe in 漢字
    uint public größe;

    event Notiz(string text😀);

    function zählen(uint a) public returns (uint) {
        emit Notiz("über 😀 alles");
        return a + 1;
    }
}

contract Wide {
    string public greeting = unicode"héllo 😀";

    /// U+FEFF and U+0085 between tokens and in a parenthesized callee
    function f() public {
        (﻿helper)(1);
        (helper)(2);
        a﻿.b();
        a.c();
        g("😀", 漢);
    }

    function h() public pure returns (uint) {
        return k(1 😀;
    }
}
