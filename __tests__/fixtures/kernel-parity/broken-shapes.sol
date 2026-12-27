// Solidity a newer compiler takes and this grammar does not, and plain
// mistakes, each kept to its own declaration (kernel-error-trees.md,
// Solidity's table). The unclosed brackets come last.
pragma solidity ^0.8.24;

import "./Base.sol";
import {Helper} from ;
import * as Lib from "./Lib.sol";

/// A file-level event: newer than the grammar.
event FileEvent(address indexed who);
error FileError(uint code);

using {add, sub} for Amount global;
type Amount is uint256;

/// A free function whose call never closes.
function free(uint a) pure returns (uint) {
    return helper(a;
}

/// Storage the grammar does not know.
contract Transient layout at 0x10 {
    uint transient lock;
    uint public total;

    function enter() public {
        assembly {
            tstore(0, 1)
            let x := tload(
        }
        total += 1;
    }
}

contract Token is Base, IERC20, {
    event Moved(uint amount, );
    error Denied(address who;
    struct Pair { uint a uint b; }
    enum Phase { Open, , Closed }

    mapping(address => uint) balances;
    uint constant LIMIT = ;

    constructor(uint supply) Base(supply onlyOwner {
        balances[msg.sender] = supply;
    }

    /// Moves tokens.
    function transfer(address to, uint amount) public whenNotPaused( onlyOwner returns (bool) {
        emit Moved(amount;
        if (amount > LIMIT) revert Denied(to;
        balances[to] += amount;
        to.call{value: amount}(;
        new Pair(;
        (helper)(amount);
        return true;
    }

    function check(uint a) public view returns (uint, {
        require(a > 0, "positive");
        return this.total() + super.limit(;
    }

    modifier whenNotPaused( { _; }

    fallback() external payable { emit FileEvent(msg.sender }
    receive() external payable
}

library Math {
    function add(uint a, uint b) internal pure returns (uint) { return a + b }
    function sub(uint a, uint b) internal pure returns (uint) { unchecked { return a - b; }
}

interface IERC20 is {
    function transfer(address to, uint amount) external returns (bool)
    event Transfer(address indexed from, address indexed to, uint value);
}

contract Unclosed {
    function f() public {
        g(1, 2
