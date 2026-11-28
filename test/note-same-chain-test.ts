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
import {
    Note, NoteOpening, createNote, encodeInputs, encodeOutputs, importNote, noteCommitment, noteTypeOf, nullifierOf,
    transactionId, withOrigin, syncLedger,
} from '../src/notes/note-ledger';

// NoteStatus enum of NoteLedger.sol
const UNKNOWN = 0;
const ACTIVE = 1;
const CONSUMED = 2;
const REASSIGNED_OUT = 3;

/**
 * The source ledger A and two forks P1 and P2 live on chain 1; fork B lives on chain 2.
 */
describe('Note ledgers on the same chain', async () => {
    let srcProvider: JsonRpcProvider;
    let targetProvider: JsonRpcProvider;
    let srcWallet: ethers.Wallet;
    let targetWallet: ethers.Wallet;
    let srcChainId: number;
    let targetChainId: number;
    let registry: NoteLedger; // ledger A
    let p1: NoteLedger;
    let p2: NoteLedger;
    let forkB: NoteLedger;
    let relayOnTarget: RelayContract; // on chain 2, verifies chain 1 headers
    let relayOnSrc: RelayContract; // on chain 1, verifies chain 2 headers
    let domainP1: string;
    let domainP2: string;
    let domainB: string;
    let issuanceCounter = 2000;

    const orderType = noteTypeOf('Order');
    const payload = (text: string) => ethers.utils.defaultAbiCoder.encode(['string'], [text]);

    async function issue(notes: Note[]): Promise<NoteOpening[]> {
        issuanceCounter += 1;
        await (await registry.issue(encodeOutputs(notes), ethers.utils.hexZeroPad(ethers.utils.hexValue(issuanceCounter), 32), '0x')).wait();
        const origin = await registry.domainId();
        return notes.map((n) => withOrigin(n, origin));
    }

    const newOrder = async (text: string) => (await issue([createNote(srcWallet.address, orderType, payload(text))]))[0];

    before(async () => {
        const chainConfigs = new FileHandler(TestCLI.defaultTestConfigFile).getJSON<TxContractInteractionOptions>();
        if (!chainConfigs) {
            logger.error(`No config available under ${TestCLI.defaultTestConfigFile}`);
            process.exit(-1);
        }
        logger.setSettings({ minLevel: 'info', name: 'note-same-chain-test.ts' });
        srcProvider = new ethers.providers.JsonRpcProvider({ url: chainConfigs.srcChainRpcUrl, timeout: BigNumber.from(chainConfigs.connectionTimeout).toNumber() });
        targetProvider = new ethers.providers.JsonRpcProvider({ url: chainConfigs.targetChainRpcUrl, timeout: BigNumber.from(chainConfigs.connectionTimeout).toNumber() });
        srcChainId = (await srcProvider.getNetwork()).chainId;
        targetChainId = (await targetProvider.getNetwork()).chainId;
        srcWallet = getTestAttester(srcProvider);
        targetWallet = getTestAttester(targetProvider);

        registry = await new NoteLedger__factory(srcWallet).deploy();
        p1 = await new NoteLedger__factory(srcWallet).deploy();
        p2 = await new NoteLedger__factory(srcWallet).deploy();
        forkB = await new NoteLedger__factory(targetWallet).deploy();
        relayOnTarget = await new RelayContract__factory(targetWallet).deploy(srcChainId);
        relayOnSrc = await new RelayContract__factory(srcWallet).deploy(targetChainId);
        await Promise.all([registry, p1, p2, forkB, relayOnTarget, relayOnSrc].map((c) => c.deployed()));
        [domainP1, domainP2, domainB] = await Promise.all([p1.domainId(), p2.domainId(), forkB.domainId()]);

        // A, P1 and P2 trust each other; P1 and B exchange notes across chains; A tracks B as a registry
        const trust = async (ledger: NoteLedger, chainId: number, other: NoteLedger) => (await ledger.setTrustedLedger(chainId, other.address, true)).wait();
        await trust(registry, srcChainId, p1);
        await trust(registry, srcChainId, p2);
        await trust(p1, srcChainId, registry);
        await trust(p1, srcChainId, p2);
        await trust(p2, srcChainId, registry);
        await trust(p2, srcChainId, p1);
        await trust(p1, targetChainId, forkB);
        await trust(forkB, srcChainId, p1);
        await trust(registry, targetChainId, forkB);
        await (await forkB.setRelay(srcChainId, relayOnTarget.address)).wait();
        await (await registry.setRelay(targetChainId, relayOnSrc.address)).wait();
    });

    it('hands a note over to a ledger on the same chain in one transaction', async () => {
        const order = await newOrder('order-1');
        const commitment = noteCommitment(order);

        await (await registry.reassign(encodeInputs([order]), srcChainId, p1.address)).wait();
        expect(await registry.noteStatus(commitment)).to.equal(REASSIGNED_OUT);
        expect(await p1.noteStatus(commitment)).to.equal(ACTIVE);
        expect(await p2.noteStatus(commitment)).to.equal(UNKNOWN);
        expect(await registry.noteLocation(commitment)).to.equal(domainP1);

        // only P1 can act on it, exactly once
        await expectRevert(registry.callStatic.execute(encodeInputs([order]), '0x', '0x'), 'Input note is not active on this ledger');
        await expectRevert(p2.callStatic.execute(encodeInputs([order]), '0x', '0x'), 'Input note is not active on this ledger');
        const fill = createNote(srcWallet.address, noteTypeOf('Fill'), payload('order-1 filled'));
        await (await p1.execute(encodeInputs([order]), encodeOutputs([fill]), '0x')).wait();
        expect(await p1.noteStatus(commitment)).to.equal(CONSUMED);
        await expectRevert(p1.callStatic.execute(encodeInputs([order]), encodeOutputs([fill]), '0x'), 'Input note is not active on this ledger');
    });

    it('moves a note from fork to fork, and the registry follows without relaying any block', async () => {
        const order = await newOrder('order-2');
        const commitment = noteCommitment(order);
        await (await registry.reassign(encodeInputs([order]), srcChainId, p1.address)).wait();
        await (await p1.reassign(encodeInputs([order]), srcChainId, p2.address)).wait();
        expect(await p1.noteStatus(commitment)).to.equal(REASSIGNED_OUT);
        expect(await p2.noteStatus(commitment)).to.equal(ACTIVE);
        expect((await p2.noteHop(commitment)).toNumber()).to.equal(2);

        const fill = createNote(srcWallet.address, noteTypeOf('Fill'), payload('order-2 filled'));
        await (await p2.execute(encodeInputs([order]), encodeOutputs([fill]), '0x')).wait();

        // no relay passed: the registry reads P1's and P2's state directly
        const fromP1 = await syncLedger(registry, undefined, srcProvider, p1, []);
        const fromP2 = await syncLedger(registry, undefined, srcProvider, p2, []);
        expect(fromP1.reportedReassignments).to.be.greaterThan(0);
        expect(fromP2.reportedTransactions).to.be.greaterThan(0);

        expect(await registry.noteLocation(commitment)).to.equal(domainP2);
        expect(await registry.reportedNullifiers(nullifierOf(commitment))).to.equal(domainP2);
        expect(await registry.isTransactionKnown(transactionId(domainP2, [order], [fill]))).to.be.true;
        expect(await registry.noteLocation(noteCommitment(withOrigin(fill, domainP2)))).to.equal(domainP2);
    });

    it('rolls back a move if the target does not accept the note', async () => {
        const order = await newOrder('order-3');
        // a ledger the registry trusts, but which doesn't trust the registry
        const reluctant = await new NoteLedger__factory(srcWallet).deploy();
        await reluctant.deployed();
        await (await registry.setTrustedLedger(srcChainId, reluctant.address, true)).wait();

        await expectRevert(registry.callStatic.reassign(encodeInputs([order]), srcChainId, reluctant.address), 'Src ledger is not trusted');
        // a target the registry doesn't trust
        const stranger = await new NoteLedger__factory(srcWallet).deploy();
        await stranger.deployed();
        await expectRevert(registry.callStatic.reassign(encodeInputs([order]), srcChainId, stranger.address), 'Target ledger is not trusted');

        expect(await registry.noteStatus(noteCommitment(order))).to.equal(ACTIVE);
    });

    it('only accepts hand-overs from trusted ledgers that really reassigned the note', async () => {
        const order = await newOrder('order-4');
        const commitment = noteCommitment(order);
        // an account calling acceptLocalReassignment directly
        await expectRevert(p1.callStatic.acceptLocalReassignment(commitment, 1), 'Src ledger is not trusted');
        // same-chain notes can't be imported with a proof
        await expectRevert(p1.callStatic.importNote(commitment, srcChainId, registry.address, 1, 0, '0x', '0x', '0x'), 'Notes from the same chain are handed over by reassign');
    });

    it('rejects same-chain reports that do not match the fork\'s state', async () => {
        const order = await newOrder('order-5');
        const commitment = noteCommitment(order);
        const fakeNullifier = nullifierOf(commitment);
        await expectRevert(registry.callStatic.reportTransaction(srcChainId, p1.address, ethers.constants.HashZero, [fakeNullifier], [], 0, '0x'), 'Transaction was not executed on the remote ledger');

        await (await registry.reassign(encodeInputs([order]), srcChainId, p1.address)).wait();
        await (await p1.reassign(encodeInputs([order]), srcChainId, p2.address)).wait();
        // claim P1 moved the note to the registry instead of P2
        const registryDomain = await registry.domainId();
        await expectRevert(registry.callStatic.reportReassignment(srcChainId, p1.address, commitment, registryDomain, 2, 0, '0x'), 'Invalid reassignment');
    });

    it('combines same-chain and cross-chain moves: A -> P1 -> B', async () => {
        const order = await newOrder('order-6');
        const commitment = noteCommitment(order);
        await (await registry.reassign(encodeInputs([order]), srcChainId, p1.address)).wait();
        await (await p1.reassign(encodeInputs([order]), targetChainId, forkB.address)).wait();
        await importNote(forkB, relayOnTarget, srcProvider, p1, commitment, [targetWallet]);
        expect(await forkB.noteStatus(commitment)).to.equal(ACTIVE);

        await (await forkB.execute(encodeInputs([order]), '0x', '0x')).wait();

        // P1 is on the registry's chain (direct read), B is not (storage proof through the relay)
        await syncLedger(registry, undefined, srcProvider, p1, []);
        expect(await registry.noteLocation(commitment)).to.equal(domainB);
        await syncLedger(registry, relayOnSrc, targetProvider, forkB, [srcWallet]);
        expect(await registry.reportedNullifiers(nullifierOf(commitment))).to.equal(domainB);
        expect(domainP1).to.not.equal(domainB);
    });
});
