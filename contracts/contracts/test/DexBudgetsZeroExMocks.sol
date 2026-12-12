// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IAllowanceHolderM {
    function transferFrom(address token, address owner, address recipient, uint256 amount) external returns (bool);
}

/// @dev A stand-in for 0x's Settler registry: names whatever Settler the test sets, or reverts (paused).
contract MockSettlerRegistry {
    address public settler;
    bool public paused;

    function set(address s, bool p) external {
        settler = s;
        paused = p;
    }

    function ownerOf(uint256 feature) external view returns (address) {
        require(feature == 2, "feature");
        require(!paused, "paused");
        return settler;
    }
}

/// @dev A stand-in for a Settler reached through the real AllowanceHolder (which appends the taker to the calldata): it
///      pulls `pull` of `tokenIn` from the taker through AllowanceHolder, then pays `give` of `tokenOut` (which it holds)
///      to `to`. A test makes it honest or not.
contract MockSettler {
    address public immutable ALLOWANCE_HOLDER;

    constructor(address ah) {
        ALLOWANCE_HOLDER = ah;
    }

    function run(address tokenIn, uint256 pull, address tokenOut, address to, uint256 give) external {
        require(msg.sender == ALLOWANCE_HOLDER, "not AllowanceHolder");
        address taker = address(bytes20(msg.data[msg.data.length - 20:]));
        IAllowanceHolderM(ALLOWANCE_HOLDER).transferFrom(tokenIn, taker, address(this), pull);
        if (give > 0) IERC20(tokenOut).transfer(to, give);
    }
}
