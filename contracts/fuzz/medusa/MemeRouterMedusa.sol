// SPDX-License-Identifier: MIT
// Made by scripts/medusa.mjs from test/MemeRouter.invariant.t.sol: don't edit (node scripts/medusa.mjs write).
pragma solidity 0.8.24;

import {MemeRouterInvariantTest} from "../../test/MemeRouter.invariant.t.sol";

/// MemeRouterInvariantTest for Medusa: the handler's steps, and each invariant as a property checked after every call.
contract MemeRouterMedusa is MemeRouterInvariantTest {
    constructor() {
        setUp();
    }

    function place(uint256 a0, bool a1, uint256 a2, uint256 a3) external {
        handler.place(a0, a1, a2, a3);
    }

    function fill(uint256 a0, uint256 a1, uint256 a2, bool a3) external {
        handler.fill(a0, a1, a2, a3);
    }

    function cancel(uint256 a0, bool a1) external {
        handler.cancel(a0, a1);
    }

    function attackerFill(uint256 a0) external {
        handler.attackerFill(a0);
    }

    function forgedFill(uint256 a0, bool a1) external {
        handler.forgedFill(a0, a1);
    }

    function property_routerHoldsNothing() external returns (bool) {
        try this.invariant_routerHoldsNothing() {
            return true;
        } catch {
            return false;
        }
    }

    function property_neverOverfilled() external returns (bool) {
        try this.invariant_neverOverfilled() {
            return true;
        } catch {
            return false;
        }
    }

    function property_usersGetTheirPrice() external returns (bool) {
        try this.invariant_usersGetTheirPrice() {
            return true;
        } catch {
            return false;
        }
    }

    function property_neverSoldMoreThanSigned() external returns (bool) {
        try this.invariant_neverSoldMoreThanSigned() {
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

    function property_noUnauthorizedFill() external returns (bool) {
        try this.invariant_noUnauthorizedFill() {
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
