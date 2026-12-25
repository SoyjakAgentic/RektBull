// SPDX-License-Identifier: MIT
// Made by scripts/medusa.mjs from test/SafeModule.invariant.t.sol: don't edit (node scripts/medusa.mjs write).
pragma solidity 0.8.24;

import {SafeModuleInvariantTest} from "../../test/SafeModule.invariant.t.sol";

/// SafeModuleInvariantTest for Medusa: the handler's steps, and each invariant as a property checked after every call.
contract SafeModuleMedusa is SafeModuleInvariantTest {
    constructor() {
        setUp();
    }

    function setSession(uint256 a0, bool a1, uint256 a2) external {
        handler.setSession(a0, a1, a2);
    }

    function revoke(uint256 a0) external {
        handler.revoke(a0);
    }

    function toggleModule(uint256 a0, bool a1) external {
        handler.toggleModule(a0, a1);
    }

    function wait(uint256 a0) external {
        handler.wait(a0);
    }

    function swap(uint256 a0, uint256 a1, uint256 a2) external {
        handler.swap(a0, a1, a2);
    }

    function property_onlySessionKey() external returns (bool) {
        try this.invariant_onlySessionKey() {
            return true;
        } catch {
            return false;
        }
    }

    function property_onlyRouterSwap() external returns (bool) {
        try this.invariant_onlyRouterSwap() {
            return true;
        } catch {
            return false;
        }
    }

    function property_sessionAtMost30Days() external returns (bool) {
        try this.invariant_sessionAtMost30Days() {
            return true;
        } catch {
            return false;
        }
    }
}
