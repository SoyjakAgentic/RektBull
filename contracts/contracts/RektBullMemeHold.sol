// SPDX-License-Identifier: MIT
// Built with each budgets contract that creates holds: RektBullMemeBudgets (0.8.24) and RektBullDexBudgets (0.8.39).
pragma solidity >=0.8.24 <0.9.0;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";

/**
 * @title RektBull Meme Hold
 * @notice Where a budget's coins are kept for one user: the EVM twin of the Solana order program's hold
 *         (docs/BUDGET_ORDERS.md). Each user's hold is a clone of this contract at an address derived from
 *         their own address (CREATE2, by the budgets contract that holds its coins: RektBullMemeBudgets for launchpad
 *         budgets, RektBullDexBudgets for DEX-pool budgets, each with an implementation of its own and named here as
 *         BUDGETS), with that address written into the clone's code: nobody can change whose hold it is.
 *
 *         It does one thing, send a token, and only:
 *           - for its owner, to its owner: at any time, whatever its budgets contract says or does, so the owner's
 *             coins can always come out, even if the budget contract stopped working;
 *           - for its budgets contract, to the owner or to that contract itself, which sells only by the
 *             position's exit rule (never below its floor) and pays the proceeds to the owner in the same call.
 *         It never approves anyone, holds no native coin (it can't receive any), and has no admin.
 */
contract RektBullMemeHold {
    using SafeERC20 for IERC20;

    /// @notice The budget contract that created this implementation, and so every clone of it.
    address public immutable BUDGETS;
    address private immutable SELF;

    error NotAllowed();

    constructor() {
        BUDGETS = msg.sender;
        SELF = address(this);
    }

    /// @notice Whose hold this is: the address written into this clone's code when it was created.
    function owner() public view returns (address) {
        if (address(this) == SELF) revert NotAllowed(); // the implementation itself belongs to nobody
        return address(bytes20(Clones.fetchCloneArgs(address(this))));
    }

    /// @notice Sends `amount` of `token` from the hold: by its owner to themselves, or by the budget contract to the
    ///         owner or to itself (for a sale by the exit rule).
    function send(address token, address to, uint256 amount) external {
        address o = owner();
        if (msg.sender == o) {
            if (to != o) revert NotAllowed();
        } else if (msg.sender == BUDGETS) {
            if (to != o && to != BUDGETS) revert NotAllowed();
        } else {
            revert NotAllowed();
        }
        IERC20(token).safeTransfer(to, amount);
    }
}
