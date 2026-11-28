//SPDX-License-Identifier: Unlicense
pragma solidity >=0.6.0 <0.8.0;

import './ProxyContract.sol';
import './GetProofLib.sol';

contract RelayContract {

    struct ProxyContractInfo {
        // The root of storage trie of the contract.
        bytes32 storageRoot;
        // State of migration if successfull or not
        bool migrationState;
        // block number of the src contract it is currently synched with
        uint blockNumber;
    }

    mapping(address => ProxyContractInfo) proxyStorageInfos;
    // state roots of verified src chain blocks, extracted from their headers
    mapping(uint => bytes32) srcContractStateRoots;
    // hashes and parent hashes of verified src chain blocks
    mapping(uint => bytes32) srcBlockHashes;
    mapping(uint => bytes32) srcParentHashes;
    uint latestBlockNr;

    // domain separator for attestations, so a signature can't be replayed for anything else
    bytes32 public constant ATTESTATION_TYPEHASH = keccak256("SrcBlockAttestation(address relay,uint256 targetChainId,uint256 srcChainId,uint256 blockNumber,bytes32 blockHash)");
    // half of the secp256k1 curve order, signatures with a higher s value are rejected (EIP-2)
    uint256 constant SECP256K1_HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    // chain id of the source chain whose blocks this relay tracks
    uint256 public srcChainId;
    address public owner;
    mapping(address => bool) public isAttester;
    uint public attesterCount;
    // number of distinct attester signatures needed to accept a block header
    uint public threshold;

    event AttesterAdded(address attester);
    event AttesterRemoved(address attester);
    event ThresholdChanged(uint threshold);
    event OwnershipTransferred(address previousOwner, address newOwner);
    event SrcBlockAccepted(uint indexed blockNumber, bytes32 blockHash, bytes32 stateRoot, bool viaAncestry);

    modifier onlyOwner() {
        require(msg.sender == owner, 'Caller is not the owner');
        _;
    }

    /**
    * @param _srcChainId chain id of the source chain
    * The deployer becomes owner and the first attester, with a threshold of 1. Add further attesters and
    * raise the threshold so that no single party can relay a block on its own.
    */
    constructor(uint256 _srcChainId) public {
        srcChainId = _srcChainId;
        owner = msg.sender;
        isAttester[msg.sender] = true;
        attesterCount = 1;
        threshold = 1;
        emit OwnershipTransferred(address(0), msg.sender);
        emit AttesterAdded(msg.sender);
        emit ThresholdChanged(1);
    }

    function transferOwnership(address _newOwner) public onlyOwner {
        require(_newOwner != address(0), 'New owner is the zero address');
        emit OwnershipTransferred(owner, _newOwner);
        owner = _newOwner;
    }

    function addAttester(address _attester) public onlyOwner {
        require(_attester != address(0), 'Attester is the zero address');
        require(!isAttester[_attester], 'Already an attester');
        isAttester[_attester] = true;
        attesterCount++;
        emit AttesterAdded(_attester);
    }

    function removeAttester(address _attester) public onlyOwner {
        require(isAttester[_attester], 'Not an attester');
        require(attesterCount - 1 >= threshold, 'Removing would make the threshold unreachable');
        isAttester[_attester] = false;
        attesterCount--;
        emit AttesterRemoved(_attester);
    }

    function setThreshold(uint _threshold) public onlyOwner {
        require(_threshold > 0 && _threshold <= attesterCount, 'Invalid threshold');
        threshold = _threshold;
        emit ThresholdChanged(_threshold);
    }

    function getChainId() internal pure returns (uint256 id) {
        // solhint-disable-next-line no-inline-assembly
        assembly { id := chainid() }
    }

    /**
    * @dev the 32 byte hash an attester signs (as an EIP-191 personal message) to vouch for a src chain block
    */
    function attestationHash(uint _blockNumber, bytes32 _blockHash) public view returns (bytes32) {
        return keccak256(abi.encode(ATTESTATION_TYPEHASH, address(this), getChainId(), srcChainId, _blockNumber, _blockHash));
    }

    /**
    * @dev recovers the signer of the `_index`-th 65 byte (r, s, v) signature in the packed `_signatures`
    */
    function recoverSigner(bytes32 _digest, bytes memory _signatures, uint _index) internal pure returns (address) {
        bytes32 r;
        bytes32 s;
        uint8 v;
        uint offset = _index * 65;
        // solhint-disable-next-line no-inline-assembly
        assembly {
            r := mload(add(_signatures, add(32, offset)))
            s := mload(add(_signatures, add(64, offset)))
            v := byte(0, mload(add(_signatures, add(96, offset))))
        }
        if (v < 27) v += 27;
        require(v == 27 || v == 28, 'Invalid signature v value');
        require(uint256(s) <= SECP256K1_HALF_N, 'Invalid signature s value');
        address signer = ecrecover(_digest, v, r, s);
        require(signer != address(0), 'Invalid signature');
        return signer;
    }

    /**
    * @dev Accepts a src chain block header if at least `threshold` attesters signed its hash.
    * The relay hashes the header itself and takes the state root from it, so a submitter can't pass in a
    * state root that doesn't belong to the attested block.
    * @param _blockHeader rlp encoded src chain block header
    * @param _signatures concatenated 65 byte (r, s, v) attester signatures over
    * attestationHash(number, keccak256(_blockHeader)), ordered by ascending signer address (this is how
    * duplicates are rejected)
    */
    function submitBlockHeader(bytes memory _blockHeader, bytes memory _signatures) public {
        require(_signatures.length % 65 == 0, 'Invalid signatures length');
        bytes32 blockHash = keccak256(_blockHeader);
        GetProofLib.SrcBlockHeader memory header = GetProofLib.parseSrcBlockHeader(_blockHeader);

        bytes32 digest = keccak256(abi.encodePacked('\x19Ethereum Signed Message:\n32', attestationHash(header.number, blockHash)));
        uint validSignatures;
        address lastSigner;
        for (uint i = 0; i < _signatures.length / 65; i++) {
            address signer = recoverSigner(digest, _signatures, i);
            require(signer > lastSigner, 'Signatures must be ordered by ascending signer address');
            lastSigner = signer;
            if (isAttester[signer]) validSignatures++;
        }
        require(validSignatures >= threshold, 'Not enough attester signatures');

        storeBlock(header, blockHash, false);
    }

    /**
    * @dev Accepts the parent of an already verified block without new signatures: the parent's header is
    * authentic if its hash equals the parentHash recorded in the verified child. Call it repeatedly to walk
    * back to older blocks.
    * @param _blockHeader rlp encoded header of block number (_childBlockNumber - 1)
    */
    function submitAncestorHeader(bytes memory _blockHeader, uint _childBlockNumber) public {
        bytes32 expectedHash = srcParentHashes[_childBlockNumber];
        require(srcBlockHashes[_childBlockNumber] != bytes32(0), 'Child block is not verified');
        bytes32 blockHash = keccak256(_blockHeader);
        require(blockHash == expectedHash, 'Header is not the parent of the verified block');
        GetProofLib.SrcBlockHeader memory header = GetProofLib.parseSrcBlockHeader(_blockHeader);
        require(header.number + 1 == _childBlockNumber, 'Header has the wrong block number');

        storeBlock(header, blockHash, true);
    }

    function storeBlock(GetProofLib.SrcBlockHeader memory _header, bytes32 _blockHash, bool _viaAncestry) internal {
        bytes32 knownHash = srcBlockHashes[_header.number];
        if (knownHash != bytes32(0)) {
            // never overwrite a verified block, conflicting attestations mean the attesters equivocated
            require(knownHash == _blockHash, 'A different header is already verified for this block number');
            return;
        }
        srcBlockHashes[_header.number] = _blockHash;
        srcParentHashes[_header.number] = _header.parentHash;
        srcContractStateRoots[_header.number] = _header.stateRoot;
        if (_header.number > latestBlockNr) latestBlockNr = _header.number;
        emit SrcBlockAccepted(_header.number, _blockHash, _header.stateRoot, _viaAncestry);
    }

    /**
    * @dev return the hash of a verified src chain block, or 0 if it isn't verified
    */
    function getBlockHash(uint _blockNumber) public view returns (bytes32) {
        return srcBlockHashes[_blockNumber];
    }

    /**
     * @dev Called by the proxy to update its state, only after migrationState validation
     */
    function updateProxyInfo(bytes32 _newStorage, uint _blockNumber) public {
        require(proxyStorageInfos[msg.sender].blockNumber < _blockNumber);
        proxyStorageInfos[msg.sender].storageRoot = _newStorage;
        proxyStorageInfos[msg.sender].migrationState = true;
        proxyStorageInfos[msg.sender].blockNumber = _blockNumber;
    }

    /**
    * @dev return state root at the respective blockNumber, or 0 if the block isn't verified
    */
    function getStateRoot(uint _blockNumber) public view returns (bytes32) {
        return srcContractStateRoots[_blockNumber];
    }

    /**
    * @dev return the calling contract's storage root (only correct if stored by the contract before only!)
    */
    function getStorageRoot() public view returns (bytes32) {
        return proxyStorageInfos[msg.sender].storageRoot;
    }

    /**
    * @dev return migration state of passed proxy contract
    * @param _contractAddress address of proxy contract 
    */
    function getMigrationState(address _contractAddress) public view returns (bool) {
        return proxyStorageInfos[_contractAddress].migrationState;
    }

    /**
    * @dev return current synched block number of src chain from proxy contract
    * @param _proxyContractAddress address of proxy contract 
    */
    function getCurrentBlockNumber(address _proxyContractAddress) public view returns (uint) {
        return proxyStorageInfos[_proxyContractAddress].blockNumber;
    }

    function getLatestBlockNumber() public view returns (uint) {
        return latestBlockNr;
    }

    /**
    * @dev Used to access the Proxy's abi
    */
    function getProxy(address payable proxyAddress) internal pure returns (ProxyContract) {
        return ProxyContract(proxyAddress);
    }

    /**
    * @dev checks if the migration of the source contract to the proxy contract was successful
    * @param sourceAccountProof contains source contract account information and the merkle patricia proof of the account
    * @param proxyAccountProof contains proxy contract account information and the merkle patricia proof of the account
    * @param proxyChainBlockHeader latest block header of the proxy contract's chain
    * @param proxyAddress address from proxy contract
    * @param proxyChainBlockNumber block number from the proxy chain block header, this is needed because the blockNumber in the header is a hex string
    * @param srcChainBlockNumber block number from the src chain from which we take the stateRoot from the srcContract
    */
    function verifyMigrateContract(bytes memory sourceAccountProof, bytes memory proxyAccountProof, bytes memory proxyChainBlockHeader, address payable proxyAddress, uint proxyChainBlockNumber, uint srcChainBlockNumber) public {
        GetProofLib.BlockHeader memory blockHeader = GetProofLib.parseBlockHeader(proxyChainBlockHeader);

        // compare block header hashes
        bytes32 givenBlockHeaderHash = keccak256(proxyChainBlockHeader);
        bytes32 actualBlockHeaderHash = blockhash(proxyChainBlockNumber);
        require(givenBlockHeaderHash == actualBlockHeaderHash, 'Given proxy chain block header is faulty');

        // verify sourceAccountProof
        // validate that the proof was obtained for the source contract and the account's storage is part of the current state
        ProxyContract proxyContract = getProxy(proxyAddress);
        address sourceAddress = proxyContract.getSourceAddress();
        bytes memory path = GetProofLib.encodedAddress(sourceAddress);
        GetProofLib.GetProof memory getProof = GetProofLib.parseProof(sourceAccountProof);
        require(srcContractStateRoots[srcChainBlockNumber] != bytes32(0), 'Src chain block is not verified by the relay');
        require(GetProofLib.verifyProof(getProof.account, getProof.accountProof, path, srcContractStateRoots[srcChainBlockNumber]), "Failed to verify the account proof");
        GetProofLib.Account memory sourceAccount = GetProofLib.parseAccount(getProof.account);

        // verify proxyAccountProof
        // validate that the proof was obtained for the source contract and the account's storage is part of the current state
        path = GetProofLib.encodedAddress(proxyAddress);
        getProof = GetProofLib.parseProof(proxyAccountProof);
        require(GetProofLib.verifyProof(getProof.account, getProof.accountProof, path, blockHeader.storageRoot), "Failed to verify the account proof");
        GetProofLib.Account memory proxyAccount = GetProofLib.parseAccount(getProof.account);

        // compare storageRootHashes
        require(sourceAccount.storageHash == proxyAccount.storageHash, 'storageHashes of the contracts dont match');

        // update proxy info -> complete migration
        proxyStorageInfos[proxyAddress].storageRoot = proxyAccount.storageHash;
        proxyStorageInfos[proxyAddress].migrationState = true;
        proxyStorageInfos[proxyAddress].blockNumber = srcChainBlockNumber;
    }
}
