//SPDX-License-Identifier: Unlicense
pragma solidity >=0.6.0 <0.8.0;

import './RelayContract.sol';
import './GetProofLib.sol';
import './MerklePatriciaProof.sol';
import './RLPWriter.sol';
import "solidity-rlp/contracts/RLPReader.sol";

/**
 * @title RemoteStorageOracle
 * @dev Storage slots of contracts on other chains, readable by contracts on this chain.
 *
 * A slot is proven with an EIP-1186 proof (eth_getProof) against the state root of a block of the remote chain that
 * the chain's RelayContract has verified. The full block header is passed along: its hash must be the one the relay
 * verified, which authenticates the block's timestamp as well, so readers can tell how fresh a value is.
 *
 * Anyone can prove a slot: the proofs are checked against the relay, so the caller needs no trust. A slot only moves
 * forward: a proof for a block that is not newer than the one already proven for the slot is rejected, so nobody can
 * roll a value back to an older state.
 *
 * Only non-zero values can be proven (the proof is an inclusion proof of the slot's value in the storage trie).
 * Contracts meant to be read through this oracle should keep the slots they publish non-zero, e.g. by packing a
 * sequence number into them.
 */
contract RemoteStorageOracle {
    using RLPReader for RLPReader.RLPItem;
    using RLPReader for bytes;

    struct SlotValue {
        uint256 value;
        // block of the remote chain the value was proven against, and that block's timestamp
        uint256 blockNumber;
        uint256 timestamp;
    }

    address public owner;
    // remote chain id => relay contract on this chain that verifies that chain's block headers
    mapping(uint256 => address) public relays;
    // remote chain id => account => slot => latest proven value
    mapping(uint256 => mapping(address => mapping(bytes32 => SlotValue))) internal values;

    event OwnershipTransferred(address previousOwner, address newOwner);
    event RelaySet(uint256 indexed chainId, address relay);
    event SlotProven(uint256 indexed chainId, address indexed account, bytes32 indexed slot, uint256 value, uint256 blockNumber, uint256 timestamp);

    modifier onlyOwner() {
        require(msg.sender == owner, 'Caller is not the owner');
        _;
    }

    constructor() public {
        owner = msg.sender;
        emit OwnershipTransferred(address(0), msg.sender);
    }

    function transferOwnership(address _newOwner) public onlyOwner {
        require(_newOwner != address(0), 'New owner is the zero address');
        emit OwnershipTransferred(owner, _newOwner);
        owner = _newOwner;
    }

    /**
    * @dev registers the relay on this chain that verifies block headers of chain `_chainId`
    */
    function setRelay(uint256 _chainId, address _relay) public onlyOwner {
        require(_chainId != getChainId(), 'Relay must track another chain');
        require(RelayContract(_relay).srcChainId() == _chainId, 'Relay tracks a different chain');
        relays[_chainId] = _relay;
        emit RelaySet(_chainId, _relay);
    }

    /**
    * @dev Proves the value of storage slot `_slot` of `_account` on chain `_chainId`.
    * @param _blockHeader rlp encoded header of a block of chain `_chainId` that its relay has verified
    * @param _value the slot's value at that block (non-zero)
    * @param _rlpAccount rlp encoded account of `_account` (nonce, balance, storageHash, codeHash)
    * @param _accountProof rlp list of the state trie nodes from the state root to the account
    * @param _storageProof rlp list of the storage trie nodes from the account's storage root to the slot
    */
    function proveSlot(uint256 _chainId, address _account, bytes32 _slot, bytes memory _blockHeader, uint256 _value,
        bytes memory _rlpAccount, bytes memory _accountProof, bytes memory _storageProof) public {
        require(_value != 0, 'Only non-zero values can be proven');
        (uint256 blockNumber, uint256 timestamp, bytes32 stateRoot) = verifiedHeader(_chainId, _blockHeader);

        SlotValue storage current = values[_chainId][_account][_slot];
        require(blockNumber > current.blockNumber, 'A value of the same or a newer block is already proven');

        require(MerklePatriciaProof.verify(_rlpAccount, GetProofLib.encodedAddress(_account), _accountProof, stateRoot), 'Invalid account proof');
        bytes32 storageRoot = GetProofLib.parseAccount(_rlpAccount).storageHash;
        bytes memory path = GetProofLib.triePath(abi.encodePacked(_slot));
        require(MerklePatriciaProof.verify(RLPWriter.encodeUint(_value), path, _storageProof, storageRoot), 'Invalid storage proof');

        current.value = _value;
        current.blockNumber = blockNumber;
        current.timestamp = timestamp;
        emit SlotProven(_chainId, _account, _slot, _value, blockNumber, timestamp);
    }

    /**
    * @dev the latest proven value of a slot, with the remote block it was proven against and that block's timestamp.
    * All zero if the slot was never proven.
    */
    function latest(uint256 _chainId, address _account, bytes32 _slot) public view returns (uint256 value, uint256 blockNumber, uint256 timestamp) {
        SlotValue storage current = values[_chainId][_account][_slot];
        return (current.value, current.blockNumber, current.timestamp);
    }

    /**
    * @dev checks that `_blockHeader` is a block of chain `_chainId` its relay verified
    * @return blockNumber timestamp stateRoot of the block
    */
    function verifiedHeader(uint256 _chainId, bytes memory _blockHeader) internal view returns (uint256 blockNumber, uint256 timestamp, bytes32 stateRoot) {
        address relay = relays[_chainId];
        require(relay != address(0), 'No relay for the remote chain');
        RLPReader.RLPItem[] memory fields = _blockHeader.toRlpItem().toList();
        require(fields.length >= 13, 'Invalid block header');
        require(fields[3].len == 33, 'Invalid block header');
        blockNumber = fields[8].toUint();
        timestamp = fields[11].toUint();
        stateRoot = bytes32(fields[3].toUintStrict());
        bytes32 verifiedHash = RelayContract(relay).getBlockHash(blockNumber);
        require(verifiedHash != bytes32(0), 'Block is not verified by the relay');
        require(verifiedHash == keccak256(_blockHeader), 'Header does not match the block verified by the relay');
    }

    function getChainId() internal pure returns (uint256 id) {
        // solhint-disable-next-line no-inline-assembly
        assembly { id := chainid() }
    }
}
