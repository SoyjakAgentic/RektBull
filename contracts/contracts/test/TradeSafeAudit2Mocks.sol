// SPDX-License-Identifier: MIT
pragma solidity >=0.8.24 <0.9.0;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockERC20} from "./Mocks.sol";

/// @dev Test-only (second Opus audit of the Trade Router and the Safe Module, December 2026). A hostile venue: it takes
///      `pull` of `tokenIn` from its caller (the router, through the router's approval for the trade), makes each probe
///      call (any call a venue's arbitrary calldata could make), recording whether it went through without reverting the
///      trade, then mints `give` of `tokenOut` (a MockERC20) to `to`. Its address can also be named as a Safe's session key,
///      standing in for a stolen session key with EIP-7702 code that calls the module from inside a trade.
contract TS2ProbeVenue {
    struct Probe {
        address target;
        bytes data;
    }

    bool[] private _ok;
    bytes[] private _ret;

    function run(address tokenIn, uint256 pull, Probe[] calldata probes, address tokenOut, address to, uint256 give) external {
        if (pull > 0) IERC20(tokenIn).transferFrom(msg.sender, address(this), pull);
        delete _ok;
        delete _ret;
        for (uint256 i; i < probes.length; ++i) {
            (bool ok, bytes memory ret) = probes[i].target.call(probes[i].data);
            _ok.push(ok);
            _ret.push(ret);
        }
        if (give > 0) MockERC20(tokenOut).mint(to, give);
    }

    /// Calls `target` with `data` as this contract (the session key with code, outside a trade).
    function act(address target, bytes calldata data) external returns (bytes memory) {
        (bool ok, bytes memory ret) = target.call(data);
        if (!ok) {
            assembly { revert(add(ret, 32), mload(ret)) }
        }
        return ret;
    }

    function results() external view returns (bool[] memory, bytes[] memory) {
        return (_ok, _ret);
    }
}

/// @dev Test-only: a Safe stand-in that really makes the call a module asks for (CALL only), with one owner. Unlike
///      MockSafe (YieldMocks.sol), which only records the call, this one reaches the router, so reentrancy through the
///      module can be tried.
contract TS2ExecSafe {
    address public owner;
    mapping(address => bool) public moduleEnabled;

    constructor(address owner_) { owner = owner_; }

    function enableModule(address m) external { require(msg.sender == owner, "owner"); moduleEnabled[m] = true; }

    function isOwner(address a) external view returns (bool) { return a == owner; }

    /// The Safe's owners act: a call from the Safe.
    function ownerCall(address to, bytes calldata data) external returns (bytes memory) {
        require(msg.sender == owner, "owner");
        (bool ok, bytes memory r) = to.call(data);
        if (!ok) {
            assembly { revert(add(r, 32), mload(r)) }
        }
        return r;
    }

    function execTransactionFromModuleReturnData(address to, uint256 value, bytes memory data, uint8 operation)
        external
        returns (bool ok, bytes memory ret)
    {
        require(moduleEnabled[msg.sender], "GS104");
        require(operation == 0, "only CALL in this stand-in");
        (ok, ret) = to.call{value: value}(data);
    }
}
