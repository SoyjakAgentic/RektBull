// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @dev Test-only (Opus audit of RektBullDexBudgets, 3 December 2026). Sends its value to `to` without calling it:
///      SELFDESTRUCT in the constructor still moves the balance after Cancun (EIP-6780), so anyone can push native coin
///      past a contract's receive() check.
contract OpusForceFeed {
    constructor(address payable to) payable {
        selfdestruct(to);
    }
}
