import { JsonRpcProvider } from '@ethersproject/providers';
import {
    BigNumber, BigNumberish, BytesLike, ethers,
} from 'ethers';
import { NoteLedger, RelayContract } from '../../src-gen/types';
import { relaySrcBlock } from '../chain-proxy';
import { logger } from '../utils/logger';

/**
 * Off-chain counterpart of contracts/NoteLedger.sol: note commitments, nullifiers and packed openings,
 * and the storage proofs needed to move a note from one chain's ledger to another's.
 */

const {
    keccak256, defaultAbiCoder, hexZeroPad, hexConcat, RLP,
} = ethers.utils;

export const NOTE_TYPEHASH = keccak256(ethers.utils.toUtf8Bytes('Note(bytes32 origin,bytes32 innerHash)'));
export const NOTE_SECRET_TYPEHASH = keccak256(ethers.utils.toUtf8Bytes('NoteSecret(bytes32 noteType,bytes32 dataHash,bytes32 salt)'));
export const NULLIFIER_TAG = keccak256(ethers.utils.toUtf8Bytes('NoteLedger.nullifier'));
export const TRANSACTION_TAG = keccak256(ethers.utils.toUtf8Bytes('NoteLedger.transaction'));
export const REASSIGNMENTS_SLOT = 0;
export const TRANSACTIONS_SLOT = 1;

/**
 * A piece of contract state. The ledger only ever sees hashes of it; the payload itself reaches viewers only
 * encrypted (see viewing-keys.ts), which is why it's kept with the note.
 */
export type Note = {
    owner: string;
    noteType: string;
    dataHash: string;
    salt: string;
    // the payload whose hash is dataHash, if known
    payload?: string;
};

/**
 * A note together with the domain (chain id + ledger) that created it, which is part of its commitment.
 */
export type NoteOpening = Note & { origin: string };

export function domainOf(chainId: BigNumberish, ledgerAddress: string): string {
    return keccak256(defaultAbiCoder.encode(['uint256', 'address'], [chainId, ledgerAddress]));
}

export function noteTypeOf(name: string): string {
    return keccak256(ethers.utils.toUtf8Bytes(name));
}

/**
 * hash of an arbitrary note payload, e.g. the abi encoded fields of a contract's state entry
 */
export function dataHashOf(payload: BytesLike): string {
    return keccak256(payload);
}

export function randomSalt(): string {
    return ethers.utils.hexlify(ethers.utils.randomBytes(32));
}

export function createNote(owner: string, noteType: string, payload: BytesLike): Note {
    return {
        owner, noteType, dataHash: dataHashOf(payload), salt: randomSalt(), payload: ethers.utils.hexlify(payload),
    };
}

export function withOrigin(note: Note, origin: string): NoteOpening {
    return { ...note, origin };
}

/**
 * hash of a note's type, payload hash and salt: never revealed by the ledger
 */
export function noteSecretHash(note: Note): string {
    return keccak256(defaultAbiCoder.encode(['bytes32', 'bytes32', 'bytes32', 'bytes32'], [NOTE_SECRET_TYPEHASH, note.noteType, note.dataHash, note.salt]));
}

/**
 * hash of a note's owner and secret hash: what a transaction reveals about the notes it creates
 */
export function noteInnerHash(note: Note): string {
    return keccak256(defaultAbiCoder.encode(['address', 'bytes32'], [note.owner, noteSecretHash(note)]));
}

export function commitmentOf(origin: string, innerHash: string): string {
    return keccak256(defaultAbiCoder.encode(['bytes32', 'bytes32', 'bytes32'], [NOTE_TYPEHASH, origin, innerHash]));
}

export function noteCommitment(note: NoteOpening): string {
    return commitmentOf(note.origin, noteInnerHash(note));
}

export function nullifierOf(commitment: string): string {
    return keccak256(defaultAbiCoder.encode(['bytes32', 'bytes32'], [NULLIFIER_TAG, commitment]));
}

/**
 * id of a transaction executed on the ledger of `domain`, as computed by NoteLedger.execute
 */
export function transactionId(domain: string, inputs: NoteOpening[], outputs: Note[]): string {
    const nullifiers = inputs.map((n) => nullifierOf(noteCommitment(n)));
    const outputCommitments = outputs.map((n) => noteCommitment(withOrigin(n, domain)));
    return keccak256(defaultAbiCoder.encode(['bytes32', 'bytes32', 'bytes32[]', 'bytes32[]'], [TRANSACTION_TAG, domain, nullifiers, outputCommitments]));
}

/**
 * id of an issuance on the ledger of `domain`, as computed by NoteLedger.issue
 */
export function issuanceId(domain: string, issuance: string, outputs: Note[]): string {
    const outputCommitments = outputs.map((n) => noteCommitment(withOrigin(n, domain)));
    return keccak256(defaultAbiCoder.encode(['bytes32', 'bytes32', 'bytes32', 'bytes32[]'], [TRANSACTION_TAG, domain, issuance, outputCommitments]));
}

/**
 * packs consumed notes for NoteLedger.execute / reassign (96 bytes each: origin, owner, secret hash).
 * Reveals the owner, who sends the transaction anyway, but not the note's type or payload.
 */
export function encodeInputs(notes: NoteOpening[]): string {
    return hexConcat(notes.map((n) => hexConcat([n.origin, hexZeroPad(n.owner, 32), noteSecretHash(n)])));
}

/**
 * packs created notes for NoteLedger.execute / issue (32 bytes each: the inner hash). Reveals nothing about them.
 */
export function encodeOutputs(notes: Note[]): string {
    if (notes.length === 0) return '0x';
    return hexConcat(notes.map((n) => noteInnerHash(n)));
}

/**
 * storage slot of reassignments[commitment] in a NoteLedger
 */
export function reassignmentSlot(commitment: string): string {
    return keccak256(defaultAbiCoder.encode(['bytes32', 'uint256'], [commitment, REASSIGNMENTS_SLOT]));
}

export function reassignmentValue(targetDomain: string, hop: BigNumberish): string {
    return keccak256(defaultAbiCoder.encode(['bytes32', 'uint256'], [targetDomain, hop]));
}

export type ReassignmentProof = {
    blockNumber: number;
    rlpAccount: string;
    accountProof: string;
    storageProof: string;
};

function rlpQuantity(value: BigNumberish): string {
    const n = BigNumber.from(value);
    return n.isZero() ? '0x' : n.toHexString();
}

/**
 * re-encodes the proof nodes returned by eth_getProof as one rlp list, the format MerklePatriciaProof.verify expects
 */
function encodeProofNodes(nodes: string[]): string {
    return RLP.encode(nodes.map((node) => RLP.decode(node)));
}

/**
 * storage slot of transactions[txId] in a NoteLedger
 */
export function transactionSlot(txId: string): string {
    return keccak256(defaultAbiCoder.encode(['bytes32', 'uint256'], [txId, TRANSACTIONS_SLOT]));
}

/**
 * Builds a proof of one storage slot of `ledger` at `blockNumber`, using eth_getProof. Throws if the slot is empty.
 */
export async function buildSlotProof(provider: JsonRpcProvider, ledger: string, slot: string, blockNumber: number): Promise<ReassignmentProof> {
    const proof = await provider.send('eth_getProof', [ledger, [slot], ethers.utils.hexValue(blockNumber)]);
    const storageEntry = proof.storageProof[0];
    if (!storageEntry || BigNumber.from(storageEntry.value).isZero()) {
        throw new Error(`Slot ${slot} of ledger ${ledger} is empty at block ${blockNumber}`);
    }
    const rlpAccount = RLP.encode([rlpQuantity(proof.nonce), rlpQuantity(proof.balance), proof.storageHash, proof.codeHash]);
    return {
        blockNumber,
        rlpAccount,
        accountProof: encodeProofNodes(proof.accountProof),
        storageProof: encodeProofNodes(storageEntry.proof),
    };
}

/**
 * Builds the proof that `srcLedger` reassigned `commitment` at `blockNumber`, using eth_getProof on the src chain.
 */
export async function buildReassignmentProof(srcProvider: JsonRpcProvider, srcLedger: string, commitment: string, blockNumber: number): Promise<ReassignmentProof> {
    return buildSlotProof(srcProvider, srcLedger, reassignmentSlot(commitment), blockNumber);
}

/**
 * packs a slot proof into the single bytes argument of NoteLedger.reportTransaction / reportReassignment
 */
export function packProof(proof: ReassignmentProof): string {
    return RLP.encode([proof.rlpAccount, proof.accountProof, proof.storageProof]);
}

/**
 * a transaction as emitted by NoteLedger's TransactionExecuted event
 */
export type ExecutedTransaction = {
    txId: string;
    issuanceId: string;
    nullifiers: string[];
    outputs: string[];
};

/**
 * whether the remote ledger is on the registry's own chain. Then the registry reads its state directly and no
 * relayed block or storage proof is needed.
 */
async function onRegistryChain(registry: NoteLedger, remoteChainId: number): Promise<boolean> {
    return (await registry.provider.getNetwork()).chainId === remoteChainId;
}

/**
 * Reports a transaction that `remoteLedger` executed to `registry`, proven against `blockNumber` of the remote
 * chain. The block must already be verified by the registry's relay for that chain, unless both ledgers are on the
 * same chain.
 */
export async function reportTransaction(
    registry: NoteLedger,
    remoteProvider: JsonRpcProvider,
    remoteLedger: string,
    transaction: ExecutedTransaction,
    blockNumber: number,
) {
    const { chainId } = await remoteProvider.getNetwork();
    const proof = await onRegistryChain(registry, chainId)
        ? '0x'
        : packProof(await buildSlotProof(remoteProvider, remoteLedger, transactionSlot(transaction.txId), blockNumber));
    const tx = await registry.reportTransaction(chainId, remoteLedger, transaction.issuanceId, transaction.nullifiers, transaction.outputs, blockNumber, proof);
    return tx.wait();
}

/**
 * Reports the latest move of `commitment` away from `remoteLedger` to `registry`, proven against `blockNumber`.
 */
export async function reportReassignment(
    registry: NoteLedger,
    remoteProvider: JsonRpcProvider,
    remoteLedger: NoteLedger,
    commitment: string,
    blockNumber: number,
) {
    const { chainId } = await remoteProvider.getNetwork();
    const overrides = { blockTag: blockNumber };
    const [hop, value] = await Promise.all([remoteLedger.noteHop(commitment, overrides), remoteLedger.reassignments(commitment, overrides)]);
    // the stored value only reveals hash(targetDomain, hop): find the target among the registry's trusted ledgers' events
    const events = await remoteLedger.queryFilter(remoteLedger.filters.NoteReassigned(commitment, null, null), 0, blockNumber);
    const event = events.find((e) => e.args && reassignmentValue(e.args.targetDomain, e.args.hop) === value);
    if (!event || !event.args) throw new Error(`No reassignment event of ${commitment} matches the ledger's storage at block ${blockNumber}`);
    const proof = await onRegistryChain(registry, chainId)
        ? '0x'
        : packProof(await buildReassignmentProof(remoteProvider, remoteLedger.address, commitment, blockNumber));
    const tx = await registry.reportReassignment(chainId, remoteLedger.address, commitment, event.args.targetDomain, hop, blockNumber, proof);
    return tx.wait();
}

export type SyncResult = {
    blockNumber: number;
    reportedTransactions: number;
    reportedReassignments: number;
};

/**
 * Brings `registry` up to date with everything `remoteLedger` did: relays the latest remote block through `relay`
 * (signed by `attesters`) and reports every transaction and every note move the registry doesn't know yet.
 * For a remote ledger on the registry's own chain, pass no relay: its state is read directly.
 * Run it periodically (e.g. as a cron job) for each fork ledger; it is idempotent.
 */
export async function syncLedger(
    registry: NoteLedger,
    relay: RelayContract | undefined,
    remoteProvider: JsonRpcProvider,
    remoteLedger: NoteLedger,
    attesters: ethers.Signer[],
    fromBlock = 0,
): Promise<SyncResult> {
    const blockNumber = await remoteProvider.getBlockNumber();
    const result: SyncResult = { blockNumber, reportedTransactions: 0, reportedReassignments: 0 };

    const executedEvents = await remoteLedger.queryFilter(remoteLedger.filters.TransactionExecuted(null), fromBlock, blockNumber);
    const executed: ExecutedTransaction[] = executedEvents.filter((e) => e.args).map((e) => ({
        txId: e.args.txId, issuanceId: e.args.issuanceId, nullifiers: e.args.nullifiers, outputs: e.args.outputs,
    }));
    const reported = await Promise.all(executed.map((t) => registry.reportedTransactions(t.txId)));
    const unreported = executed.filter((_, i) => reported[i] === ethers.constants.HashZero);

    // only the latest move of a note is still in the remote ledger's storage
    const movedEvents = await remoteLedger.queryFilter(remoteLedger.filters.NoteReassigned(null, null, null), fromBlock, blockNumber);
    const latestMoves = new Map<string, BigNumber>();
    movedEvents.filter((e) => e.args).forEach((e) => {
        const previous = latestMoves.get(e.args.commitment);
        if (!previous || e.args.hop.gt(previous)) latestMoves.set(e.args.commitment, e.args.hop);
    });
    const moves = Array.from(latestMoves.entries());
    const knownHops = await Promise.all(moves.map(([commitment]) => registry.noteLocationHop(commitment)));
    const unreportedMoves = moves.filter(([, hop], i) => hop.gt(knownHops[i])).map(([commitment]) => commitment);

    if (unreported.length === 0 && unreportedMoves.length === 0) return result;
    if (!await onRegistryChain(registry, (await remoteProvider.getNetwork()).chainId)) {
        if (!relay) throw new Error('A relay is needed to sync a ledger on another chain');
        await relaySrcBlock(relay, remoteProvider, blockNumber, attesters);
    }
    // one report at a time: the reports are sent from the same account
    await unreported.reduce((previous, transaction) => previous.then(async () => {
        await reportTransaction(registry, remoteProvider, remoteLedger.address, transaction, blockNumber);
        result.reportedTransactions += 1;
    }), Promise.resolve());
    await unreportedMoves.reduce((previous, commitment) => previous.then(async () => {
        await reportReassignment(registry, remoteProvider, remoteLedger, commitment, blockNumber);
        result.reportedReassignments += 1;
    }), Promise.resolve());
    logger.info(`Synced ledger ${remoteLedger.address} up to block ${blockNumber}: ${result.reportedTransactions} transactions, ${result.reportedReassignments} moves`);
    return result;
}

/**
 * Imports a note that `srcLedger` (on the chain of `srcProvider`) reassigned to `targetLedger`:
 * relays the latest src block through `relay` (signed by `attesters`), proves the reassignment against it
 * and calls NoteLedger.importNote.
 */
export async function importNote(
    targetLedger: NoteLedger,
    relay: RelayContract,
    srcProvider: JsonRpcProvider,
    srcLedger: NoteLedger,
    commitment: string,
    attesters: ethers.Signer[],
) {
    const [srcChainId, hop, latestBlock] = await Promise.all([
        srcProvider.getNetwork().then((n) => n.chainId),
        srcLedger.noteHop(commitment),
        srcProvider.getBlockNumber(),
    ]);
    await relaySrcBlock(relay, srcProvider, latestBlock, attesters);
    const proof = await buildReassignmentProof(srcProvider, srcLedger.address, commitment, latestBlock);
    logger.debug(`Importing note ${commitment} (hop ${hop.toString()}) from block ${latestBlock}`);
    const tx = await targetLedger.importNote(commitment, srcChainId, srcLedger.address, hop, latestBlock, proof.rlpAccount, proof.accountProof, proof.storageProof);
    return tx.wait();
}
