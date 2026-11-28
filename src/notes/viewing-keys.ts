import * as crypto from 'crypto';
import { ethers } from 'ethers';
import { NoteLedger } from '../../src-gen/types';
import {
    Note, NoteOpening, commitmentOf, dataHashOf, noteInnerHash, withOrigin,
} from './note-ledger';

/**
 * Privacy keys for NoteLedger: notes are created on a public chain as bare commitments, and their full contents
 * (owner, type, payload, salt) are published encrypted for the parties allowed to read them.
 *
 * Every party that may read notes has a viewing key: a secp256k1 key pair separate from its account key. The public
 * half is registered on the ledger (NoteLedger.registerViewingKey). A note is sealed in an envelope:
 *
 *   - its contents are encrypted once with a random content key (AES-256-GCM),
 *   - the content key is wrapped for every viewer: ECDH between a fresh ephemeral key and the viewer's public key,
 *     HKDF-SHA256, AES-256-GCM.
 *
 * Viewers find their wraps by trial decryption, so an envelope doesn't reveal who can read it.
 * The ledger can't check envelopes: a viewer accepts decrypted contents only if they hash to the note's commitment.
 *
 * Wire format (RLP): envelope = [version, iv, ciphertext, [[ephemeralPublicKey, iv, wrappedKey], ...]]
 * The EncryptedNotes event of a transaction carries RLP [envelope of output 0, envelope of output 1, ...].
 */

const { RLP, keccak256, defaultAbiCoder } = ethers.utils;

const ENVELOPE_VERSION = '0x01';
const HKDF_INFO = Buffer.from('NoteLedger viewing key v1');
const AAD = Buffer.from('NoteLedger note v1');

export type ViewingKey = {
    privateKey: string;
    // compressed secp256k1 public key, as registered on the ledger
    publicKey: string;
};

/**
 * a note decrypted by a viewer and checked against its commitment
 */
export type ViewedNote = NoteOpening & {
    commitment: string;
    payload: string;
};

function compressedPublicKey(ecdh: crypto.ECDH): Buffer {
    return Buffer.from(ecdh.getPublicKey('hex', 'compressed'), 'hex');
}

export function viewingKeyFromPrivateKey(privateKey: string): ViewingKey {
    const ecdh = crypto.createECDH('secp256k1');
    ecdh.setPrivateKey(Buffer.from(ethers.utils.arrayify(privateKey)));
    return { privateKey, publicKey: ethers.utils.hexlify(compressedPublicKey(ecdh)) };
}

export function generateViewingKey(): ViewingKey {
    return viewingKeyFromPrivateKey(ethers.utils.hexlify(crypto.randomBytes(32)));
}

/**
 * derives a viewing key from an account's signature, so it doesn't need to be stored separately.
 * The signature must stay secret: anyone with it can read the account's notes.
 */
export async function deriveViewingKey(signer: ethers.Signer, ledgerDomain: string): Promise<ViewingKey> {
    const signature = await signer.signMessage(`NoteLedger viewing key for ledger ${ledgerDomain}`);
    return viewingKeyFromPrivateKey(keccak256(signature));
}

function aesGcmEncrypt(key: Buffer, plaintext: Buffer) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(AAD);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    return { iv, ciphertext };
}

function aesGcmDecrypt(key: Buffer, iv: Buffer, data: Buffer): Buffer | undefined {
    try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAAD(AAD);
        decipher.setAuthTag(data.subarray(data.length - 16));
        return Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]);
    } catch (e) {
        // wrong key or tampered data
        return undefined;
    }
}

function wrapKey(sharedSecret: Buffer, ephemeralPublicKey: Buffer): Buffer {
    return Buffer.from(crypto.hkdfSync('sha256', sharedSecret, ephemeralPublicKey, HKDF_INFO, 32));
}

const CONTENT_TYPES = ['bytes32', 'address', 'bytes32', 'bytes32', 'bytes32', 'bytes'];

function encodeNoteContents(note: NoteOpening): Buffer {
    if (note.payload === undefined) throw new Error('A note needs its payload to be sealed');
    return Buffer.from(ethers.utils.arrayify(defaultAbiCoder.encode(
        CONTENT_TYPES,
        [note.origin, note.owner, note.noteType, note.dataHash, note.salt, note.payload],
    )));
}

function decodeNoteContents(data: Buffer): NoteOpening | undefined {
    try {
        const [origin, owner, noteType, dataHash, salt, payload] = defaultAbiCoder.decode(CONTENT_TYPES, data);
        return {
            origin, owner, noteType, dataHash, salt, payload,
        };
    } catch (e) {
        return undefined;
    }
}

/**
 * encrypts a note's contents (including its origin) for the given viewing public keys
 */
export function sealNote(note: NoteOpening, viewerPublicKeys: string[]): string {
    const contentKey = crypto.randomBytes(32);
    const content = aesGcmEncrypt(contentKey, encodeNoteContents(note));
    const wraps = viewerPublicKeys.map((publicKey) => {
        const ephemeral = crypto.createECDH('secp256k1');
        ephemeral.generateKeys();
        const ephemeralPublicKey = compressedPublicKey(ephemeral);
        const shared = ephemeral.computeSecret(Buffer.from(ethers.utils.arrayify(publicKey)));
        const wrapped = aesGcmEncrypt(wrapKey(shared, ephemeralPublicKey), contentKey);
        return [ethers.utils.hexlify(ephemeralPublicKey), ethers.utils.hexlify(wrapped.iv), ethers.utils.hexlify(wrapped.ciphertext)];
    });
    return RLP.encode([ENVELOPE_VERSION, ethers.utils.hexlify(content.iv), ethers.utils.hexlify(content.ciphertext), wraps]);
}

/**
 * encrypts the output notes of a transaction on the ledger of `ledgerDomain`, in output order, for the
 * `encryptedNotes` argument of NoteLedger.execute / issue. Each note is sealed for the given viewers.
 */
export function sealNotes(notes: Note[], ledgerDomain: string, viewerPublicKeys: string[]): string {
    if (notes.length === 0) return '0x';
    return RLP.encode(notes.map((note) => sealNote(withOrigin(note, ledgerDomain), viewerPublicKeys)));
}

/**
 * decrypts an envelope with a viewing key. Returns undefined if the key is not among its viewers or the envelope
 * is malformed. The result is NOT yet checked against a commitment, use openNote for that.
 */
export function openEnvelope(envelope: string, viewingKey: ViewingKey): NoteOpening | undefined {
    let decoded: any;
    try {
        decoded = RLP.decode(envelope);
    } catch (e) {
        return undefined;
    }
    if (!Array.isArray(decoded) || decoded.length !== 4 || decoded[0] !== ENVELOPE_VERSION || !Array.isArray(decoded[3])) return undefined;
    const [, iv, ciphertext, wraps] = decoded;
    const ecdh = crypto.createECDH('secp256k1');
    ecdh.setPrivateKey(Buffer.from(ethers.utils.arrayify(viewingKey.privateKey)));

    const contentKey = wraps.map((wrap: any) => {
        if (!Array.isArray(wrap) || wrap.length !== 3) return undefined;
        try {
            const ephemeralPublicKey = Buffer.from(ethers.utils.arrayify(wrap[0]));
            const shared = ecdh.computeSecret(ephemeralPublicKey);
            return aesGcmDecrypt(wrapKey(shared, ephemeralPublicKey), Buffer.from(ethers.utils.arrayify(wrap[1])), Buffer.from(ethers.utils.arrayify(wrap[2])));
        } catch (e) {
            return undefined;
        }
    }).find((key: Buffer | undefined) => key !== undefined);
    if (!contentKey) return undefined;

    const contents = aesGcmDecrypt(contentKey, Buffer.from(ethers.utils.arrayify(iv)), Buffer.from(ethers.utils.arrayify(ciphertext)));
    return contents ? decodeNoteContents(contents) : undefined;
}

/**
 * decrypts an envelope and checks it against the note's commitment. Returns undefined unless the contents are
 * exactly the committed note, so a forged or swapped envelope is ignored.
 * @param expectedOrigin if given, the note must have been created on the ledger of this domain
 */
export function openNote(envelope: string, viewingKey: ViewingKey, commitment: string, expectedOrigin?: string): ViewedNote | undefined {
    const note = openEnvelope(envelope, viewingKey);
    if (!note || note.payload === undefined) return undefined;
    if (expectedOrigin && note.origin !== expectedOrigin) return undefined;
    if (dataHashOf(note.payload) !== note.dataHash) return undefined;
    if (commitmentOf(note.origin, noteInnerHash(note)) !== commitment) return undefined;
    return { ...note, commitment, payload: note.payload };
}

/**
 * viewing public keys the notes owned by `owners` must be sealed for on `ledger`: the owners' and the auditors'.
 * Throws if an owner or auditor has no registered viewing key, so no note is created that they can't read.
 */
export async function viewersOf(ledger: NoteLedger, owners: string[]): Promise<string[]> {
    const accounts = Array.from(new Set([...owners, ...(await ledger.getAuditors())].map((a) => ethers.utils.getAddress(a))));
    const keys = await Promise.all(accounts.map((account) => ledger.viewingKeys(account)));
    keys.forEach((key, i) => {
        if (key === '0x') throw new Error(`${accounts[i]} has no viewing key registered on ledger ${ledger.address}`);
    });
    return keys;
}

/**
 * shares an existing note with further viewers on `ledger`, e.g. the auditors of the ledger a note moved to.
 * Needs the note's full opening, so only parties who can read the note can share it.
 */
export async function shareNote(ledger: NoteLedger, note: NoteOpening, viewerPublicKeys: string[], commitment: string) {
    const tx = await ledger.shareNote(commitment, sealNote(note, viewerPublicKeys));
    return tx.wait();
}

export type ViewedTransaction = {
    txId: string;
    blockNumber: number;
    // commitments of the consumed notes; their contents are in `notes` if this viewer could read them
    consumed: string[];
    // commitments of the created notes
    created: string[];
};

export type LedgerView = {
    // every note this viewer can read, by commitment
    notes: Map<string, ViewedNote>;
    transactions: ViewedTransaction[];
};

/**
 * Reads a ledger with a viewing key: decrypts every note created on it (EncryptedNotes) or shared on it (NoteShared)
 * that the key can open, and lists every transaction with the notes it consumed and created.
 */
export async function scanLedger(ledger: NoteLedger, viewingKey: ViewingKey, fromBlock = 0, toBlock: number | string = 'latest'): Promise<LedgerView> {
    const domain = await ledger.domainId();
    const [executed, encrypted, shared, consumedEvents] = await Promise.all([
        ledger.queryFilter(ledger.filters.TransactionExecuted(null), fromBlock, toBlock),
        ledger.queryFilter(ledger.filters.EncryptedNotes(null), fromBlock, toBlock),
        ledger.queryFilter(ledger.filters.NoteShared(null, null), fromBlock, toBlock),
        ledger.queryFilter(ledger.filters.NoteConsumed(null, null, null), fromBlock, toBlock),
    ]);
    const notes = new Map<string, ViewedNote>();

    // notes created here: the i-th envelope belongs to the i-th output of the transaction
    const outputsByTx = new Map(executed.map((e) => [e.args.txId, e.args.outputs as string[]]));
    encrypted.forEach((e) => {
        const outputs = outputsByTx.get(e.args.txId) || [];
        let envelopes: string[] = [];
        try {
            envelopes = RLP.decode(e.args.data) as string[];
        } catch (err) {
            return;
        }
        if (!Array.isArray(envelopes)) return;
        envelopes.forEach((envelope, i) => {
            if (i >= outputs.length || typeof envelope !== 'string') return;
            const note = openNote(envelope, viewingKey, outputs[i], domain);
            if (note) notes.set(note.commitment, note);
        });
    });

    // notes shared here, which may have been created on another ledger
    shared.forEach((e) => {
        if (notes.has(e.args.commitment)) return;
        const note = openNote(e.args.data, viewingKey, e.args.commitment);
        if (note) notes.set(note.commitment, note);
    });

    const consumedByTx = new Map<string, string[]>();
    consumedEvents.forEach((e) => {
        consumedByTx.set(e.args.txId, [...(consumedByTx.get(e.args.txId) || []), e.args.commitment]);
    });
    const transactions = executed.map((e) => ({
        txId: e.args.txId,
        blockNumber: e.blockNumber,
        consumed: consumedByTx.get(e.args.txId) || [],
        created: e.args.outputs as string[],
    }));
    return { notes, transactions };
}
