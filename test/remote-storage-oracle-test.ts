import { expect } from 'chai';
import { JsonRpcProvider } from '@ethersproject/providers';
import { BigNumber, ethers } from 'ethers';
import { logger } from '../src/utils/logger';
import { TestCLI, getTestAttester, expectRevert } from './test-utils';
import {
    RelayContract, RelayContract__factory, RemoteStorageOracle, RemoteStorageOracle__factory, SimpleStorage, SimpleStorage__factory,
} from '../src-gen/types';
import FileHandler from '../src/utils/fileHandler';
import { TxContractInteractionOptions } from '../src/cli/smart-sync';
import { encodeBlockHeader, relaySrcBlock } from '../src/chain-proxy';
import { buildSlotProof } from '../src/notes/note-ledger';
import { proveRemoteSlot } from '../src/utils/remote-storage';

/**
 * A SimpleStorage on chain 1 is read by a RemoteStorageOracle on chain 2, through the relay on chain 2.
 */
describe('RemoteStorageOracle: storage slots of another chain, proven against relayed blocks', async () => {
    let srcProvider: JsonRpcProvider;
    let targetProvider: JsonRpcProvider;
    let srcWallet: ethers.Wallet;
    let targetWallet: ethers.Wallet;
    let srcChainId: number;
    let storage: SimpleStorage; // chain 1
    let relay: RelayContract; // chain 2, verifies chain 1 headers
    let oracle: RemoteStorageOracle; // chain 2

    const SLOT_A = ethers.utils.hexZeroPad('0x00', 32);
    const SLOT_B = ethers.utils.hexZeroPad('0x01', 32);

    // the raw proof parts for `slot` at `blockNumber`, relaying the block first
    async function proofAt(slot: string, blockNumber: number) {
        const header = await relaySrcBlock(relay, srcProvider, blockNumber, [targetWallet]);
        const proof = await buildSlotProof(srcProvider, storage.address, slot, blockNumber);
        const value = BigNumber.from(await srcProvider.getStorageAt(storage.address, slot, blockNumber));
        return { header: encodeBlockHeader(header), value, proof };
    }

    before(async () => {
        const chainConfigs = new FileHandler(TestCLI.defaultTestConfigFile).getJSON<TxContractInteractionOptions>();
        if (!chainConfigs) {
            logger.error(`No config available under ${TestCLI.defaultTestConfigFile}`);
            process.exit(-1);
        }
        logger.setSettings({ minLevel: 'info', name: 'remote-storage-oracle-test.ts' });
        srcProvider = new ethers.providers.JsonRpcProvider({ url: chainConfigs.srcChainRpcUrl, timeout: BigNumber.from(chainConfigs.connectionTimeout).toNumber() });
        targetProvider = new ethers.providers.JsonRpcProvider({ url: chainConfigs.targetChainRpcUrl, timeout: BigNumber.from(chainConfigs.connectionTimeout).toNumber() });
        srcChainId = (await srcProvider.getNetwork()).chainId;
        srcWallet = getTestAttester(srcProvider);
        targetWallet = getTestAttester(targetProvider);

        storage = await new SimpleStorage__factory(srcWallet).deploy();
        relay = await new RelayContract__factory(targetWallet).deploy(srcChainId);
        oracle = await new RemoteStorageOracle__factory(targetWallet).deploy();
        await Promise.all([storage, relay, oracle].map((c) => c.deployed()));
        await (await oracle.setRelay(srcChainId, relay.address)).wait();
        await (await storage.setA(7)).wait();
    });

    it('rejects a relay for another chain, and setRelay from anyone but the owner', async () => {
        const otherRelay = await new RelayContract__factory(targetWallet).deploy(srcChainId + 1);
        await otherRelay.deployed();
        await expectRevert(oracle.callStatic.setRelay(srcChainId, otherRelay.address), 'Relay tracks a different chain');
        const stranger = ethers.Wallet.createRandom().connect(targetProvider);
        await expectRevert(oracle.connect(stranger).callStatic.setRelay(srcChainId, relay.address, { from: stranger.address }), 'Caller is not the owner');
    });

    it('reads nothing for a slot that was never proven', async () => {
        const [value, blockNumber, timestamp] = await oracle.latest(srcChainId, storage.address, SLOT_A);
        expect(value.isZero() && blockNumber.isZero() && timestamp.isZero()).to.be.true;
    });

    it('proves slots with proveRemoteSlot, with the block number and timestamp of the remote block', async () => {
        const provenA = await proveRemoteSlot(oracle, relay, srcProvider, storage.address, SLOT_A, [targetWallet]);
        const provenB = await proveRemoteSlot(oracle, relay, srcProvider, storage.address, SLOT_B, [targetWallet]);
        expect(provenA.updated && provenB.updated).to.be.true;

        const [a, blockA, timestampA] = await oracle.latest(srcChainId, storage.address, SLOT_A);
        expect(a.toNumber()).to.equal(7);
        expect(blockA.toNumber()).to.equal(provenA.blockNumber);
        const block = await srcProvider.getBlock(provenA.blockNumber);
        expect(timestampA.toNumber()).to.equal(block.timestamp);
        expect((await oracle.latest(srcChainId, storage.address, SLOT_B))[0].toNumber()).to.equal(42);

        // nothing to do when the slot is already proven at that block
        const again = await proveRemoteSlot(oracle, relay, srcProvider, storage.address, SLOT_A, [targetWallet], provenA.blockNumber);
        expect(again.updated).to.be.false;
    });

    it('follows the remote value, and never goes back to an older block', async () => {
        const oldBlock = await srcProvider.getBlockNumber();
        const old = await proofAt(SLOT_A, oldBlock);
        await (await storage.setA(8)).wait();
        await proveRemoteSlot(oracle, relay, srcProvider, storage.address, SLOT_A, [targetWallet]);
        expect((await oracle.latest(srcChainId, storage.address, SLOT_A))[0].toNumber()).to.equal(8);

        await expectRevert(
            oracle.callStatic.proveSlot(srcChainId, storage.address, SLOT_A, old.header, old.value, old.proof.rlpAccount, old.proof.accountProof, old.proof.storageProof),
            'A value of the same or a newer block is already proven',
        );
    });

    it('rejects wrong values, unverified blocks and tampered headers', async () => {
        await (await storage.setA(9)).wait();
        const blockNumber = await srcProvider.getBlockNumber();
        const { header, value, proof } = await proofAt(SLOT_A, blockNumber);
        const prove = (h: ethers.utils.BytesLike, v: BigNumber, account = storage.address, slot = SLOT_A, chainId = srcChainId) => oracle.callStatic.proveSlot(chainId, account, slot, h, v, proof.rlpAccount, proof.accountProof, proof.storageProof);

        // a value the slot doesn't hold, or the proof used for another slot or account
        await expectRevert(prove(header, value.add(1)), 'Invalid storage proof');
        await expectRevert(prove(header, value, storage.address, SLOT_B), 'Invalid storage proof');
        await expectRevert(prove(header, value, ethers.Wallet.createRandom().address), 'Invalid account proof');
        await expectRevert(prove(header, BigNumber.from(0)), 'Only non-zero values can be proven');
        await expectRevert(prove(header, value, storage.address, SLOT_A, srcChainId + 1), 'No relay for the remote chain');

        // a header with another state root hashes differently from the block the relay verified
        const fields = ethers.utils.RLP.decode(header) as string[];
        fields[3] = ethers.utils.keccak256(fields[3]);
        await expectRevert(prove(ethers.utils.RLP.encode(fields), value), 'Header does not match the block verified by the relay');

        // a block the relay never saw
        await (await storage.setA(10)).wait();
        const unrelayed = await srcProvider.send('eth_getBlockByNumber', ['latest', false]);
        await expectRevert(prove(encodeBlockHeader(unrelayed), value), 'Block is not verified by the relay');

        // the genuine proof still goes through
        await (await oracle.proveSlot(srcChainId, storage.address, SLOT_A, header, value, proof.rlpAccount, proof.accountProof, proof.storageProof)).wait();
        expect((await oracle.latest(srcChainId, storage.address, SLOT_A))[0].toNumber()).to.equal(9);
    });
});
