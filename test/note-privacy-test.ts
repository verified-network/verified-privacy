import { expect } from 'chai';
import { JsonRpcProvider, TransactionReceipt } from '@ethersproject/providers';
import { BigNumber, ethers } from 'ethers';
import { logger } from '../src/utils/logger';
import { TestCLI, getTestAttester, expectRevert } from './test-utils';
import {
    NoteLedger, NoteLedger__factory, RelayContract, RelayContract__factory,
} from '../src-gen/types';
import FileHandler from '../src/utils/fileHandler';
import { TxContractInteractionOptions } from '../src/cli/smart-sync';
import {
    Note, NoteOpening, createNote, encodeInputs, encodeOutputs, importNote, noteCommitment, noteTypeOf, withOrigin,
} from '../src/notes/note-ledger';
import {
    ViewingKey, generateViewingKey, sealNote, sealNotes, scanLedger, viewersOf, openNote, shareNote, deriveViewingKey,
} from '../src/notes/viewing-keys';

const strip = (hex: string) => hex.toLowerCase().replace(/^0x/, '');

/**
 * The ledger A on chain 1 has an auditor; fork B on chain 2 has its own auditor.
 */
describe('Privacy keys: encrypted notes on a public chain', async () => {
    let srcProvider: JsonRpcProvider;
    let targetProvider: JsonRpcProvider;
    let issuer: ethers.Wallet; // ledger owner and issuer on chain 1 (same key on chain 2)
    let issuerOnTarget: ethers.Wallet;
    let alice: ethers.Wallet;
    let bob: ethers.Wallet;
    let auditor: ethers.Wallet;
    let auditorB: ethers.Wallet;
    let ledger: NoteLedger;
    let forkB: NoteLedger;
    let relayOnTarget: RelayContract; // on chain 2, verifies chain 1 headers
    let domainA: string;
    let srcChainId: number;
    let targetChainId: number;
    const keys: { [name: string]: ViewingKey } = {};
    let issuanceCounter = 3000;

    const orderType = noteTypeOf('Order');
    const payload = (text: string) => ethers.utils.hexlify(ethers.utils.toUtf8Bytes(text));

    async function fund(provider: JsonRpcProvider, from: ethers.Wallet) {
        const wallet = ethers.Wallet.createRandom().connect(provider);
        await (await from.sendTransaction({ to: wallet.address, value: ethers.utils.parseEther('10') })).wait();
        return wallet;
    }

    // everything a transaction puts on chain: its calldata and its logs
    async function publicData(receipt: TransactionReceipt, provider: JsonRpcProvider): Promise<string> {
        const tx = await provider.getTransaction(receipt.transactionHash);
        return [tx.data, ...receipt.logs.map((l) => [l.data, ...l.topics].join(''))].join('').toLowerCase();
    }

    function expectHidden(onChain: string, note: Note, what: string) {
        expect(onChain.includes(strip(note.noteType)), `${what}: note type on chain`).to.be.false;
        expect(onChain.includes(strip(note.dataHash)), `${what}: payload hash on chain`).to.be.false;
        expect(onChain.includes(strip(note.salt)), `${what}: salt on chain`).to.be.false;
        expect(onChain.includes(strip(note.payload as string)), `${what}: payload on chain`).to.be.false;
    }

    async function issueTo(owner: string, text: string): Promise<{ note: NoteOpening, receipt: TransactionReceipt }> {
        issuanceCounter += 1;
        const note = createNote(owner, orderType, payload(text));
        const sealed = sealNotes([note], domainA, await viewersOf(ledger, [owner]));
        const receipt = await (await ledger.issue(encodeOutputs([note]), ethers.utils.hexZeroPad(ethers.utils.hexValue(issuanceCounter), 32), sealed)).wait();
        return { note: withOrigin(note, domainA), receipt };
    }

    before(async () => {
        const chainConfigs = new FileHandler(TestCLI.defaultTestConfigFile).getJSON<TxContractInteractionOptions>();
        if (!chainConfigs) {
            logger.error(`No config available under ${TestCLI.defaultTestConfigFile}`);
            process.exit(-1);
        }
        logger.setSettings({ minLevel: 'info', name: 'note-privacy-test.ts' });
        srcProvider = new ethers.providers.JsonRpcProvider({ url: chainConfigs.srcChainRpcUrl, timeout: BigNumber.from(chainConfigs.connectionTimeout).toNumber() });
        targetProvider = new ethers.providers.JsonRpcProvider({ url: chainConfigs.targetChainRpcUrl, timeout: BigNumber.from(chainConfigs.connectionTimeout).toNumber() });
        srcChainId = (await srcProvider.getNetwork()).chainId;
        targetChainId = (await targetProvider.getNetwork()).chainId;
        issuer = getTestAttester(srcProvider);
        issuerOnTarget = getTestAttester(targetProvider);
        alice = await fund(srcProvider, issuer);
        bob = await fund(srcProvider, issuer);
        auditor = await fund(srcProvider, issuer);
        auditorB = await fund(targetProvider, issuerOnTarget);

        ledger = await new NoteLedger__factory(issuer).deploy();
        forkB = await new NoteLedger__factory(issuerOnTarget).deploy();
        relayOnTarget = await new RelayContract__factory(issuerOnTarget).deploy(srcChainId);
        await Promise.all([ledger, forkB, relayOnTarget].map((c) => c.deployed()));
        domainA = await ledger.domainId();

        ['issuer', 'alice', 'bob', 'auditor', 'auditorB', 'outsider'].forEach((name) => { keys[name] = generateViewingKey(); });
        const register = async (l: NoteLedger, wallet: ethers.Wallet, key: ViewingKey) => (await l.connect(wallet).registerViewingKey(key.publicKey)).wait();
        await register(ledger, issuer, keys.issuer);
        await register(ledger, alice, keys.alice);
        await register(ledger, bob, keys.bob);
        await register(ledger, auditor, keys.auditor);
        await register(forkB, issuerOnTarget, keys.issuer);
        await register(forkB, auditorB, keys.auditorB);
        await (await ledger.setAuditor(auditor.address, true)).wait();
        await (await forkB.setAuditor(auditorB.address, true)).wait();

        await (await ledger.setTrustedLedger(targetChainId, forkB.address, true)).wait();
        await (await forkB.setTrustedLedger(srcChainId, ledger.address, true)).wait();
        await (await forkB.setRelay(srcChainId, relayOnTarget.address)).wait();
    });

    it('manages viewing keys and auditors', async () => {
        await expectRevert(ledger.callStatic.registerViewingKey('0x1234'), 'Invalid viewing key');
        await expectRevert(ledger.callStatic.registerViewingKey(ethers.utils.hexlify(ethers.utils.randomBytes(33)).replace(/^0x../, '0x05')), 'Invalid viewing key');
        expect(await ledger.viewingKeys(alice.address)).to.equal(keys.alice.publicKey);
        expect(await ledger.getAuditors()).to.deep.equal([auditor.address]);

        await expectRevert(ledger.connect(alice).setAuditor(alice.address, true, { gasLimit: 200000 }));
        const second = ethers.Wallet.createRandom().address;
        await (await ledger.setAuditor(second, true)).wait();
        expect(await ledger.getAuditors()).to.deep.equal([auditor.address, second]);
        await (await ledger.setAuditor(second, false)).wait();
        expect(await ledger.getAuditors()).to.deep.equal([auditor.address]);

        // notes can't be sealed for an owner without a viewing key, so nobody ends up with notes they can't read
        await viewersOf(ledger, [ethers.Wallet.createRandom().address]).then(() => expect.fail('expected an error'), (e) => expect(e.message).to.include('no viewing key'));
        // a viewing key can be derived from the account instead of stored separately
        const derived = await deriveViewingKey(alice, domainA);
        expect(derived).to.deep.equal(await deriveViewingKey(alice, domainA));
    });

    it('creates notes that reveal nothing on chain', async () => {
        const { note, receipt } = await issueTo(alice.address, 'buy 100 ACME @ 42.00');
        const onChain = await publicData(receipt, srcProvider);
        expectHidden(onChain, note, 'issuance');
        expect(onChain.includes(strip(alice.address)), 'owner on chain').to.be.false;
        // the ledger knows the note only by its commitment
        expect(onChain.includes(strip(noteCommitment(note)))).to.be.true;
    });

    it('lets the owner and the auditors read notes, and nobody else', async () => {
        const { note } = await issueTo(alice.address, 'sell 5 BOND-2030 @ 99.10');
        const commitment = noteCommitment(note);

        const asAlice = await scanLedger(ledger, keys.alice);
        const asAuditor = await scanLedger(ledger, keys.auditor);
        const asBob = await scanLedger(ledger, keys.bob);
        const asOutsider = await scanLedger(ledger, keys.outsider);

        expect(asAlice.notes.get(commitment)?.payload).to.equal(note.payload);
        expect(asAlice.notes.get(commitment)?.owner).to.equal(alice.address);
        expect(asAuditor.notes.get(commitment)?.payload).to.equal(note.payload);
        expect(asBob.notes.has(commitment)).to.be.false;
        expect(asOutsider.notes.size).to.equal(0);
        // everybody still sees that the transaction happened, only not what it contains
        expect(asOutsider.transactions.some((t) => t.created.includes(commitment))).to.be.true;
    });

    it('spends a note without revealing its contents, and the auditor can follow the whole transaction', async () => {
        const { note: order } = await issueTo(alice.address, 'order #7: buy 10 ACME');
        const fill = createNote(bob.address, noteTypeOf('Fill'), payload('order #7 filled by bob at 41.95'));
        const sealed = sealNotes([fill], domainA, await viewersOf(ledger, [bob.address]));
        const receipt = await (await ledger.connect(alice).execute(encodeInputs([order]), encodeOutputs([fill]), sealed)).wait();

        // the spend reveals the sender (alice) and which commitment she consumed, nothing about either note's contents
        const onChain = await publicData(receipt, srcProvider);
        expectHidden(onChain, order, 'consumed note');
        expectHidden(onChain, fill, 'created note');
        expect(onChain.includes(strip(bob.address)), 'new owner on chain').to.be.false;

        const orderCommitment = noteCommitment(order);
        const fillCommitment = noteCommitment(withOrigin(fill, domainA));
        const asAuditor = await scanLedger(ledger, keys.auditor);
        const tx = asAuditor.transactions.find((t) => t.consumed.includes(orderCommitment));
        expect(tx?.created).to.deep.equal([fillCommitment]);
        expect(asAuditor.notes.get(orderCommitment)?.payload).to.equal(order.payload);
        expect(asAuditor.notes.get(fillCommitment)?.owner).to.equal(bob.address);
        expect(asAuditor.notes.get(fillCommitment)?.payload).to.equal(fill.payload);

        // bob can read his new note; alice can't, it wasn't sealed for her
        expect((await scanLedger(ledger, keys.bob)).notes.get(fillCommitment)?.payload).to.equal(fill.payload);
        expect((await scanLedger(ledger, keys.alice)).notes.has(fillCommitment)).to.be.false;
    });

    it('ignores forged, swapped and tampered envelopes', async () => {
        const { note } = await issueTo(alice.address, 'genuine order');
        const commitment = noteCommitment(note);

        // a forged note with the same commitment claim: other payload, sealed for the auditor
        const forged = { ...note, payload: payload('forged order'), dataHash: ethers.utils.keccak256(payload('forged order')) };
        const forgedEnvelope = sealNote(forged, [keys.auditor.publicKey]);
        expect(openNote(forgedEnvelope, keys.auditor, commitment)).to.be.undefined;
        await (await ledger.connect(bob).shareNote(commitment, forgedEnvelope)).wait();
        expect((await scanLedger(ledger, keys.auditor)).notes.get(commitment)?.payload).to.equal(note.payload);

        // a genuine envelope of another note doesn't open for this commitment
        const { note: other } = await issueTo(alice.address, 'another order');
        const otherEnvelope = sealNote(other, [keys.auditor.publicKey]);
        expect(openNote(otherEnvelope, keys.auditor, commitment)).to.be.undefined;
        expect(openNote(otherEnvelope, keys.auditor, noteCommitment(other))?.payload).to.equal(other.payload);

        // one changed byte in the ciphertext breaks it (the envelope's framing stays valid)
        const genuine = sealNote(note, [keys.auditor.publicKey]);
        const [version, iv, ciphertext, wraps] = ethers.utils.RLP.decode(genuine);
        const bytes = ethers.utils.arrayify(ciphertext);
        bytes[0] = (bytes[0] + 1) % 256;
        const tampered = ethers.utils.RLP.encode([version, iv, ethers.utils.hexlify(bytes), wraps]);
        expect(openNote(tampered, keys.auditor, commitment)).to.be.undefined;
        expect(openNote(genuine, keys.auditor, commitment)?.payload).to.equal(note.payload);
    });

    it('shares a note with the auditors of the ledger it moves to', async () => {
        const { note } = await issueTo(issuer.address, 'position: 1000 ACME');
        const commitment = noteCommitment(note);
        await (await ledger.reassign(encodeInputs([note]), targetChainId, forkB.address)).wait();
        await importNote(forkB, relayOnTarget, srcProvider, ledger, commitment, [issuerOnTarget]);

        // B's auditor wasn't a viewer on A
        expect((await scanLedger(forkB, keys.auditorB)).notes.has(commitment)).to.be.false;

        // the owner shares the note on B with B's viewers
        await shareNote(forkB.connect(issuerOnTarget), note, await viewersOf(forkB, [issuer.address]), commitment);
        const asAuditorB = await scanLedger(forkB, keys.auditorB);
        expect(asAuditorB.notes.get(commitment)?.payload).to.equal(note.payload);
        expect(asAuditorB.notes.get(commitment)?.origin).to.equal(domainA);
        // A's auditor still can't read anything on B
        expect((await scanLedger(forkB, keys.auditor)).notes.size).to.equal(0);
    });
});
