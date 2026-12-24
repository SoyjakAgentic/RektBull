// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @dev Test-only (second Opus 5.5 audit of RektBullDexBudgets, December 2026). A coin that lies: once it has been sent
///      to `watched` (a user's hold), it reports `fake` as that address's balance. Used to show what stops a checker's
///      simulation signature (least out at the most there is) from ever filling for a coin the checks never looked at.
contract Audit2LyingCoin is ERC20 {
    address public watched;
    uint256 public fake;
    bool public lying;

    constructor() ERC20("Lying", "LIE") {}

    function mint(address to, uint256 a) external { _mint(to, a); }

    function setLie(address w, uint256 f) external {
        watched = w;
        fake = f;
    }

    function balanceOf(address a) public view override returns (uint256) {
        if (lying && a == watched) return fake;
        return super.balanceOf(a);
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (to == watched && watched != address(0)) lying = true;
    }
}

interface IAllowanceHolderA2 {
    function transferFrom(address token, address owner, address recipient, uint256 amount) external returns (bool);
}

/// @dev Test-only: a hostile Settler reached through 0x's real AllowanceHolder (which appends the taker to the calldata).
///      It pulls `pull` of `tokenIn` from the taker, then tries each probe (any call a real Settler's BASIC action, or a
///      Settler 0x's registry was made to name, could make), recording whether it went through, then pays `give` of
///      `tokenOut` (which it holds) to `to`. Nothing a probe does reverts the trade: the test reads what got through.
contract Audit2ProbeSettler {
    struct Probe {
        address target;
        uint256 value;
        bytes data;
    }

    address public immutable ALLOWANCE_HOLDER;
    bool[] private _results;
    bytes[] private _returns;

    constructor(address ah) payable {
        ALLOWANCE_HOLDER = ah;
    }

    receive() external payable {}

    function run(address tokenIn, uint256 pull, Probe[] calldata probes, address tokenOut, address to, uint256 give) external {
        require(msg.sender == ALLOWANCE_HOLDER, "not AllowanceHolder");
        address taker = address(bytes20(msg.data[msg.data.length - 20:]));
        if (pull > 0) IAllowanceHolderA2(ALLOWANCE_HOLDER).transferFrom(tokenIn, taker, address(this), pull);
        delete _results;
        delete _returns;
        for (uint256 i; i < probes.length; ++i) {
            (bool ok, bytes memory ret) = probes[i].target.call{value: probes[i].value}(probes[i].data);
            _results.push(ok);
            _returns.push(ret);
        }
        if (give > 0) IERC20(tokenOut).transfer(to, give);
    }

    function results() external view returns (bool[] memory, bytes[] memory) {
        return (_results, _returns);
    }
}
