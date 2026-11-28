//SPDX-License-Identifier: Unlicense
pragma solidity >=0.6.0 <0.8.0;

import './RelayContract.sol';
import './GetProofLib.sol';
import './MerklePatriciaProof.sol';
import './RLPWriter.sol';

/**
 * @title NoteLedger
 * @dev Holds contract state as notes instead of storage values, so a state transition can be applied only once
 * across all chains a contract is forked to.
 *
 * A note is any piece of contract state, not just a balance: an owner who may act on it, a note type, the hash
 * of an arbitrary payload that is kept off-chain, and a random salt. On-chain only its commitment is stored:
 *
 *     secretHash = keccak256(NOTE_SECRET_TYPEHASH, noteType, dataHash, salt)
 *     innerHash  = keccak256(owner, secretHash)
 *     commitment = keccak256(NOTE_TYPEHASH, origin, innerHash)
 *
 * where origin is the domain (chain id + ledger address) that created it. Each layer reveals only what the ledger
 * needs: a new note is passed as its innerHash, which hides its owner, type and payload (the ledger adds the
 * origin itself); a consumed note is passed as (origin, owner, secretHash), which reveals its owner, who is the
 * transaction's sender anyway, but not its type or payload.
 *
 * Privacy keys: the full contents of new notes (including the payload) are published encrypted, in the
 * EncryptedNotes event of the transaction that creates them, for the owner's viewing key and the ledger's
 * auditors (registerViewingKey, setAuditor). Holders of a note's opening can share it with further viewers
 * with shareNote(). The ledger can't check ciphertexts; viewers check every decrypted note against its commitment.
 * See src/notes/viewing-keys.ts.
 *
 * A transaction consumes one or more
 * active notes and creates new ones. Consuming a note publishes its nullifier, and the transaction id is derived
 * from the nullifiers, so neither a note nor a transaction can be used twice.
 *
 * Uniqueness across forks comes from giving every note exactly one home ledger at a time (like a contract's
 * synchronizer assignment in Canton):
 *  - only the home ledger can consume a note,
 *  - a note moves with reassign() on its home ledger. A ledger on the same chain receives it in the same
 *    transaction; a ledger on another chain activates it with importNote(), which checks a storage proof of the
 *    reassignment against a src chain state root verified by the relay,
 *  - each move increases the note's hop counter, so a reassignment proof can be used only once and only by the
 *    ledger it names,
 *  - new notes always get this ledger as origin, so two ledgers can't create the same note.
 *
 * A ledger also acts as a registry for the ledgers it trusts (typically the source chain's ledger for its forks):
 * reportTransaction() and reportReassignment() record, with storage proofs against relay-verified blocks, the
 * transactions a fork executed and the moves it made. The registry then knows every reported nullifier and
 * transaction (isNullifierSpent, isTransactionKnown) and where each note lives (noteLocation), refuses to spend
 * notes reported as spent elsewhere, and records a nullifier reported by two ledgers as a conflict. Reports are
 * permissionless; they are as complete as whoever submits them (see syncLedger in src/notes/note-ledger.ts).
 *
 * Still public: which note a transaction consumes (a nullifier is linkable to its commitment) and who sends each
 * transaction. Hiding those needs zero-knowledge proofs of membership and nullifier derivation, which would
 * replace inputCommitment() and nullifierOf().
 */
contract NoteLedger {

    // The first two state variables MUST keep their slots: other ledgers prove their entries with storage proofs.
    // slot 0: commitment => keccak256(abi.encode(targetDomain, hop)) of the latest reassignment away from this ledger
    mapping(bytes32 => bytes32) public reassignments;
    // slot 1: ids of the transactions (and issuances) executed on this ledger
    mapping(bytes32 => bool) public transactions;
    uint256 public constant REASSIGNMENTS_SLOT = 0;
    uint256 public constant TRANSACTIONS_SLOT = 1;

    enum NoteStatus { Unknown, Active, Consumed, ReassignedOut }

    mapping(bytes32 => NoteStatus) public noteStatus;
    // number of times a note has moved between ledgers, as last seen by this ledger
    mapping(bytes32 => uint256) public noteHop;
    // nullifiers of the notes consumed on this ledger
    mapping(bytes32 => bool) public nullifiers;

    // --- registry: what trusted remote ledgers reported (with storage proofs) about their own transactions ---
    // nullifier => domain of the remote ledger that consumed the note
    mapping(bytes32 => bytes32) public reportedNullifiers;
    // nullifiers consumed on more than one ledger. Can't happen between honest ledgers; recorded as evidence.
    mapping(bytes32 => bool) public conflictingNullifiers;
    // transaction id => domain of the remote ledger that executed it
    mapping(bytes32 => bytes32) public reportedTransactions;
    // commitment => domain of the ledger the note lives on, as far as this ledger knows
    mapping(bytes32 => bytes32) public noteLocation;
    // hop of the move that noteLocation reflects, so older reports can't overwrite newer ones
    mapping(bytes32 => uint256) public noteLocationHop;

    address public owner;
    mapping(address => bool) public isIssuer;
    // remote chain id => relay contract on this chain that tracks that chain's block headers
    mapping(uint256 => address) public relays;
    // domains of the remote ledgers notes may be imported from and reassigned to
    mapping(bytes32 => bool) public trustedLedgers;
    // domain of this ledger
    bytes32 public domainId;

    // --- privacy keys ---
    // account => compressed secp256k1 public key (33 bytes) that note contents are encrypted to
    mapping(address => bytes) public viewingKeys;
    // accounts that receive an encrypted copy of every note created on this ledger
    address[] public auditors;
    mapping(address => bool) public isAuditor;

    bytes32 public constant NOTE_TYPEHASH = keccak256("Note(bytes32 origin,bytes32 innerHash)");
    bytes32 public constant NOTE_SECRET_TYPEHASH = keccak256("NoteSecret(bytes32 noteType,bytes32 dataHash,bytes32 salt)");
    bytes32 public constant NULLIFIER_TAG = keccak256("NoteLedger.nullifier");
    bytes32 public constant TRANSACTION_TAG = keccak256("NoteLedger.transaction");

    // byte sizes of packed notes
    uint256 constant INPUT_SIZE = 96;  // consumed note: origin, owner, secretHash
    uint256 constant OUTPUT_SIZE = 32; // created note: innerHash (origin is always this ledger)

    event NoteCreated(bytes32 indexed commitment, bytes32 indexed txId);
    event NoteConsumed(bytes32 indexed commitment, bytes32 indexed nullifier, bytes32 indexed txId);
    // issuanceId is 0 for transactions executed with execute()
    event TransactionExecuted(bytes32 indexed txId, bytes32 issuanceId, bytes32[] nullifiers, bytes32[] outputs);
    event TransactionReported(bytes32 indexed txId, bytes32 indexed ledgerDomain, uint256 blockNumber);
    event ReassignmentReported(bytes32 indexed commitment, bytes32 indexed fromDomain, bytes32 indexed targetDomain, uint256 hop);
    event DoubleSpendDetected(bytes32 indexed nullifier, bytes32 firstDomain, bytes32 secondDomain);
    event NoteReassigned(bytes32 indexed commitment, bytes32 indexed targetDomain, uint256 hop);
    event NoteImported(bytes32 indexed commitment, bytes32 indexed srcDomain, uint256 hop, uint256 srcBlockNumber);
    event IssuerSet(address issuer, bool allowed);
    event RelaySet(uint256 chainId, address relay);
    event TrustedLedgerSet(bytes32 domain, uint256 chainId, address ledger, bool trusted);
    // encrypted contents of a transaction's output notes, see src/notes/viewing-keys.ts for the format
    event EncryptedNotes(bytes32 indexed txId, bytes data);
    // encrypted contents of an existing note, shared with further viewers
    event NoteShared(bytes32 indexed commitment, address indexed sharer, bytes data);
    event ViewingKeyRegistered(address indexed account, bytes publicKey);
    event AuditorSet(address auditor, bool allowed);

    modifier onlyOwner() {
        require(msg.sender == owner, 'Caller is not the owner');
        _;
    }

    constructor() public {
        owner = msg.sender;
        isIssuer[msg.sender] = true;
        domainId = domainOf(getChainId(), address(this));
        emit IssuerSet(msg.sender, true);
    }

    // --- administration ---

    function setIssuer(address _issuer, bool _allowed) public onlyOwner {
        isIssuer[_issuer] = _allowed;
        emit IssuerSet(_issuer, _allowed);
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
    * @dev only ledgers registered here can send notes to this ledger or receive notes from it. A malicious contract
    * could put arbitrary reassignment entries in its storage, so only register genuine NoteLedger deployments.
    */
    function setTrustedLedger(uint256 _chainId, address _ledger, bool _trusted) public onlyOwner {
        bytes32 domain = domainOf(_chainId, _ledger);
        require(domain != domainId, 'Cannot trust itself');
        trustedLedgers[domain] = _trusted;
        emit TrustedLedgerSet(domain, _chainId, _ledger, _trusted);
    }

    // --- privacy keys ---

    /**
    * @dev registers the caller's viewing key, a compressed secp256k1 public key. Notes owned by the caller are
    * encrypted to it. Use a key separate from the account key (see src/notes/viewing-keys.ts).
    */
    function registerViewingKey(bytes memory _publicKey) public {
        require(_publicKey.length == 33 && (_publicKey[0] == 0x02 || _publicKey[0] == 0x03), 'Invalid viewing key');
        viewingKeys[msg.sender] = _publicKey;
        emit ViewingKeyRegistered(msg.sender, _publicKey);
    }

    /**
    * @dev auditors get an encrypted copy of every note created on this ledger. They need a registered viewing key.
    */
    function setAuditor(address _auditor, bool _allowed) public onlyOwner {
        if (_allowed && !isAuditor[_auditor]) {
            auditors.push(_auditor);
        } else if (!_allowed && isAuditor[_auditor]) {
            for (uint256 i = 0; i < auditors.length; i++) {
                if (auditors[i] == _auditor) {
                    auditors[i] = auditors[auditors.length - 1];
                    auditors.pop();
                    break;
                }
            }
        }
        isAuditor[_auditor] = _allowed;
        emit AuditorSet(_auditor, _allowed);
    }

    function getAuditors() public view returns (address[] memory) {
        return auditors;
    }

    /**
    * @dev publishes the encrypted contents of an existing note for further viewers, e.g. the auditors of the ledger
    * a note moved to. Anyone can publish; viewers only accept contents that match the commitment.
    */
    function shareNote(bytes32 _commitment, bytes memory _data) public {
        require(noteStatus[_commitment] != NoteStatus.Unknown, 'Unknown note');
        emit NoteShared(_commitment, msg.sender, _data);
    }

    // --- pure helpers, mirrored off-chain ---

    function domainOf(uint256 _chainId, address _ledger) public pure returns (bytes32) {
        return keccak256(abi.encode(_chainId, _ledger));
    }

    function noteSecretHash(bytes32 _noteType, bytes32 _dataHash, bytes32 _salt) public pure returns (bytes32) {
        return keccak256(abi.encode(NOTE_SECRET_TYPEHASH, _noteType, _dataHash, _salt));
    }

    function noteInnerHash(address _owner, bytes32 _secretHash) public pure returns (bytes32) {
        return keccak256(abi.encode(_owner, _secretHash));
    }

    function commitmentOf(bytes32 _origin, bytes32 _innerHash) public pure returns (bytes32) {
        return keccak256(abi.encode(NOTE_TYPEHASH, _origin, _innerHash));
    }

    function noteCommitment(bytes32 _origin, address _owner, bytes32 _noteType, bytes32 _dataHash, bytes32 _salt) public pure returns (bytes32) {
        return commitmentOf(_origin, noteInnerHash(_owner, noteSecretHash(_noteType, _dataHash, _salt)));
    }

    function nullifierOf(bytes32 _commitment) public pure returns (bytes32) {
        return keccak256(abi.encode(NULLIFIER_TAG, _commitment));
    }

    function reassignmentValue(bytes32 _targetDomain, uint256 _hop) public pure returns (bytes32) {
        return keccak256(abi.encode(_targetDomain, _hop));
    }

    /**
    * @dev storage slot of reassignments[_commitment], used for storage proofs
    */
    function reassignmentSlot(bytes32 _commitment) public pure returns (bytes32) {
        return keccak256(abi.encode(_commitment, REASSIGNMENTS_SLOT));
    }

    function getChainId() internal pure returns (uint256 id) {
        // solhint-disable-next-line no-inline-assembly
        assembly { id := chainid() }
    }

    // --- notes ---

    /**
    * @dev creates notes without consuming any, e.g. the initial state of a contract. Restricted to issuers.
    * @param _outputs the new notes' inner hashes, OUTPUT_SIZE bytes each
    * @param _issuanceId unique id chosen by the issuer, so the same issuance can't be applied twice
    * @param _encryptedNotes encrypted contents of the new notes for their viewers (may be empty)
    * @return txId the id of the issuance
    */
    function issue(bytes memory _outputs, bytes32 _issuanceId, bytes memory _encryptedNotes) public returns (bytes32 txId) {
        require(isIssuer[msg.sender], 'Caller is not an issuer');
        bytes32[] memory noNullifiers = new bytes32[](0);
        bytes32[] memory outputs = commitmentsOf(_outputs);
        // the issuance id takes the place of the nullifiers in the transaction id
        txId = issuanceTransactionId(domainId, _issuanceId, outputs);
        recordTransaction(txId, _issuanceId, noNullifiers, outputs, _encryptedNotes);
    }

    function issuanceTransactionId(bytes32 _domain, bytes32 _issuanceId, bytes32[] memory _outputs) public pure returns (bytes32) {
        return keccak256(abi.encode(TRANSACTION_TAG, _domain, _issuanceId, _outputs));
    }

    function transactionIdOf(bytes32 _domain, bytes32[] memory _nullifiers, bytes32[] memory _outputs) public pure returns (bytes32) {
        return keccak256(abi.encode(TRANSACTION_TAG, _domain, _nullifiers, _outputs));
    }

    /**
    * @dev applies a state transition: consumes the input notes and creates the output notes.
    * The caller must own every input note. The transaction id is derived from the input nullifiers, so the same
    * transaction can't be executed twice, on this ledger or any other.
    * @param _inputs the consumed notes, INPUT_SIZE bytes each: origin, owner, secretHash
    * @param _outputs the created notes' inner hashes, OUTPUT_SIZE bytes each
    * @param _encryptedNotes encrypted contents of the created notes for their viewers (may be empty)
    * @return txId the id of the transaction
    */
    function execute(bytes memory _inputs, bytes memory _outputs, bytes memory _encryptedNotes) public returns (bytes32 txId) {
        require(_inputs.length > 0 && _inputs.length % INPUT_SIZE == 0, 'Invalid inputs');
        uint256 inputCount = _inputs.length / INPUT_SIZE;
        bytes32[] memory consumed = new bytes32[](inputCount);
        bytes32[] memory nullifierList = new bytes32[](inputCount);
        for (uint256 i = 0; i < inputCount; i++) {
            (bytes32 commitment, address noteOwner) = inputCommitment(_inputs, i);
            require(noteOwner == msg.sender, 'Caller does not own an input note');
            require(noteStatus[commitment] == NoteStatus.Active, 'Input note is not active on this ledger');
            bytes32 nullifier = nullifierOf(commitment);
            // can't fail for an active note, kept as a direct check of the invariant
            require(!nullifiers[nullifier], 'Input note was already consumed');
            // can't happen between honest ledgers either: refuse to spend what another ledger reported as spent
            require(reportedNullifiers[nullifier] == bytes32(0), 'Input note was consumed on another ledger');
            nullifiers[nullifier] = true;
            noteStatus[commitment] = NoteStatus.Consumed;
            consumed[i] = commitment;
            nullifierList[i] = nullifier;
        }
        bytes32[] memory outputs = commitmentsOf(_outputs);
        txId = transactionIdOf(domainId, nullifierList, outputs);
        for (uint256 i = 0; i < inputCount; i++) {
            emit NoteConsumed(consumed[i], nullifierList[i], txId);
        }
        recordTransaction(txId, bytes32(0), nullifierList, outputs, _encryptedNotes);
    }

    function recordTransaction(bytes32 _txId, bytes32 _issuanceId, bytes32[] memory _nullifiers, bytes32[] memory _outputs,
        bytes memory _encryptedNotes) internal {
        require(!transactions[_txId], 'Transaction was already executed');
        transactions[_txId] = true;
        for (uint256 i = 0; i < _outputs.length; i++) {
            require(noteStatus[_outputs[i]] == NoteStatus.Unknown, 'Output note already exists');
            noteStatus[_outputs[i]] = NoteStatus.Active;
            noteLocation[_outputs[i]] = domainId;
            emit NoteCreated(_outputs[i], _txId);
        }
        emit TransactionExecuted(_txId, _issuanceId, _nullifiers, _outputs);
        if (_encryptedNotes.length > 0) emit EncryptedNotes(_txId, _encryptedNotes);
    }

    /**
    * @dev moves an active note to another trusted ledger. The note is no longer usable here.
    * If the target ledger is on the same chain, it receives the note in the same transaction (see
    * acceptLocalReassignment), so the note is never in flight. If it's on another chain, the target ledger activates
    * the note later with importNote() and a storage proof of the reassignment.
    * @param _input packed opening of the note (INPUT_SIZE bytes)
    */
    function reassign(bytes memory _input, uint256 _targetChainId, address _targetLedger) public {
        require(_input.length == INPUT_SIZE, 'Invalid input');
        (bytes32 commitment, address noteOwner) = inputCommitment(_input, 0);
        require(noteOwner == msg.sender, 'Caller does not own the note');
        require(noteStatus[commitment] == NoteStatus.Active, 'Note is not active on this ledger');
        bytes32 targetDomain = domainOf(_targetChainId, _targetLedger);
        require(trustedLedgers[targetDomain], 'Target ledger is not trusted');

        uint256 hop = noteHop[commitment] + 1;
        noteHop[commitment] = hop;
        noteStatus[commitment] = NoteStatus.ReassignedOut;
        reassignments[commitment] = reassignmentValue(targetDomain, hop);
        updateLocation(commitment, targetDomain, hop);
        emit NoteReassigned(commitment, targetDomain, hop);

        // same chain: hand the note over directly (all state is updated above, before the external call)
        if (_targetChainId == getChainId()) {
            NoteLedger(_targetLedger).acceptLocalReassignment(commitment, hop);
        }
    }

    /**
    * @dev called by a trusted ledger on the same chain from reassign() to hand over a note. The caller's own
    * storage is read back to check the reassignment, so only a genuine reassignment to this ledger is accepted.
    */
    function acceptLocalReassignment(bytes32 _commitment, uint256 _hop) external {
        bytes32 srcDomain = domainOf(getChainId(), msg.sender);
        require(trustedLedgers[srcDomain], 'Src ledger is not trusted');
        requireImportable(_commitment, _hop);
        require(NoteLedger(msg.sender).reassignments(_commitment) == reassignmentValue(domainId, _hop), 'Invalid reassignment');
        activateImported(_commitment, srcDomain, _hop, block.number);
    }

    function requireImportable(bytes32 _commitment, uint256 _hop) internal view {
        NoteStatus status = noteStatus[_commitment];
        require(status == NoteStatus.Unknown || status == NoteStatus.ReassignedOut, 'Note is active or consumed on this ledger');
        // every reassignment increases the hop, so an old reassignment can't be imported again
        require(_hop > noteHop[_commitment], 'Reassignment was already imported');
    }

    function activateImported(bytes32 _commitment, bytes32 _srcDomain, uint256 _hop, uint256 _srcBlockNumber) internal {
        noteHop[_commitment] = _hop;
        noteStatus[_commitment] = NoteStatus.Active;
        updateLocation(_commitment, domainId, _hop);
        emit NoteImported(_commitment, _srcDomain, _hop, _srcBlockNumber);
    }

    function updateLocation(bytes32 _commitment, bytes32 _domain, uint256 _hop) internal {
        if (_hop >= noteLocationHop[_commitment]) {
            noteLocation[_commitment] = _domain;
            noteLocationHop[_commitment] = _hop;
        }
    }

    /**
    * @dev activates a note that a trusted ledger on another chain reassigned to this ledger.
    * @param _commitment the note's commitment
    * @param _srcChainId chain id of the ledger the note comes from
    * @param _srcLedger address of the ledger the note comes from
    * @param _hop hop number of the reassignment
    * @param _srcBlockNumber src chain block whose state root (verified by the relay) the proofs refer to
    * @param _rlpAccount rlp encoded account of the src ledger at that block
    * @param _accountProof rlp encoded list of state trie nodes leading to the src ledger's account
    * @param _storageProof rlp encoded list of storage trie nodes leading to reassignments[_commitment]
    */
    function importNote(bytes32 _commitment, uint256 _srcChainId, address _srcLedger, uint256 _hop, uint256 _srcBlockNumber,
        bytes memory _rlpAccount, bytes memory _accountProof, bytes memory _storageProof) public {
        require(_srcChainId != getChainId(), 'Notes from the same chain are handed over by reassign');
        bytes32 srcDomain = domainOf(_srcChainId, _srcLedger);
        require(trustedLedgers[srcDomain], 'Src ledger is not trusted');
        requireImportable(_commitment, _hop);

        // reassignments[_commitment] in the src ledger's storage names this ledger and this hop
        bytes32 storageRoot = verifiedStorageRoot(_srcChainId, _srcLedger, _srcBlockNumber, _rlpAccount, _accountProof);
        require(storageSlotEquals(storageRoot, reassignmentSlot(_commitment), uint256(reassignmentValue(domainId, _hop)), _storageProof), 'Invalid reassignment proof');

        activateImported(_commitment, srcDomain, _hop, _srcBlockNumber);
    }

    // --- registry ---

    /**
    * @dev records a transaction that a trusted remote ledger executed: its nullifiers become spent here too, and its
    * output notes are known to live on that ledger. Anyone can report, the storage proof is what makes a report valid.
    * The transaction id commits to the nullifiers and outputs, so one proof of transactions[txId] covers all of them.
    * @param _chainId chain id of the remote ledger
    * @param _ledger address of the remote ledger
    * @param _issuanceId issuance id if the transaction is an issuance (no nullifiers), 0 otherwise
    * @param _nullifiers the transaction's nullifiers, as emitted in its TransactionExecuted event
    * @param _outputs the transaction's output commitments, as emitted in its TransactionExecuted event
    * @param _blockNumber block of the remote chain (verified by the relay) the proof refers to
    * @param _proof rlp list of [rlp encoded account, account proof nodes, storage proof nodes of transactions[txId]]
    * @return txId the reported transaction id
    */
    function reportTransaction(uint256 _chainId, address _ledger, bytes32 _issuanceId, bytes32[] memory _nullifiers,
        bytes32[] memory _outputs, uint256 _blockNumber, bytes memory _proof) public returns (bytes32 txId) {
        bytes32 remoteDomain = trustedRemoteDomain(_chainId, _ledger);
        if (_nullifiers.length == 0) {
            txId = issuanceTransactionId(remoteDomain, _issuanceId, _outputs);
        } else {
            require(_issuanceId == bytes32(0), 'Only issuances have an issuance id');
            txId = transactionIdOf(remoteDomain, _nullifiers, _outputs);
        }
        require(reportedTransactions[txId] == bytes32(0), 'Transaction was already reported');
        requireRemoteTransaction(_chainId, _ledger, txId, _blockNumber, _proof);

        reportedTransactions[txId] = remoteDomain;
        for (uint256 i = 0; i < _nullifiers.length; i++) {
            recordReportedNullifier(_nullifiers[i], remoteDomain);
        }
        for (uint256 i = 0; i < _outputs.length; i++) {
            // outputs start on the ledger that created them; a later reported move takes precedence
            if (noteLocation[_outputs[i]] == bytes32(0)) noteLocation[_outputs[i]] = remoteDomain;
        }
        emit TransactionReported(txId, remoteDomain, _blockNumber);
    }

    /**
    * @dev records that a trusted remote ledger moved a note to `_targetDomain`, so this ledger knows where it lives.
    * @param _proof rlp list of [rlp encoded account, account proof nodes, storage proof nodes of reassignments[_commitment]]
    */
    function reportReassignment(uint256 _chainId, address _ledger, bytes32 _commitment, bytes32 _targetDomain, uint256 _hop,
        uint256 _blockNumber, bytes memory _proof) public {
        bytes32 remoteDomain = trustedRemoteDomain(_chainId, _ledger);
        require(_hop > noteLocationHop[_commitment], 'Reassignment is not newer than the known location');
        requireRemoteReassignment(_chainId, _ledger, _commitment, reassignmentValue(_targetDomain, _hop), _blockNumber, _proof);

        updateLocation(_commitment, _targetDomain, _hop);
        emit ReassignmentReported(_commitment, remoteDomain, _targetDomain, _hop);
    }

    function recordReportedNullifier(bytes32 _nullifier, bytes32 _remoteDomain) internal {
        bytes32 firstDomain = reportedNullifiers[_nullifier];
        if (firstDomain == bytes32(0) && nullifiers[_nullifier]) firstDomain = domainId;
        if (firstDomain == bytes32(0)) {
            reportedNullifiers[_nullifier] = _remoteDomain;
        } else if (firstDomain != _remoteDomain) {
            // the same note was consumed on two ledgers: keep the first, record the conflict as evidence
            conflictingNullifiers[_nullifier] = true;
            emit DoubleSpendDetected(_nullifier, firstDomain, _remoteDomain);
        }
    }

    /**
    * @return whether the note with this nullifier was consumed on this ledger or on a ledger that reported it
    */
    function isNullifierSpent(bytes32 _nullifier) public view returns (bool) {
        return nullifiers[_nullifier] || reportedNullifiers[_nullifier] != bytes32(0);
    }

    /**
    * @return whether the transaction was executed on this ledger or on a ledger that reported it
    */
    function isTransactionKnown(bytes32 _txId) public view returns (bool) {
        return transactions[_txId] || reportedTransactions[_txId] != bytes32(0);
    }

    function transactionSlot(bytes32 _txId) public pure returns (bytes32) {
        return keccak256(abi.encode(_txId, TRANSACTIONS_SLOT));
    }

    // --- remote state proofs ---

    /**
    * @dev checks that the remote ledger executed `_txId`: by reading its storage directly if it's on this chain
    * (`_blockNumber` and `_proof` are ignored then), otherwise with a storage proof against a relay-verified block
    */
    function requireRemoteTransaction(uint256 _chainId, address _ledger, bytes32 _txId, uint256 _blockNumber, bytes memory _proof) internal view {
        if (_chainId == getChainId()) {
            require(NoteLedger(_ledger).transactions(_txId), 'Transaction was not executed on the remote ledger');
            return;
        }
        GetProofLib.GetProof memory proof = GetProofLib.parseProof(_proof);
        bytes32 storageRoot = verifiedStorageRoot(_chainId, _ledger, _blockNumber, proof.account, proof.accountProof);
        require(storageSlotEquals(storageRoot, transactionSlot(_txId), 1, proof.storageProofs), 'Invalid transaction proof');
    }

    /**
    * @dev checks that reassignments[_commitment] of the remote ledger is `_value`, directly or with a storage proof
    */
    function requireRemoteReassignment(uint256 _chainId, address _ledger, bytes32 _commitment, bytes32 _value, uint256 _blockNumber,
        bytes memory _proof) internal view {
        if (_chainId == getChainId()) {
            require(NoteLedger(_ledger).reassignments(_commitment) == _value, 'Invalid reassignment');
            return;
        }
        GetProofLib.GetProof memory proof = GetProofLib.parseProof(_proof);
        bytes32 storageRoot = verifiedStorageRoot(_chainId, _ledger, _blockNumber, proof.account, proof.accountProof);
        require(storageSlotEquals(storageRoot, reassignmentSlot(_commitment), uint256(_value), proof.storageProofs), 'Invalid reassignment proof');
    }

    function trustedRemoteDomain(uint256 _chainId, address _ledger) internal view returns (bytes32 remoteDomain) {
        remoteDomain = domainOf(_chainId, _ledger);
        require(trustedLedgers[remoteDomain], 'Remote ledger is not trusted');
    }

    /**
    * @dev verifies the remote ledger's account against the state root of a relay-verified block of its chain
    * @return the remote ledger's storage root at that block
    */
    function verifiedStorageRoot(uint256 _chainId, address _ledger, uint256 _blockNumber, bytes memory _rlpAccount,
        bytes memory _accountProof) internal view returns (bytes32) {
        address relay = relays[_chainId];
        require(relay != address(0), 'No relay for the src chain');
        bytes32 stateRoot = RelayContract(relay).getStateRoot(_blockNumber);
        require(stateRoot != bytes32(0), 'Src chain block is not verified by the relay');
        require(MerklePatriciaProof.verify(_rlpAccount, GetProofLib.encodedAddress(_ledger), _accountProof, stateRoot), 'Invalid account proof');
        return GetProofLib.parseAccount(_rlpAccount).storageHash;
    }

    function storageSlotEquals(bytes32 _storageRoot, bytes32 _slot, uint256 _value, bytes memory _storageProof) internal pure returns (bool) {
        bytes memory path = GetProofLib.triePath(abi.encodePacked(_slot));
        return MerklePatriciaProof.verify(RLPWriter.encodeUint(_value), path, _storageProof, _storageRoot);
    }

    // --- packed notes ---

    /**
    * @dev commitment and owner of the `_index`-th consumed note (origin, owner, secretHash)
    */
    function inputCommitment(bytes memory _inputs, uint256 _index) internal pure returns (bytes32 commitment, address noteOwner) {
        uint256 offset = _index * INPUT_SIZE;
        bytes32 origin = wordAt(_inputs, offset);
        noteOwner = address(uint160(uint256(wordAt(_inputs, offset + 32))));
        commitment = commitmentOf(origin, noteInnerHash(noteOwner, wordAt(_inputs, offset + 64)));
    }

    /**
    * @dev commitments of the created notes; the origin is always this ledger, so two ledgers can't create the same note
    */
    function commitmentsOf(bytes memory _outputs) internal view returns (bytes32[] memory outputs) {
        require(_outputs.length % OUTPUT_SIZE == 0, 'Invalid outputs');
        outputs = new bytes32[](_outputs.length / OUTPUT_SIZE);
        for (uint256 i = 0; i < outputs.length; i++) {
            outputs[i] = commitmentOf(domainId, wordAt(_outputs, i * OUTPUT_SIZE));
        }
    }

    function wordAt(bytes memory data, uint256 position) internal pure returns (bytes32 word) {
        // solhint-disable-next-line no-inline-assembly
        assembly { word := mload(add(add(data, 32), position)) }
    }
}
