// SPDX-License-Identifier: MIT
pragma solidity >=0.8.24 <0.9.0; // also built with the 0.8.39 budgets contracts' tests

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// Test-only four.meme-style token: an implementation cloned per coin (EIP-1167), initialised once, with a quote
/// asset and an optional fee on transfers to or from one pool (like four.meme's PancakeSwap buy and sell fees).
contract MockFourToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint256 public totalSupply;
    address public quote;
    address public pool;
    uint256 public poolFeeBps;
    bool private _init;

    function init(address holder, uint256 supply, address quote_) external {
        require(!_init, "init");
        _init = true;
        quote = quote_;
        totalSupply = supply;
        balanceOf[holder] = supply;
    }

    function setPoolFee(address pool_, uint256 bps) external { pool = pool_; poolFeeBps = bps; }

    function approve(address s, uint256 a) external returns (bool) { allowance[msg.sender][s] = a; return true; }
    function transfer(address to, uint256 a) external returns (bool) { _move(msg.sender, to, a); return true; }
    function transferFrom(address f, address to, uint256 a) external returns (bool) {
        uint256 al = allowance[f][msg.sender];
        if (al != type(uint256).max) allowance[f][msg.sender] = al - a;
        _move(f, to, a);
        return true;
    }

    function _move(address f, address to, uint256 a) internal {
        balanceOf[f] -= a;
        uint256 fee = (pool != address(0) && (f == pool || to == pool)) ? a * poolFeeBps / 10_000 : 0;
        balanceOf[to] += a - fee;
        totalSupply -= fee; // burnt, for the test
    }
}

/// Test-only EIP-1167 cloner (four.meme's tokens are clones of one implementation).
contract MockCloner {
    event Cloned(address clone);

    function clone(address impl) external returns (address c) {
        bytes memory code = abi.encodePacked(hex"3d602d80600a3d3981f3363d3d373d3d3d363d73", impl, hex"5af43d82803e903d91602b57fd5bf3");
        assembly { c := create(0, add(code, 32), mload(code)) }
        require(c != address(0), "clone");
        emit Cloned(c);
    }
}

/// Test-only four.meme TokenManager2: buys at `rate` coins per wei of native (to any recipient), optionally sending
/// back `refundBps` of the funds unused; sells at the inverse rate, paying native to the seller.
contract MockFourManager {
    uint256 public rate; // coins (smallest units) per wei
    uint256 public refundBps;
    mapping(address => bool) public listed; // the coins this manager made

    function list(address token) external { listed[token] = true; }
    /// The head of four.meme's _tokenInfos: base is the token itself for a coin it made, zero otherwise.
    function _tokenInfos(address token) external view returns (address base, address quote, uint256 template) {
        return (listed[token] ? token : address(0), address(0), 0);
    }

    function setRate(uint256 r) external { rate = r; }
    function setRefund(uint256 bps) external { refundBps = bps; }

    function buyTokenAMAP(address token, address to, uint256 funds, uint256 minAmount) external payable {
        require(msg.value == funds, "value");
        uint256 refund = funds * refundBps / 10_000;
        uint256 out = (funds - refund) * rate;
        require(out >= minAmount, "min");
        IERC20(token).transfer(to, out);
        if (refund > 0) {
            (bool ok,) = msg.sender.call{value: refund}("");
            require(ok, "refund");
        }
    }

    function sellToken(uint256, address token, uint256 amount, uint256 minFunds) external {
        IERC20(token).transferFrom(msg.sender, address(this), amount);
        uint256 funds = amount / rate;
        require(funds >= minFunds, "min");
        (bool ok,) = msg.sender.call{value: funds}("");
        require(ok, "pay");
    }

    receive() external payable {}
}

/// Test-only Uniswap v2-style pair and factory (constant product, `feeBps` fee on input).
contract MockV2Pair {
    address public token0;
    address public token1;
    uint112 private r0;
    uint112 private r1;
    uint256 public feeBps;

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
        if (o0 > 0) IERC20(token0).transfer(to, o0);
        if (o1 > 0) IERC20(token1).transfer(to, o1);
        uint256 b0 = IERC20(token0).balanceOf(address(this));
        uint256 b1 = IERC20(token1).balanceOf(address(this));
        uint256 in0 = b0 > r0 - o0 ? b0 - (r0 - o0) : 0;
        uint256 in1 = b1 > r1 - o1 ? b1 - (r1 - o1) : 0;
        uint256 a0 = b0 * 10_000 - in0 * feeBps;
        uint256 a1 = b1 * 10_000 - in1 * feeBps;
        require(a0 * a1 >= uint256(r0) * uint256(r1) * 1e8, "K");
        sync();
    }
}

contract MockV2Factory {
    mapping(address => mapping(address => address)) public getPair;

    function setPair(address a, address b, address pair) external { getPair[a][b] = pair; getPair[b][a] = pair; }
}

/// Test-only Virtuals FRouterV3: pulls a trade's input for the bonding contract (the approved spender).
contract MockVirtualsRouter {
    address public bonding;

    function setBonding(address b) external { bonding = b; }

    function pull(address token, address from, address to, uint256 amount) external {
        require(msg.sender == bonding, "only bonding");
        IERC20(token).transferFrom(from, to, amount);
    }
}

/// Test-only Virtuals BondingV5: tokenInfo with the real layout, and buy/sell at `rate` coins per VIRTUAL unit.
contract MockVirtualsBonding {
    struct Data {
        address token;
        string name;
        string _name;
        string ticker;
        uint256 supply;
        uint256 price;
        uint256 marketCap;
        uint256 liquidity;
        uint256 volume;
        uint256 volume24H;
        uint256 prevPrice;
        uint256 lastUpdated;
    }

    MockVirtualsRouter public router;
    address public virtualToken;
    uint256 public rate;
    mapping(address => uint8) public state; // 0 unknown, 1 curve, 2 graduated

    constructor(MockVirtualsRouter r, address v) { router = r; virtualToken = v; }

    function setRate(uint256 r) external { rate = r; }
    function setState(address token, uint8 s) external { state[token] = s; }

    function tokenInfo(address token) external view returns (
        address creator, address token_, address pair, address agentToken, Data memory data, string memory description,
        string memory image, string memory twitter, string memory telegram, string memory youtube, string memory website,
        bool trading, bool tradingOnUniswap, uint256 applicationId, uint256 initialPurchase, uint256 virtualId, bool launchExecuted
    ) {
        uint8 s = state[token];
        creator = address(1);
        token_ = s == 0 ? address(0) : token;
        pair = address(2);
        agentToken = s == 2 ? token : address(0);
        data = Data(token, "n", "n", "T", 1e27, 0, 0, 0, 0, 0, 0, 0);
        description = "a description long enough to push the dynamic parts further out";
        image = "i"; twitter = ""; telegram = ""; youtube = ""; website = "";
        trading = s == 1;
        tradingOnUniswap = s == 2;
        applicationId = 7; initialPurchase = 0; virtualId = 9; launchExecuted = true;
    }

    function buy(uint256 amountIn, address token, uint256 amountOutMin, uint256) external payable returns (bool) {
        require(state[token] == 1, "not trading");
        router.pull(virtualToken, msg.sender, address(this), amountIn);
        uint256 out = amountIn * rate;
        require(out >= amountOutMin, "min");
        IERC20(token).transfer(msg.sender, out);
        return true;
    }

    function sell(uint256 amountIn, address token, uint256 amountOutMin, uint256) external returns (bool) {
        require(state[token] == 1, "not trading");
        router.pull(token, msg.sender, address(this), amountIn);
        uint256 out = amountIn / rate;
        require(out >= amountOutMin, "min");
        IERC20(virtualToken).transfer(msg.sender, out);
        return true;
    }
}

/// Test-only Clanker hook: the locker recorded for each pool Clanker's factory made (zero for any other pool).
contract MockClankerHook {
    mapping(bytes32 => address) public locker;

    function setLocker(bytes32 poolId, address l) external { locker[poolId] = l; }
}

/// Test-only Clanker factory: the public getter of deploymentInfoForToken.
contract MockClankerFactory {
    struct Info { address token; address hook; address locker; }
    mapping(address => Info) public deploymentInfoForToken;

    function set(address token, address hook) external { deploymentInfoForToken[token] = Info(token, hook, address(3)); }
}

interface IUnlockCallback {
    function unlockCallback(bytes calldata data) external returns (bytes memory);
}

/// Test-only Uniswap v4 PoolManager: one swap price per pool (`rate` output per unit of input, 1e18-scaled, by
/// direction), flash accounting through unlock/sync/settle/take, and every debt settled before unlock returns.
contract MockPoolManager {
    struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }
    struct SwapParams { bool zeroForOne; int256 amountSpecified; uint160 sqrtPriceLimitX96; }

    mapping(bytes32 => bool) public initialized;
    mapping(bytes32 => uint256) public rateOf; // output per input, 1e18-scaled, for zeroForOne; inverse used otherwise
    mapping(address => int256) public delta; // what the locker owes (negative) or is owed (positive), per currency
    address private synced;
    uint256 private syncedBalance;
    bool public unlocked;
    address private lastIn;
    address private lastOut;
    uint256 public stealBps; // a misbehaving pool: keep this share of the output

    function setPool(PoolKey calldata k, uint256 rate) external { bytes32 id = keccak256(abi.encode(k)); initialized[id] = true; rateOf[id] = rate; }
    function setSteal(uint256 bps) external { stealBps = bps; }

    function unlock(bytes calldata data) external returns (bytes memory r) {
        unlocked = true;
        r = IUnlockCallback(msg.sender).unlockCallback(data);
        require(delta[lastIn] == 0 && delta[lastOut] == 0, "CurrencyNotSettled");
        unlocked = false;
    }

    function swap(PoolKey calldata k, SwapParams calldata p, bytes calldata) external returns (int256) {
        require(unlocked, "locked");
        bytes32 id = keccak256(abi.encode(k));
        require(initialized[id], "no pool");
        require(p.amountSpecified < 0, "exact in only");
        uint256 amountIn = uint256(-p.amountSpecified);
        uint256 out = p.zeroForOne ? amountIn * rateOf[id] / 1e18 : amountIn * 1e18 / rateOf[id];
        out -= out * stealBps / 10_000;
        (address cin, address cout) = p.zeroForOne ? (k.currency0, k.currency1) : (k.currency1, k.currency0);
        (lastIn, lastOut) = (cin, cout);
        delta[cin] -= int256(amountIn);
        delta[cout] += int256(out);
        int128 dIn = -int128(int256(amountIn));
        int128 dOut = int128(int256(out));
        (int128 a0, int128 a1) = p.zeroForOne ? (dIn, dOut) : (dOut, dIn);
        return (int256(a0) << 128) | int256(uint256(uint128(a1)));
    }

    function sync(address c) external { synced = c; syncedBalance = IERC20(c).balanceOf(address(this)); }

    function settle() external payable returns (uint256 paid) {
        paid = IERC20(synced).balanceOf(address(this)) - syncedBalance;
        delta[synced] += int256(paid);
        synced = address(0);
    }

    function take(address c, address to, uint256 amount) external {
        delta[c] -= int256(amount);
        IERC20(c).transfer(to, amount);
    }

    /// Callable by anyone, like the real one: tries to make the budget contract's callback run outside its swap.
    function poke(address target, bytes calldata data) external {
        unlocked = true;
        IUnlockCallback(target).unlockCallback(data);
        unlocked = false;
    }
}

/// Test-only plain ERC20 standing in for a coin no launchpad made.
contract MockPlainCoin is ERC20 {
    constructor() ERC20("Plain", "PLN") {}
    function mint(address to, uint256 a) external { _mint(to, a); }
}
