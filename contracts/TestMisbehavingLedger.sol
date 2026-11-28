//SPDX-License-Identifier: Unlicense
pragma solidity >=0.6.0 <0.8.0;

/**
 * @dev TEST ONLY. Has the storage layout of NoteLedger's proven slots but lets anyone mark any transaction as executed.
 * Registering it as a trusted ledger simulates a compromised fork, to test the registry's double spend detection.
 */
contract TestMisbehavingLedger {
    // slot 0, as in NoteLedger
    mapping(bytes32 => bytes32) public reassignments;
    // slot 1, as in NoteLedger
    mapping(bytes32 => bool) public transactions;

    function recordFakeTransaction(bytes32 _txId) public {
        transactions[_txId] = true;
    }
}
