// SPDX-License-Identifier: MIT
// Made by scripts/medusa.mjs from test/YieldRouter.invariant.t.sol: don't edit (node scripts/medusa.mjs write).
pragma solidity 0.8.24;

import {YieldRouterInvariantTest} from "../../test/YieldRouter.invariant.t.sol";

/// YieldRouterInvariantTest for Medusa: the handler's steps, and each invariant as a property checked after every call.
contract YieldRouterMedusa is YieldRouterInvariantTest {
    constructor() {
        setUp();
    }

    function renew(uint256 a0) external {
        handler.renew(a0);
    }

    function setLimits(uint256 a0, uint256 a1, uint256 a2) external {
        handler.setLimits(a0, a1, a2);
    }

    function revoke(uint256 a0) external {
        handler.revoke(a0);
    }

    function setRate(uint256 a0, uint256 a1) external {
        handler.setRate(a0, a1);
    }

    function accrue(uint256 a0, uint256 a1) external {
        handler.accrue(a0, a1);
    }

    function wait(uint256 a0) external {
        handler.wait(a0);
    }

    function deposit(uint256 a0, uint256 a1, uint256 a2) external {
        handler.deposit(a0, a1, a2);
    }

    function move(uint256 a0, uint256 a1, uint256 a2) external {
        handler.move(a0, a1, a2);
    }

    function withdraw(uint256 a0, uint256 a1, uint256 a2) external {
        handler.withdraw(a0, a1, a2);
    }

    function property_routerHoldsNothing() external returns (bool) {
        try this.invariant_routerHoldsNothing() {
            return true;
        } catch {
            return false;
        }
    }

    function property_feeAtMostTenthPercent() external returns (bool) {
        try this.invariant_feeAtMostTenthPercent() {
            return true;
        } catch {
            return false;
        }
    }

    function property_noValueLost() external returns (bool) {
        try this.invariant_noValueLost() {
            return true;
        } catch {
            return false;
        }
    }

    function property_onlyBetterMoves() external returns (bool) {
        try this.invariant_onlyBetterMoves() {
            return true;
        } catch {
            return false;
        }
    }

    function property_onlyBestDeposits() external returns (bool) {
        try this.invariant_onlyBestDeposits() {
            return true;
        } catch {
            return false;
        }
    }

    function property_eachUnitPaysOncePerPeriod() external returns (bool) {
        try this.invariant_eachUnitPaysOncePerPeriod() {
            return true;
        } catch {
            return false;
        }
    }

    function property_creditOnlyFromPaidMoney() external returns (bool) {
        try this.invariant_creditOnlyFromPaidMoney() {
            return true;
        } catch {
            return false;
        }
    }

    function property_minInterval() external returns (bool) {
        try this.invariant_minInterval() {
            return true;
        } catch {
            return false;
        }
    }

    function property_withdrawAlwaysWorks() external returns (bool) {
        try this.invariant_withdrawAlwaysWorks() {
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
