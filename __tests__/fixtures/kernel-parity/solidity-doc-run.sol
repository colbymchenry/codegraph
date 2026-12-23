// Comment runs before declarations, read by the walk that carries each run
// through its parent's child scan (verification round 3, finding 1).
// The file-level run ends at the pragma, so it documents nothing.
pragma solidity ^0.8.0;

// A file-level run of line comments
/// mixed with doc comments
/* and a block comment */
function freeFn() pure returns (uint) { return 1; }

/** A run cut by a declaration */
uint constant ONE = 1;
// belongs to TWO only
uint constant TWO = 2;

/// User type docs
type Amount is uint256;

/// first run, cut by the import
import "./Other.sol";
/// docs after an import
function afterImport() pure {}

contract Runs {
    // A member run
    /// over three
    /* comments */
    uint public total;

    event Moved(uint amount); // trails the event, documents count
    uint count;

    /* a block before a struct */
    struct Pair {
        // first member
        uint a;
        /// second member
        /// on two lines
        uint b;
        uint undocumented;
    }

    enum Mode { On, /* inside the enum */ Off }

    /// modifier docs
    modifier guarded() { _; }

    /// constructor docs
    constructor() {}

    // fallback docs
    fallback() external {}

    /// receive docs
    receive() external payable {}

    function noDocs() public {}
    // a comment inside the run's parent, after the last member
    /// documents nothing that follows
}

/// interface docs are dropped, members keep theirs
interface IRuns {
    /// interface member
    function f() external;
}

library L {
    // library member, after a long run
    // 01
    // 02
    // 03
    // 04
    // 05
    // 06
    // 07
    // 08
    // 09
    // 10
    // 11
    // 12
    // 13
    // 14
    // 15
    // 16
    // 17
    // 18
    // 19
    // 20
    // 21
    // 22
    // 23
    // 24
    // 25
    // 26
    // 27
    // 28
    // 29
    // 30
    // 31
    // 32
    // 33
    // 34
    // 35
    // 36
    // 37
    // 38
    // 39
    // 40
    function g() internal pure returns (uint) {
        // comments in a body are no docstring
        return 2;
    }
}
// the file's trailing run documents nothing
