import { expect } from 'chai';
import { JsonRpcProvider } from '@ethersproject/providers';
import { BigNumber, ethers } from 'ethers';
import { logger } from '../src/utils/logger';
import { TestCLI, getTestAttester, expectRevert } from './test-utils';
import {
    NoteLedger, NoteLedger__factory, RelayContract, RelayContract__factory,
} from '../src-gen/types';
import FileHandler from '../src/utils/fileHandler';
import { TxContractInteractionOptions } from '../src/cli/smart-sync';
import { relaySrcBlock } from '../src/chain-proxy';
import {
    Note, NoteOpening, createNote, domainOf, encodeInputs, encodeOutputs, importNote, noteCommitment, noteTypeOf,
    nullifierOf, transactionId, withOrigin, reassignmentSlot, buildReassignmentProof, issuanceId,
} from '../src/notes/note-ledger';

// NoteStatus enum of NoteLedger.sol
const ACTIVE = 1;
const CONSUMED = 2;
const REASSIGNED_OUT = 3;

/**
 * Chain 1 holds the source ledger, chain 2 holds two forks of it ("forkB" and "forkC"), each with its own ledger.
 * The relays let each chain verify the other's block headers.
 */
describe('Note ledger: commitments, nullifiers and single-home notes', async () => {
    let srcProvider: JsonRpcProvider;
    let targetProvider: JsonRpcProvider;
    let srcWallet: ethers.Wallet;
    let targetWallet: ethers.Wallet;
    let srcChainId: number;
    let targetChainId: number;
    let ledgerA: NoteLedger;
    let forkB: NoteLedger;
    let forkC: NoteLedger;
    let relayOnTarget: RelayContract; // on chain 2, verifies chain 1 headers
    let relayOnSrc: RelayContract; // on chain 1, verifies chain 2 headers
    let domainA: string;
    let domainB: string;
    let issuanceCounter = 0;

    const orderType = noteTypeOf('Order');
    const payload = (fields: any[]) => ethers.utils.defaultAbiCoder.encode(['string', 'uint256'], fields);

    // relays the latest chain 1 block to chain 2 and returns its number
    async function relayLatestSrcBlock(): Promise<number> {
        const block = await srcProvider.getBlockNumber();
        await relaySrcBlock(relayOnTarget, srcProvider, block, [targetWallet]);
        return block;
    }

    async function issue(ledger: NoteLedger, notes: Note[]): Promise<NoteOpening[]> {
        issuanceCounter += 1;
        await (await ledger.issue(encodeOutputs(notes), ethers.utils.hexZeroPad(ethers.utils.hexValue(issuanceCounter), 32), '0x')).wait();
        const origin = await ledger.domainId();
        return notes.map((n) => withOrigin(n, origin));
    }

    before(async () => {
        const chainConfigs = new FileHandler(TestCLI.defaultTestConfigFile).getJSON<TxContractInteractionOptions>();
        if (!chainConfigs) {
            logger.error(`No config available under ${TestCLI.defaultTestConfigFile}`);
            process.exit(-1);
        }
        logger.setSettings({ minLevel: 'info', name: 'note-ledger-test.ts' });
        srcProvider = new ethers.providers.JsonRpcProvider({ url: chainConfigs.srcChainRpcUrl, timeout: BigNumber.from(chainConfigs.connectionTimeout).toNumber() });
        targetProvider = new ethers.providers.JsonRpcProvider({ url: chainConfigs.targetChainRpcUrl, timeout: BigNumber.from(chainConfigs.connectionTimeout).toNumber() });
        srcChainId = (await srcProvider.getNetwork()).chainId;
        targetChainId = (await targetProvider.getNetwork()).chainId;
        expect(srcChainId, 'the test chains need distinct chain ids').to.not.equal(targetChainId);
        srcWallet = getTestAttester(srcProvider);
        targetWallet = getTestAttester(targetProvider);

        ledgerA = await new NoteLedger__factory(srcWallet).deploy();
        forkB = await new NoteLedger__factory(targetWallet).deploy();
        forkC = await new NoteLedger__factory(targetWallet).deploy();
        relayOnTarget = await new RelayContract__factory(targetWallet).deploy(srcChainId);
        relayOnSrc = await new RelayContract__factory(srcWallet).deploy(targetChainId);
        await Promise.all([ledgerA, forkB, forkC, relayOnTarget, relayOnSrc].map((c) => c.deployed()));

        domainA = await ledgerA.domainId();
        domainB = await forkB.domainId();
        expect(domainA).to.equal(domainOf(srcChainId, ledgerA.address));

        const setup = [
            await forkB.setRelay(srcChainId, relayOnTarget.address),
            await forkC.setRelay(srcChainId, relayOnTarget.address),
            await ledgerA.setRelay(targetChainId, relayOnSrc.address),
            await ledgerA.setTrustedLedger(targetChainId, forkB.address, true),
            await ledgerA.setTrustedLedger(targetChainId, forkC.address, true),
            await forkB.setTrustedLedger(srcChainId, ledgerA.address, true),
            await forkC.setTrustedLedger(srcChainId, ledgerA.address, true),
        ];
        await Promise.all(setup.map((tx) => tx.wait()));
    });

    it('issues notes, and the same issuance can not be applied twice', async () => {
        const note = createNote(srcWallet.address, orderType, payload(['order-1', 100]));
        const issuance = ethers.utils.hexZeroPad('0xabcdef', 32);
        await (await ledgerA.issue(encodeOutputs([note]), issuance, '0x')).wait();

        const commitment = noteCommitment(withOrigin(note, domainA));
        expect(await ledgerA.noteStatus(commitment)).to.equal(ACTIVE);
        expect(await ledgerA.transactions(issuanceId(domainA, issuance, [note]))).to.be.true;

        await expectRevert(ledgerA.callStatic.issue(encodeOutputs([note]), issuance, '0x'), 'Transaction was already executed');
        // a different issuance id can't recreate an existing note either
        await expectRevert(ledgerA.callStatic.issue(encodeOutputs([note]), ethers.utils.hexZeroPad('0x01abcdef', 32), '0x'), 'Output note already exists');
    });

    it('only lets issuers create notes from nothing', async () => {
        const stranger = ethers.Wallet.createRandom().connect(srcProvider);
        await (await srcWallet.sendTransaction({ to: stranger.address, value: ethers.utils.parseEther('1') })).wait();
        const note = createNote(stranger.address, orderType, payload(['forged', 1]));
        await expectRevert(ledgerA.connect(stranger).issue(encodeOutputs([note]), ethers.constants.HashZero, '0x', { gasLimit: 300000 }));
    });

    it('executes a state transition exactly once', async () => {
        const [order] = await issue(ledgerA, [createNote(srcWallet.address, orderType, payload(['order-2', 5]))]);
        const filled = createNote(srcWallet.address, noteTypeOf('Fill'), payload(['order-2 filled', 5]));

        const receipt = await (await ledgerA.execute(encodeInputs([order]), encodeOutputs([filled]), '0x')).wait();
        const txId = transactionId(domainA, [order], [filled]);
        const executed = receipt.events?.find((e) => e.event === 'TransactionExecuted');
        expect(executed?.args?.txId).to.equal(txId);

        expect(await ledgerA.transactions(txId)).to.be.true;
        expect(await ledgerA.nullifiers(nullifierOf(noteCommitment(order)))).to.be.true;
        expect(await ledgerA.noteStatus(noteCommitment(order))).to.equal(CONSUMED);
        expect(await ledgerA.noteStatus(noteCommitment(withOrigin(filled, domainA)))).to.equal(ACTIVE);

        // replaying the same transaction is rejected, its input is spent
        await expectRevert(ledgerA.callStatic.execute(encodeInputs([order]), encodeOutputs([filled]), '0x'), 'Input note is not active on this ledger');
        // so is any other transaction on the same input
        await expectRevert(ledgerA.callStatic.execute(encodeInputs([order]), encodeOutputs([]), '0x'), 'Input note is not active on this ledger');
    });

    it('rejects transactions without inputs, with a note of another owner, or with an unknown note', async () => {
        await expectRevert(ledgerA.callStatic.execute('0x', encodeOutputs([createNote(srcWallet.address, orderType, payload(['x', 1]))]), '0x'), 'Invalid inputs');

        const [foreign] = await issue(ledgerA, [createNote(ethers.Wallet.createRandom().address, orderType, payload(['foreign', 1]))]);
        await expectRevert(ledgerA.callStatic.execute(encodeInputs([foreign]), '0x', '0x'), 'Caller does not own an input note');

        const unknown = withOrigin(createNote(srcWallet.address, orderType, payload(['unknown', 1])), domainA);
        await expectRevert(ledgerA.callStatic.execute(encodeInputs([unknown]), '0x', '0x'), 'Input note is not active on this ledger');
    });

    it('keeps reassignments at the storage slot other ledgers prove', async () => {
        const [order] = await issue(ledgerA, [createNote(srcWallet.address, orderType, payload(['slot', 1]))]);
        const commitment = noteCommitment(order);
        await (await ledgerA.reassign(encodeInputs([order]), targetChainId, forkB.address)).wait();

        const stored = await srcProvider.getStorageAt(ledgerA.address, reassignmentSlot(commitment));
        expect(stored).to.equal(await ledgerA.reassignments(commitment));
        expect(stored).to.not.equal(ethers.constants.HashZero);
    });

    it('moves a note to one fork only: the other fork can not import it, and it can not be imported twice', async () => {
        const [order] = await issue(ledgerA, [createNote(srcWallet.address, orderType, payload(['order-3', 7]))]);
        const commitment = noteCommitment(order);

        await (await ledgerA.reassign(encodeInputs([order]), targetChainId, forkB.address)).wait();
        expect(await ledgerA.noteStatus(commitment)).to.equal(REASSIGNED_OUT);
        // the note is in flight: the source can't use it any more
        await expectRevert(ledgerA.callStatic.execute(encodeInputs([order]), '0x', '0x'), 'Input note is not active on this ledger');

        // forkC can't use the proof, it names forkB
        const block = await relayLatestSrcBlock();
        const proof = await buildReassignmentProof(srcProvider, ledgerA.address, commitment, block);
        await expectRevert(forkC.callStatic.importNote(commitment, srcChainId, ledgerA.address, 1, block, proof.rlpAccount, proof.accountProof, proof.storageProof), 'Invalid reassignment proof');

        await (await forkB.importNote(commitment, srcChainId, ledgerA.address, 1, block, proof.rlpAccount, proof.accountProof, proof.storageProof)).wait();
        expect(await forkB.noteStatus(commitment)).to.equal(ACTIVE);
        await expectRevert(forkB.callStatic.importNote(commitment, srcChainId, ledgerA.address, 1, block, proof.rlpAccount, proof.accountProof, proof.storageProof), 'Note is active or consumed on this ledger');

        // forkB can now act on the note, exactly once
        const next = createNote(srcWallet.address, noteTypeOf('Fill'), payload(['order-3 filled', 7]));
        await (await forkB.execute(encodeInputs([order]), encodeOutputs([next]), '0x')).wait();
        expect(await forkB.transactions(transactionId(domainB, [order], [next]))).to.be.true;
        await expectRevert(forkB.callStatic.execute(encodeInputs([order]), encodeOutputs([next]), '0x'), 'Input note is not active on this ledger');
        await expectRevert(forkC.callStatic.execute(encodeInputs([order]), encodeOutputs([next]), '0x'), 'Input note is not active on this ledger');
    });

    it('moves a note back and forth, and rejects replays of old reassignment proofs', async () => {
        const [order] = await issue(ledgerA, [createNote(srcWallet.address, orderType, payload(['order-4', 9]))]);
        const commitment = noteCommitment(order);

        // A -> forkB (hop 1)
        await (await ledgerA.reassign(encodeInputs([order]), targetChainId, forkB.address)).wait();
        const hop1Block = await relayLatestSrcBlock();
        const hop1Proof = await buildReassignmentProof(srcProvider, ledgerA.address, commitment, hop1Block);
        await (await forkB.importNote(commitment, srcChainId, ledgerA.address, 1, hop1Block, hop1Proof.rlpAccount, hop1Proof.accountProof, hop1Proof.storageProof)).wait();

        // forkB -> A (hop 2), proven against chain 2 through the relay on chain 1
        await (await forkB.reassign(encodeInputs([order]), srcChainId, ledgerA.address)).wait();
        expect(await forkB.noteStatus(commitment)).to.equal(REASSIGNED_OUT);
        await importNote(ledgerA, relayOnSrc, targetProvider, forkB, commitment, [srcWallet]);
        expect(await ledgerA.noteStatus(commitment)).to.equal(ACTIVE);
        expect((await ledgerA.noteHop(commitment)).toNumber()).to.equal(2);

        // the hop 1 proof is still valid for its block, but forkB already has a newer hop
        await expectRevert(forkB.callStatic.importNote(commitment, srcChainId, ledgerA.address, 1, hop1Block, hop1Proof.rlpAccount, hop1Proof.accountProof, hop1Proof.storageProof), 'Reassignment was already imported');

        // back home, the note is usable on A again
        await (await ledgerA.execute(encodeInputs([order]), '0x', '0x')).wait();
        expect(await ledgerA.noteStatus(commitment)).to.equal(CONSUMED);
    });

    it('rejects imports from ledgers that are not trusted', async () => {
        // a rogue ledger on chain 1 that trusts forkB and "reassigns" a note it made up
        const rogue = await new NoteLedger__factory(srcWallet).deploy();
        await rogue.deployed();
        await (await rogue.setTrustedLedger(targetChainId, forkB.address, true)).wait();
        const [fake] = await issue(rogue, [createNote(srcWallet.address, orderType, payload(['fake', 1]))]);
        await (await rogue.reassign(encodeInputs([fake]), targetChainId, forkB.address)).wait();

        const block = await relayLatestSrcBlock();
        const proof = await buildReassignmentProof(srcProvider, rogue.address, noteCommitment(fake), block);
        await expectRevert(forkB.callStatic.importNote(noteCommitment(fake), srcChainId, rogue.address, 1, block, proof.rlpAccount, proof.accountProof, proof.storageProof), 'Src ledger is not trusted');
    });

    it('rejects proofs against blocks the relay has not verified', async () => {
        const [order] = await issue(ledgerA, [createNote(srcWallet.address, orderType, payload(['order-5', 3]))]);
        const commitment = noteCommitment(order);
        await (await ledgerA.reassign(encodeInputs([order]), targetChainId, forkB.address)).wait();

        // no header relayed for this block
        const block = await srcProvider.getBlockNumber();
        expect(await relayOnTarget.getStateRoot(block)).to.equal(ethers.constants.HashZero);
        const proof = await buildReassignmentProof(srcProvider, ledgerA.address, commitment, block);
        await expectRevert(forkB.callStatic.importNote(commitment, srcChainId, ledgerA.address, 1, block, proof.rlpAccount, proof.accountProof, proof.storageProof), 'Src chain block is not verified by the relay');
    });

    it('rejects a forged storage proof', async () => {
        const [order] = await issue(ledgerA, [createNote(srcWallet.address, orderType, payload(['order-6', 3]))]);
        const [other] = await issue(ledgerA, [createNote(srcWallet.address, orderType, payload(['order-7', 3]))]);
        await (await ledgerA.reassign(encodeInputs([other]), targetChainId, forkB.address)).wait();

        // prove the reassignment of `other`, but claim it for `order`, which was never reassigned
        const block = await relayLatestSrcBlock();
        const proof = await buildReassignmentProof(srcProvider, ledgerA.address, noteCommitment(other), block);
        await expectRevert(forkB.callStatic.importNote(noteCommitment(order), srcChainId, ledgerA.address, 1, block, proof.rlpAccount, proof.accountProof, proof.storageProof), 'Invalid reassignment proof');
    });
});
