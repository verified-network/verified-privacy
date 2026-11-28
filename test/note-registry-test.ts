import { expect } from 'chai';
import { JsonRpcProvider } from '@ethersproject/providers';
import { BigNumber, ethers } from 'ethers';
import { logger } from '../src/utils/logger';
import { TestCLI, getTestAttester, expectRevert } from './test-utils';
import {
    NoteLedger, NoteLedger__factory, RelayContract, RelayContract__factory, TestMisbehavingLedger__factory,
} from '../src-gen/types';
import FileHandler from '../src/utils/fileHandler';
import { TxContractInteractionOptions } from '../src/cli/smart-sync';
import { relaySrcBlock } from '../src/chain-proxy';
import {
    Note, NoteOpening, createNote, encodeInputs, encodeOutputs, importNote, noteCommitment, noteTypeOf, nullifierOf,
    transactionId, withOrigin, syncLedger, buildSlotProof, transactionSlot, packProof,
} from '../src/notes/note-ledger';

/**
 * The source ledger A on chain 1 is the registry. The forks B and C live on chain 2 and report back to A.
 */
describe('Note registry: forks report their transactions to the source ledger', async () => {
    let srcProvider: JsonRpcProvider;
    let targetProvider: JsonRpcProvider;
    let srcWallet: ethers.Wallet;
    let targetWallet: ethers.Wallet;
    let srcChainId: number;
    let targetChainId: number;
    let registry: NoteLedger; // ledger A
    let forkB: NoteLedger;
    let forkC: NoteLedger;
    let relayOnTarget: RelayContract; // on chain 2, verifies chain 1 headers
    let relayOnSrc: RelayContract; // on chain 1, verifies chain 2 headers
    let domainA: string;
    let domainB: string;
    let domainC: string;
    let issuanceCounter = 1000;

    const orderType = noteTypeOf('Order');
    const payload = (text: string) => ethers.utils.defaultAbiCoder.encode(['string'], [text]);

    async function issue(ledger: NoteLedger, notes: Note[]): Promise<NoteOpening[]> {
        issuanceCounter += 1;
        await (await ledger.issue(encodeOutputs(notes), ethers.utils.hexZeroPad(ethers.utils.hexValue(issuanceCounter), 32), '0x')).wait();
        const origin = await ledger.domainId();
        return notes.map((n) => withOrigin(n, origin));
    }

    // issues a note on A and moves it to `fork`
    async function noteOnFork(fork: NoteLedger, text: string): Promise<NoteOpening> {
        const [note] = await issue(registry, [createNote(srcWallet.address, orderType, payload(text))]);
        await (await registry.reassign(encodeInputs([note]), targetChainId, fork.address)).wait();
        await importNote(fork, relayOnTarget, srcProvider, registry, noteCommitment(note), [targetWallet]);
        return note;
    }

    const syncFrom = (fork: NoteLedger) => syncLedger(registry, relayOnSrc, targetProvider, fork, [srcWallet]);

    before(async () => {
        const chainConfigs = new FileHandler(TestCLI.defaultTestConfigFile).getJSON<TxContractInteractionOptions>();
        if (!chainConfigs) {
            logger.error(`No config available under ${TestCLI.defaultTestConfigFile}`);
            process.exit(-1);
        }
        logger.setSettings({ minLevel: 'info', name: 'note-registry-test.ts' });
        srcProvider = new ethers.providers.JsonRpcProvider({ url: chainConfigs.srcChainRpcUrl, timeout: BigNumber.from(chainConfigs.connectionTimeout).toNumber() });
        targetProvider = new ethers.providers.JsonRpcProvider({ url: chainConfigs.targetChainRpcUrl, timeout: BigNumber.from(chainConfigs.connectionTimeout).toNumber() });
        srcChainId = (await srcProvider.getNetwork()).chainId;
        targetChainId = (await targetProvider.getNetwork()).chainId;
        srcWallet = getTestAttester(srcProvider);
        targetWallet = getTestAttester(targetProvider);

        registry = await new NoteLedger__factory(srcWallet).deploy();
        forkB = await new NoteLedger__factory(targetWallet).deploy();
        forkC = await new NoteLedger__factory(targetWallet).deploy();
        relayOnTarget = await new RelayContract__factory(targetWallet).deploy(srcChainId);
        relayOnSrc = await new RelayContract__factory(srcWallet).deploy(targetChainId);
        await Promise.all([registry, forkB, forkC, relayOnTarget, relayOnSrc].map((c) => c.deployed()));
        [domainA, domainB, domainC] = await Promise.all([registry.domainId(), forkB.domainId(), forkC.domainId()]);

        const setup = [
            await registry.setRelay(targetChainId, relayOnSrc.address),
            await registry.setTrustedLedger(targetChainId, forkB.address, true),
            await registry.setTrustedLedger(targetChainId, forkC.address, true),
            await forkB.setRelay(srcChainId, relayOnTarget.address),
            await forkC.setRelay(srcChainId, relayOnTarget.address),
            await forkB.setTrustedLedger(srcChainId, registry.address, true),
            await forkC.setTrustedLedger(srcChainId, registry.address, true),
            // the two forks on chain 2 exchange notes directly
            await forkB.setTrustedLedger(targetChainId, forkC.address, true),
            await forkC.setTrustedLedger(targetChainId, forkB.address, true),
        ];
        await Promise.all(setup.map((tx) => tx.wait()));
    });

    it('learns about a transaction executed on a fork: its nullifier, its id and where its outputs live', async () => {
        const order = await noteOnFork(forkB, 'order-1');
        const fill = createNote(srcWallet.address, noteTypeOf('Fill'), payload('order-1 filled'));
        await (await forkB.execute(encodeInputs([order]), encodeOutputs([fill]), '0x')).wait();
        const txId = transactionId(domainB, [order], [fill]);
        const nullifier = nullifierOf(noteCommitment(order));
        const fillCommitment = noteCommitment(withOrigin(fill, domainB));

        // before the sync, the source doesn't know
        expect(await registry.isNullifierSpent(nullifier)).to.be.false;
        expect(await registry.isTransactionKnown(txId)).to.be.false;

        const result = await syncFrom(forkB);
        expect(result.reportedTransactions).to.be.greaterThan(0);

        expect(await registry.isNullifierSpent(nullifier)).to.be.true;
        expect(await registry.reportedNullifiers(nullifier)).to.equal(domainB);
        expect(await registry.isTransactionKnown(txId)).to.be.true;
        expect(await registry.reportedTransactions(txId)).to.equal(domainB);
        expect(await registry.noteLocation(fillCommitment)).to.equal(domainB);
        expect(await registry.conflictingNullifiers(nullifier)).to.be.false;
    });

    it('is idempotent: a second sync reports nothing new', async () => {
        await syncFrom(forkB);
        const result = await syncFrom(forkB);
        expect(result.reportedTransactions).to.equal(0);
        expect(result.reportedReassignments).to.equal(0);
    });

    it('follows a note that moves from fork to fork, and learns where it is spent', async () => {
        const order = await noteOnFork(forkB, 'order-2');
        const commitment = noteCommitment(order);
        expect(await registry.noteLocation(commitment)).to.equal(domainB);

        // the note moves B -> A -> C, crossing chains twice
        await (await forkB.reassign(encodeInputs([order]), srcChainId, registry.address)).wait();
        await syncFrom(forkB);
        // the registry learned about the move (the note is in flight to A)
        expect(await registry.noteLocation(commitment)).to.equal(domainA);
        expect((await registry.noteLocationHop(commitment)).toNumber()).to.equal(2);

        await importNote(registry, relayOnSrc, targetProvider, forkB, commitment, [srcWallet]);
        await (await registry.reassign(encodeInputs([order]), targetChainId, forkC.address)).wait();
        expect(await registry.noteLocation(commitment)).to.equal(domainC);
        await importNote(forkC, relayOnTarget, srcProvider, registry, commitment, [targetWallet]);

        await (await forkC.execute(encodeInputs([order]), '0x', '0x')).wait();
        await syncFrom(forkC);
        expect(await registry.reportedNullifiers(nullifierOf(commitment))).to.equal(domainC);
    });

    it('follows a note moved directly between two forks on the same (other) chain', async () => {
        const order = await noteOnFork(forkB, 'order-2b');
        const commitment = noteCommitment(order);

        // B -> C on chain 2: handed over in one transaction, no proof
        await (await forkB.reassign(encodeInputs([order]), targetChainId, forkC.address)).wait();
        expect(await forkC.noteStatus(commitment)).to.equal(1);

        // the registry on chain 1 learns about the move through a storage proof of B
        const result = await syncFrom(forkB);
        expect(result.reportedReassignments).to.equal(1);
        expect(await registry.noteLocation(commitment)).to.equal(domainC);

        await (await forkC.execute(encodeInputs([order]), '0x', '0x')).wait();
        await syncFrom(forkC);
        expect(await registry.reportedNullifiers(nullifierOf(commitment))).to.equal(domainC);
    });

    it('rejects reports with altered contents, from untrusted ledgers, twice, or against unverified blocks', async () => {
        const order = await noteOnFork(forkB, 'order-3');
        const fill = createNote(srcWallet.address, noteTypeOf('Fill'), payload('order-3 filled'));
        await (await forkB.execute(encodeInputs([order]), encodeOutputs([fill]), '0x')).wait();
        const txId = transactionId(domainB, [order], [fill]);
        const nullifiers = [nullifierOf(noteCommitment(order))];
        const outputs = [noteCommitment(withOrigin(fill, domainB))];

        // not relayed yet
        const unrelayedBlock = await targetProvider.getBlockNumber();
        const unrelayedProof = packProof(await buildSlotProof(targetProvider, forkB.address, transactionSlot(txId), unrelayedBlock));
        await expectRevert(registry.callStatic.reportTransaction(targetChainId, forkB.address, ethers.constants.HashZero, nullifiers, outputs, unrelayedBlock, unrelayedProof), 'Src chain block is not verified by the relay');

        await relaySrcBlock(relayOnSrc, targetProvider, unrelayedBlock, [srcWallet]);
        const proof = unrelayedProof;
        const block = unrelayedBlock;

        // a made-up output: the transaction id no longer matches what B stored
        const forged = [ethers.utils.keccak256(ethers.utils.toUtf8Bytes('forged output'))];
        await expectRevert(registry.callStatic.reportTransaction(targetChainId, forkB.address, ethers.constants.HashZero, nullifiers, forged, block, proof), 'Invalid transaction proof');
        // a dropped nullifier: same
        await expectRevert(registry.callStatic.reportTransaction(targetChainId, forkB.address, ethers.constants.HashZero, [], outputs, block, proof), 'Invalid transaction proof');
        // claimed for a ledger the registry doesn't trust
        await expectRevert(registry.callStatic.reportTransaction(targetChainId, relayOnTarget.address, ethers.constants.HashZero, nullifiers, outputs, block, proof), 'Remote ledger is not trusted');

        await (await registry.reportTransaction(targetChainId, forkB.address, ethers.constants.HashZero, nullifiers, outputs, block, proof)).wait();
        await expectRevert(registry.callStatic.reportTransaction(targetChainId, forkB.address, ethers.constants.HashZero, nullifiers, outputs, block, proof), 'Transaction was already reported');
    });

    describe('with a compromised fork', async () => {
        let rogueAddress: string;
        let rogueDomain: string;

        // makes the rogue fork "execute" a transaction consuming `nullifiers` and reports it to the registry
        async function reportRogueSpend(nullifiers: string[]) {
            const rogue = new TestMisbehavingLedger__factory(targetWallet).attach(rogueAddress);
            const txId = await registry.transactionIdOf(rogueDomain, nullifiers, []);
            await (await rogue.recordFakeTransaction(txId)).wait();
            const block = await targetProvider.getBlockNumber();
            await relaySrcBlock(relayOnSrc, targetProvider, block, [srcWallet]);
            const proof = packProof(await buildSlotProof(targetProvider, rogueAddress, transactionSlot(txId), block));
            return registry.reportTransaction(targetChainId, rogueAddress, ethers.constants.HashZero, nullifiers, [], block, proof).then((tx) => tx.wait());
        }

        before(async () => {
            const rogue = await new TestMisbehavingLedger__factory(targetWallet).deploy();
            await rogue.deployed();
            rogueAddress = rogue.address;
            // the registry owner trusted a fork that turns out to misbehave
            await (await registry.setTrustedLedger(targetChainId, rogueAddress, true)).wait();
            rogueDomain = ethers.utils.keccak256(ethers.utils.defaultAbiCoder.encode(['uint256', 'address'], [targetChainId, rogueAddress]));
        });

        it('detects a note spent on two forks', async () => {
            const order = await noteOnFork(forkB, 'order-4');
            await (await forkB.execute(encodeInputs([order]), '0x', '0x')).wait();
            await syncFrom(forkB);
            const nullifier = nullifierOf(noteCommitment(order));
            expect(await registry.reportedNullifiers(nullifier)).to.equal(domainB);

            const receipt = await reportRogueSpend([nullifier]);
            const detected = receipt.events?.find((e) => e.event === 'DoubleSpendDetected');
            expect(detected?.args?.firstDomain).to.equal(domainB);
            expect(detected?.args?.secondDomain).to.equal(rogueDomain);
            expect(await registry.conflictingNullifiers(nullifier)).to.be.true;
            // the first spend stays on record
            expect(await registry.reportedNullifiers(nullifier)).to.equal(domainB);
        });

        it('detects a remote spend of a note the registry consumed itself', async () => {
            const [order] = await issue(registry, [createNote(srcWallet.address, orderType, payload('order-5'))]);
            await (await registry.execute(encodeInputs([order]), '0x', '0x')).wait();
            const nullifier = nullifierOf(noteCommitment(order));

            const receipt = await reportRogueSpend([nullifier]);
            const detected = receipt.events?.find((e) => e.event === 'DoubleSpendDetected');
            expect(detected?.args?.firstDomain).to.equal(domainA);
            expect(await registry.conflictingNullifiers(nullifier)).to.be.true;
        });

        it('refuses to spend a note that another ledger reported as spent', async () => {
            const [order] = await issue(registry, [createNote(srcWallet.address, orderType, payload('order-6'))]);
            await reportRogueSpend([nullifierOf(noteCommitment(order))]);
            await expectRevert(registry.callStatic.execute(encodeInputs([order]), '0x', '0x'), 'Input note was consumed on another ledger');
        });
    });
});
