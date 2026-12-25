// SPDX-License-Identifier: MIT
// Made by scripts/medusa.mjs from test/MemeBudgets.invariant.t.sol: don't edit (node scripts/medusa.mjs write).
pragma solidity 0.8.24;

import {MemeBudgetsInvariantTest} from "../../test/MemeBudgets.invariant.t.sol";

/// MemeBudgetsInvariantTest for Medusa: the handler's steps, and each invariant as a property checked after every call.
contract MemeBudgetsMedusa is MemeBudgetsInvariantTest {
    constructor() {
        setUp();
    }

    function open(uint256 a0, uint256 a1, uint256 a2, uint256 a3) external {
        handler.open(a0, a1, a2, a3);
    }

    function buy(uint256 a0, uint256 a1, uint256 a2) external {
        handler.buy(a0, a1, a2);
    }

    function sell(uint256 a0, uint256 a1, uint256 a2, uint256 a3) external {
        handler.sell(a0, a1, a2, a3);
    }

    function attackerBuy(uint256 a0, uint256 a1, uint256 a2) external {
        handler.attackerBuy(a0, a1, a2);
    }

    function attackerSell(uint256 a0, uint256 a1) external {
        handler.attackerSell(a0, a1);
    }

    function withdraw(uint256 a0, uint256 a1, bool a2, uint256 a3) external {
        handler.withdraw(a0, a1, a2, a3);
    }

    function cancel(uint256 a0) external {
        handler.cancel(a0);
    }

    function wait(uint256 a0) external {
        handler.wait(a0);
    }

    function property_holdsNothing() external returns (bool) {
        try this.invariant_holdsNothing() {
            return true;
        } catch {
            return false;
        }
    }

    function property_neverOverTotal() external returns (bool) {
        try this.invariant_neverOverTotal() {
            return true;
        } catch {
            return false;
        }
    }

    function property_periodHeld() external returns (bool) {
        try this.invariant_periodHeld() {
            return true;
        } catch {
            return false;
        }
    }

    function property_neverBelowFloor() external returns (bool) {
        try this.invariant_neverBelowFloor() {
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
