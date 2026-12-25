// SPDX-License-Identifier: MIT
// Made by scripts/medusa.mjs from test/TradeRouter.invariant.t.sol: don't edit (node scripts/medusa.mjs write).
pragma solidity 0.8.24;

import {TradeRouterInvariantTest} from "../../test/TradeRouter.invariant.t.sol";

/// TradeRouterInvariantTest for Medusa: the handler's steps, and each invariant as a property checked after every call.
contract TradeRouterMedusa is TradeRouterInvariantTest {
    constructor() {
        setUp();
    }

    function setLimits(uint256 a0, uint128 a1, uint128 a2, uint32 a3) external {
        handler.setLimits(a0, a1, a2, a3);
    }

    function revoke(uint256 a0) external {
        handler.revoke(a0);
    }

    function movePrice(bool a0, uint256 a1, uint256 a2) external {
        handler.movePrice(a0, a1, a2);
    }

    function wait(uint256 a0) external {
        handler.wait(a0);
    }

    function swap(uint256 a0, bool a1, uint256 a2, uint256 a3, bool a4) external {
        handler.swap(a0, a1, a2, a3, a4);
    }

    function attackerSwap(uint256 a0) external {
        handler.attackerSwap(a0);
    }

    function property_routerHoldsNothing() external returns (bool) {
        try this.invariant_routerHoldsNothing() {
            return true;
        } catch {
            return false;
        }
    }

    function property_usersGetTheOraclePrice() external returns (bool) {
        try this.invariant_usersGetTheOraclePrice() {
            return true;
        } catch {
            return false;
        }
    }

    function property_withinPeriodLimit() external returns (bool) {
        try this.invariant_withinPeriodLimit() {
            return true;
        } catch {
            return false;
        }
    }

    function property_feeAtMostOnePercent() external returns (bool) {
        try this.invariant_feeAtMostOnePercent() {
            return true;
        } catch {
            return false;
        }
    }

    function property_noUnauthorizedTrade() external returns (bool) {
        try this.invariant_noUnauthorizedTrade() {
            return true;
        } catch {
            return false;
        }
    }

    function property_bystanderUntouched() external returns (bool) {
        try this.invariant_bystanderUntouched() {
            return true;
        } catch {
            return false;
        }
    }
}
