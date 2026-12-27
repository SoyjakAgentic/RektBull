// SPDX-License-Identifier: MIT
pragma solidity >=0.8.24 <0.9.0; // also built with the 0.8.39 Safe Module's tests (MockSafe)

/// Test-only Safe: records every call a module asks it to make, and makes none.
contract MockSafe {
    struct Call { address to; uint256 value; bytes4 selector; uint8 operation; address module; }
    Call[] public calls;
    mapping(address => bool) public moduleEnabled;
    function enableModule(address m) external { moduleEnabled[m] = true; }
    function disableModule(address m) external { moduleEnabled[m] = false; }
    /// The Safe's owners act: calls `to` from the Safe (e.g. the module's setSession or revoke).
    function ownerCall(address to, bytes calldata data) external {
        (bool ok, bytes memory r) = to.call(data);
        require(ok, string(r));
    }
    function execTransactionFromModuleReturnData(address to, uint256 value, bytes memory data, uint8 operation)
        external returns (bool, bytes memory)
    {
        require(moduleEnabled[msg.sender], "GS104");
        calls.push(Call(to, value, bytes4(data), operation, msg.sender));
        return (true, abi.encode(uint256(1)));
    }
    function callCount() external view returns (uint256) { return calls.length; }
}
