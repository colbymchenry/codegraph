// SPDX-License-Identifier: MIT
// Kernel↔wasm parity torture fixture for the Solidity walker
// (codegraph-kernel/src/solidity.rs). Every shape here is parse-clean on the
// 2024 grammar; see docs/design/solidity-kernel-port-checklist.md.
pragma solidity ^0.8.20;
pragma abicoder v2;

import "./Ownable.sol";
import {IERC20, SafeMath as SM} from '../token/IERC20.sol';
import * as Lib from "./Lib.sol";
import "./Other.sol" as Other;
import ' ./spaced.sol ';

/// The cap.
uint256 constant MAX_SUPPLY = 1_000_000 ether;
// A twin: the bare-identifier value mints a second constant node.
uint256 constant ALIAS_SUPPLY = MAX_SUPPLY;
uint256 constant DERIVED = MAX_SUPPLY / 2 + ALIAS_SUPPLY;
bytes32 constant ROLE_HASH = keccak256("ROLE"); // its call is never walked

/// Raised at file level.
error FileLevelError(uint256 code, string reason);

/** A free price. */
type Price is uint128;

/// A top-level struct.
struct TopPair {
    /// first
    uint256 a;
    address b; // trailing
    Price c;
}

enum TopColor { Red, /* mid */ Green, Blue }

/// @notice free function
/// @dev two lines
function freeAdd(Price a, Price b) pure returns (Price) {
    return Price.wrap(Price.unwrap(a) + Price.unwrap(b));
}

function freeNoReturns(uint256 x) view {
    helper(x);
}

/**
 * @title Token
 * @dev a token — é😀 unicode in a docstring
 */
abstract contract Token is Ownable, IERC20, Base.Nested, Pausable(true, makeArg()) {
    using SafeMath for uint256;
    using Lib for *;

    type Shares is uint256;

    /// the total
    uint256 public totalSupply = computeSupply();
    mapping(address => uint256) private balances;
    mapping(address => mapping(uint256 => bool)) internal nested;
    address immutable owner2;
    uint256 constant LIMIT = 5;
    string public constant NAME = "Token é😀";
    address public override owner;
    uint256 private immutable _cap = cap(1);
    uint256[] public list;
    function (uint256) external returns (uint256) callback;
    function(uint256) internal pure returns (uint256) stored;

    struct Holder {
        address who;
        /** amount held */
        uint256 amount;
    }

    enum Status { Active, Paused, Closed }

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Anon(uint256 a) anonymous;
    event VeryLongEventNameForTheSignatureCut(address indexed firstParticipantAddress, address indexed secondParticipantAddress, uint256 firstAmountValue, /* é😀 */ uint256 secondAmountValue, bytes32 indexed someHash);
    error Unauthorized(address caller);
    error Empty();

    /// gate
    modifier onlyAdmin(address a) {
        require(msg.sender == a, "no");
        _checkRole(a);
        _;
    }

    modifier noArgs {
        _;
    }

    modifier virtualMod() virtual;

    constructor(string memory name_) ERC20(name_, "TOK") Ownable(msg.sender) payable {
        owner2 = msg.sender;
        Lib.init();
    }

    fallback() external payable {
        emit Transfer(address(0), msg.sender, msg.value);
    }

    receive() external payable {}

    /// transfer docs
    /// second line
    function transfer(address to, uint256 amount) public virtual override onlyOwner onlyAdmin(getAdmin()) Base.mod returns (bool) {
        balances[msg.sender] = balances[msg.sender].sub(amount);
        balances[to] += amount;
        emit Transfer(msg.sender, to, amount);
        emit IERC20.Approval(msg.sender, to, amount);
        emit /*c*/ Transfer(msg.sender, to, 0);
        if (amount == 0) revert Unauthorized(msg.sender);
        if (amount == 1) revert("bad");
        if (amount == 2) revert();
        if (amount == 3) revert(reason());
        if (amount == 4) revert Lib.LibError();
        if (amount == 5) revert /*d*/ Empty();
        Holder memory h = Holder(msg.sender, amount);
        Holder memory h2 = Holder({who: msg.sender, amount: amount});
        Token t = new Token("x");
        uint[] memory arr = new uint[](3);
        Lib.Thing th = new Lib.Thing();
        this.helper();
        super.transfer(to, amount);
        self.go();
        cls.go();
        t.helper{value: 1}();
        new Token{salt: bytes32(0)}("y");
        IERC20(to).transfer(msg.sender, 1);
        abi.encode(1).length;
        (bool ok, ) = to.call{value: 1, gas: 2}("");
        "abc".toSlice();
        string.concat("a", "b");
        bytes.concat(bytes("x"));
        payable(msg.sender).transfer(1);
        a.b.c();
        arr[0].push(1);
        x.y().z();
        (helperFn)(1);
        g({a: 1, b: 2});
        uint256 m = amount > 1 ? max(amount, 1) : min(amount, 2);
        delete balances[to];
        string memory s = "é😀"; doIt(s); doIt2(s);
        unchecked { amount = amount - sub(1); }
        for (uint256 i = 0; i < count(); i++) { step(i); }
        while (cond()) { break; }
        do { tick(); } while (false);
        try this.helper() returns (uint256 x2, uint256 y) { use(x2, y); } catch Error(string memory r) { freeAdd(r); } catch (bytes memory) { fail(); }
        assembly {
            let z := add(1, mload(0x40))
            sstore(0, z)
        }
        return ok;
    }

    function helper() external view returns (uint256 a, uint256 b) {
        a = 1;
        b = a;
    }

    function internalOne() internal pure {}
    function privateOne() private {}
    function noVis() {}
    function j() view public returns (uint256[] memory, string memory) {}
    function overrides() public pure override(A, B) returns (uint256) {}
    function abstractOne(uint256 x) external virtual returns (uint256);
    function
        multiLine(
            uint256 a, // first
            /* second */ uint256 b
        )
        external
        pure
        returns (
            uint256
        )
    {
        return a + b;
    }
}

interface IThing is IBase, Other.IOther {
    struct IS { uint256 v; }
    enum IE { X }
    event Done();
    error Failed(uint256 code);
    function doIt(uint256 x) external returns (uint256);
    function view1() external view;
    modifier im();
}

library MathLib {
    using MathLib for uint256;
    event LibEv(uint256 a);
    struct S { uint256 v; }
    enum E { A, B }
    function add(uint256 a, uint256 b) internal pure returns (uint256) { return a + b; }
    function chain(uint256 a) internal pure returns (uint256) { return a.add(1).add(2); }
    modifier lm { _; }
}

contract Empty {}

contract Old {
    function Old() public {}
}

contract Child is Token("x"), MathLib {
    constructor() Token("child") {}
    function transfer(address to, uint256 amount) public override returns (bool) {
        return super.transfer(to, amount);
    }
}

// verify round 2: doc comments that begin or end with JavaScript-only (U+FEFF) and
// Rust-only (U+0085) whitespace, and call-option chains whose instantiation
// name is found after a '.', a '::' or before a '<' deep inside the text.
contract DocSpaces {
    /// a
    function nelEnd() public {}
    /// b﻿
    function bomEnd() public {}
    //* c
    function nelStar() public {}
    //﻿d
    function bomStart() public {}
    /**﻿* e */
    function bomBlock() public {}
    /**
* f
     */
    function nelBlock() public {}
    ///  g　
    uint256 public nbsp;
    /// h * i
    uint256 public lineSep;
    ﻿/// j
    function bomBeforeComment() public {}
    function callOptions(address a) public {
        x = f{value: a.b}{value: a.b}{value: a.b};
        g(f{value: c.d}{gas: e.f}{value: 1});
        f{value: /* x::y */ 1}{gas: 2}();
        f{value: x < y ? p.q : 2}{gas: 3};
        f{value: bytes("a.b").length}{gas: 1};

        new Lib.Thing{salt: s.t}();
        payable(a).call{value: msg.value, gas: gasleft()}("");
    }
}
