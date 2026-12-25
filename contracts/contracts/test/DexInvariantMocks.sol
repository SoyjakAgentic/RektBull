// SPDX-License-Identifier: MIT
// Built with the test that uses it: DEX Budgets' invariant suite, at DEX Budgets' compiler (0.8.39), and alone at 0.8.24.
pragma solidity >=0.8.24 <0.9.0;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// Test-only wrapped native coin (WETH9's deposit and withdraw), for DEX Budgets' invariant suite.
contract DexInvWrapped is ERC20 {
    constructor() ERC20("Wrapped Native", "WNAT") {}
    function deposit() external payable { _mint(msg.sender, msg.value); }
    function withdraw(uint256 amount) external {
        _burn(msg.sender, amount);
        (bool ok,) = msg.sender.call{value: amount}("");
        require(ok, "withdraw");
    }
}

/// Test-only coin anyone can mint.
contract DexInvCoin is ERC20 {
    constructor() ERC20("Coin", "COIN") {}
    function mint(address to, uint256 a) external { _mint(to, a); }
}

/// Test-only Uniswap v2-style pair (constant product, `feeBps` on the input) and its factory.
contract DexInvPair {
    address public token0;
    address public token1;
    uint112 private r0;
    uint112 private r1;
    uint256 public immutable feeBps;

    constructor(address a, address b, uint256 fee) {
        (token0, token1) = a < b ? (a, b) : (b, a);
        feeBps = fee;
    }

    function getReserves() external view returns (uint112, uint112, uint32) { return (r0, r1, 0); }

    function sync() public {
        r0 = uint112(IERC20(token0).balanceOf(address(this)));
        r1 = uint112(IERC20(token1).balanceOf(address(this)));
    }

    function swap(uint256 o0, uint256 o1, address to, bytes calldata) external {
        require(o0 < r0 && o1 < r1, "liquidity");
        if (o0 > 0) IERC20(token0).transfer(to, o0);
        if (o1 > 0) IERC20(token1).transfer(to, o1);
        uint256 b0 = IERC20(token0).balanceOf(address(this));
        uint256 b1 = IERC20(token1).balanceOf(address(this));
        uint256 in0 = b0 > r0 - o0 ? b0 - (r0 - o0) : 0;
        uint256 in1 = b1 > r1 - o1 ? b1 - (r1 - o1) : 0;
        require(in0 > 0 || in1 > 0, "input");
        require((b0 * 10_000 - in0 * feeBps) * (b1 * 10_000 - in1 * feeBps) >= uint256(r0) * uint256(r1) * 1e8, "K");
        sync();
    }
}

contract DexInvFactory {
    mapping(address => mapping(address => address)) public getPair;

    function setPair(address a, address b, address pair) external { getPair[a][b] = pair; getPair[b][a] = pair; }
}
