// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {Test} from "forge-std/Test.sol";
import {RektBullSafeModule} from "../contracts/RektBullSafeModule.sol";
import {RektBullTradeRouter} from "../contracts/RektBullTradeRouter.sol";

/// A stand-in Safe that records the whole of every call the module makes it make (the fuzzers' MockSafe keeps only
/// the selector), and has one owner.
contract HalmosSafe {
    address public owner;
    address public lastTo;
    uint256 public lastValue;
    bytes32 public lastData;
    uint8 public lastOperation;
    uint256 public calls;

    address public immutable module;

    constructor(address owner_, address module_) { owner = owner_; module = module_; }

    function isOwner(address a) external view returns (bool) { return a == owner; }

    /// The Safe's owners act: calls the module from the Safe (its setSession or revoke). Only the module it was made
    /// for, so the stand-in makes no call to an address its caller picks.
    function ownerCall(bytes calldata data) external returns (bool ok) {
        (ok,) = module.call(data);
    }

    function execTransactionFromModuleReturnData(address to, uint256 value, bytes memory data, uint8 operation)
        external
        returns (bool, bytes memory)
    {
        lastTo = to;
        lastValue = value;
        lastData = keccak256(data);
        lastOperation = operation;
        calls++;
        return (true, abi.encode(uint256(1)));
    }
}

/**
 * Halmos (a16z's symbolic checker) on the Safe Module's guarantee G8 (docs/AUDIT_BRIEF.md): each check_ holds for every
 * value of its arguments. Only the Safe's named session key, before its expiry (at most 30 days) and unless it has
 * retired, can make the Safe call exactly `router.swap(p)`, with value 0 and operation CALL; only the Safe itself sets
 * its session; any one owner, the Safe, or the key ends it. Halmos counts a reverting path as passing, so each check
 * asserts what holds after a call that went through, or makes the call that must fail with a low-level call and asserts
 * it failed. (The router is only an address here: the module never calls it itself, the Safe does.)
 */
contract SafeModuleHalmos is Test {
    RektBullSafeModule module;
    HalmosSafe safe;
    HalmosSafe other;
    address router = address(0x7007);
    address owner = address(0xA11CE);
    address key = address(0x5E55);
    uint64 until;

    function setUp() public {
        module = new RektBullSafeModule(RektBullTradeRouter(router));
        safe = new HalmosSafe(owner, address(module));
        other = new HalmosSafe(address(0xB0B), address(module));
        until = uint64(block.timestamp + 10 days);
        safe.ownerCall(abi.encodeCall(RektBullSafeModule.setSession, (key, until)));
        other.ownerCall(abi.encodeCall(RektBullSafeModule.setSession, (key, until)));
    }

    function _params(address tokenIn, address tokenOut, uint256 amountIn, uint256 minOut, address venue, address spender, bytes memory data, uint256 deadline)
        internal
        pure
        returns (RektBullTradeRouter.SwapParams memory)
    {
        return RektBullTradeRouter.SwapParams({
            tokenIn: tokenIn, tokenOut: tokenOut, amountIn: amountIn, minAmountOut: minOut, venue: venue, spender: spender,
            venueCalldata: data, deadline: deadline
        });
    }

    /// A swap goes through only for the Safe's own session key, before its expiry, and makes the Safe make exactly one
    /// call: the router's swap with these parameters, value 0, operation CALL (never a delegatecall).
    function check_onlyTheKeyAndOnlyTheSwap(
        address caller, uint32 dt, address tokenIn, address tokenOut, uint256 amountIn, uint256 minOut, address venue,
        address spender, bytes calldata data, uint256 deadline
    ) public {
        vm.warp(block.timestamp + dt);
        RektBullTradeRouter.SwapParams memory p = _params(tokenIn, tokenOut, amountIn, minOut, venue, spender, data, deadline);
        uint256 before = safe.calls();
        vm.prank(caller);
        module.swap(address(safe), p);
        assert(caller == key);
        assert(block.timestamp <= until);
        assert(!module.retired(key));
        assert(safe.calls() == before + 1);
        assert(safe.lastTo() == router);
        assert(safe.lastValue() == 0);
        assert(safe.lastOperation() == 0);
        assert(safe.lastData() == keccak256(abi.encodeCall(RektBullTradeRouter.swap, (p))));
    }

    /// Past the session's end, nobody trades, the key included.
    function check_noSwapAfterTheEnd(address caller, uint32 dt, uint256 amountIn) public {
        vm.assume(uint256(dt) > until - block.timestamp);
        vm.warp(block.timestamp + dt);
        RektBullTradeRouter.SwapParams memory p = _params(address(1), address(2), amountIn, 0, address(3), address(3), "", 0);
        vm.prank(caller);
        (bool ok,) = address(module).call(abi.encodeCall(RektBullSafeModule.swap, (address(safe), p)));
        assert(!ok);
    }

    /// A session is set only for the caller's own address (the Safe itself), within the module's bounds; no call
    /// changes another Safe's session.
    function check_onlyTheSafeSetsItsSession(address caller, address newKey, uint64 newUntil) public {
        vm.assume(caller != address(other));
        vm.prank(caller);
        module.setSession(newKey, newUntil);
        (address k, uint64 v) = module.sessions(caller);
        assert(k == newKey && v == newUntil);
        assert(newKey != address(0) && !module.retired(newKey));
        assert(newUntil > block.timestamp && newUntil <= block.timestamp + 30 days);
        (address ok_, uint64 ov) = module.sessions(address(other));
        assert(ok_ == key && ov == until);
    }

    /// setSession, revoke, revokeFor and renounce take exact calldata: a call forwarded by a Safe's fallback handler
    /// (with its 20 extra bytes) or any other extra bytes is refused (second AI audit L-2, re-review N-1).
    function check_exactCalldataOnly(bytes calldata extra, uint8 which) public {
        vm.assume(extra.length > 0);
        bytes memory base;
        address caller = address(safe);
        if (which % 4 == 0) base = abi.encodeCall(RektBullSafeModule.setSession, (address(0xC0FFEE), uint64(block.timestamp + 1 days)));
        else if (which % 4 == 1) base = abi.encodeCall(RektBullSafeModule.revoke, ());
        else if (which % 4 == 2) { base = abi.encodeCall(RektBullSafeModule.revokeFor, (address(safe))); caller = owner; }
        else { base = abi.encodeCall(RektBullSafeModule.renounce, (address(safe))); caller = key; }
        vm.prank(caller);
        (bool ok,) = address(module).call(bytes.concat(base, extra));
        assert(!ok);
        (address k,) = module.sessions(address(safe));
        assert(k == key);
    }

    /// Only an owner of the Safe ends its session with revokeFor; only its key with renounce. Either way only that
    /// Safe's session ends.
    function check_whoCanEndASession(address caller, bool viaRenounce) public {
        vm.prank(caller);
        if (viaRenounce) module.renounce(address(safe));
        else module.revokeFor(address(safe));
        assert(viaRenounce ? caller == key : caller == owner);
        (address k,) = module.sessions(address(safe));
        assert(k == address(0));
        (address ok_,) = module.sessions(address(other));
        assert(ok_ == key);
    }

    /// Once the Safe revokes, or the key retires, no swap goes through for anyone, at any time.
    function check_stoppedStaysStopped(bool retire, address caller, uint32 dt, uint256 amountIn) public {
        if (retire) {
            vm.prank(key);
            module.retire();
        } else {
            safe.ownerCall(abi.encodeCall(RektBullSafeModule.revoke, ()));
        }
        vm.warp(block.timestamp + dt);
        RektBullTradeRouter.SwapParams memory p = _params(address(1), address(2), amountIn, 0, address(3), address(3), "", 0);
        vm.prank(caller);
        (bool ok,) = address(module).call(abi.encodeCall(RektBullSafeModule.swap, (address(safe), p)));
        assert(!ok);
    }

    /// A retired key can't be named again, even by a setSession the Safe signed before it retired (re-review, N-2).
    function check_aRetiredKeyIsNeverNamed(uint64 newUntil) public {
        vm.prank(key);
        module.retire();
        vm.prank(address(safe));
        (bool ok,) = address(module).call(abi.encodeCall(RektBullSafeModule.setSession, (key, newUntil)));
        assert(!ok);
    }
}
