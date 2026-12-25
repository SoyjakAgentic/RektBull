// SPDX-License-Identifier: MIT
// Made by scripts/medusa.mjs from test/DexBudgets.invariant.t.sol: don't edit (node scripts/medusa.mjs write).
pragma solidity 0.8.39;

import {DexBudgetsInvariantTest} from "../../test/DexBudgets.invariant.t.sol";

/// DexBudgetsInvariantTest for Medusa: the handler's steps, and each invariant as a property checked after every call.
contract DexBudgetsMedusa is DexBudgetsInvariantTest {
    constructor() {
        setUp();
    }

    function open(uint256 a0, uint256 a1, uint256 a2, uint256 a3, uint256 a4, uint256 a5) external {
        handler.open(a0, a1, a2, a3, a4, a5);
    }

    function buy(uint256 a0, uint256 a1, uint256 a2, uint256 a3) external {
        handler.buy(a0, a1, a2, a3);
    }

    function buyAgain(uint256 a0, uint256 a1, uint256 a2) external {
        handler.buyAgain(a0, a1, a2);
    }

    function buySmall(uint256 a0, uint256 a1) external {
        handler.buySmall(a0, a1);
    }

    function sell(uint256 a0, uint256 a1, uint256 a2, uint256 a3) external {
        handler.sell(a0, a1, a2, a3);
    }

    function movePrice(uint256 a0, bool a1, uint256 a2) external {
        handler.movePrice(a0, a1, a2);
    }

    function attackerTrade(uint256 a0, uint256 a1, uint256 a2, uint256 a3) external {
        handler.attackerTrade(a0, a1, a2, a3);
    }

    function replay() external {
        handler.replay();
    }

    function withdraw(uint256 a0, uint256 a1, bool a2, uint256 a3) external {
        handler.withdraw(a0, a1, a2, a3);
    }

    function endPosition(uint256 a0, uint256 a1) external {
        handler.endPosition(a0, a1);
    }

    function cancel(uint256 a0) external {
        handler.cancel(a0);
    }

    function wait(uint256 a0) external {
        handler.wait(a0);
    }

    function waitDays(uint256 a0) external {
        handler.waitDays(a0);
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

    function property_noBuyAfterEnd() external returns (bool) {
        try this.invariant_noBuyAfterEnd() {
            return true;
        } catch {
            return false;
        }
    }

    function property_noSaleAfterWindow() external returns (bool) {
        try this.invariant_noSaleAfterWindow() {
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

    function property_ownerNeverBlocked() external returns (bool) {
        try this.invariant_ownerNeverBlocked() {
            return true;
        } catch {
            return false;
        }
    }

    function property_coinsOnlyToHolds() external returns (bool) {
        try this.invariant_coinsOnlyToHolds() {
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
