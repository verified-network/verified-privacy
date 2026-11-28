import { expect } from 'chai';
import { JsonRpcProvider } from '@ethersproject/providers';
import { SignerWithAddress } from '@nomiclabs/hardhat-ethers/signers';
import { BigNumber, ethers } from 'ethers';
import * as rlp from 'rlp';
import { logger } from '../src/utils/logger';
import { TestCLI, getTestAttester, expectRevert } from './test-utils';
import {
    RelayContract__factory, RelayContract, MappingContract__factory,
} from '../src-gen/types';
import FileHandler from '../src/utils/fileHandler';
import { TxContractInteractionOptions } from '../src/cli/smart-sync';
import { encodeBlockHeader, relaySrcBlock } from '../src/chain-proxy';
import { BlockHeader } from '../src/proofHandler/Types';

const ATTESTATION_TYPEHASH = ethers.utils.keccak256(ethers.utils.toUtf8Bytes('SrcBlockAttestation(address relay,uint256 targetChainId,uint256 srcChainId,uint256 blockNumber,bytes32 blockHash)'));

describe('Relay block header verification', async () => {
    let srcProvider: JsonRpcProvider;
    let targetProvider: JsonRpcProvider;
    let srcDeployer: SignerWithAddress;
    let targetDeployer: SignerWithAddress;
    let relayContract: RelayContract;
    let srcChainId: number;
    let targetChainId: number;
    let chainConfigs: TxContractInteractionOptions | undefined;
    let attester: ethers.Wallet;

    // signs the attestation for (blockNumber, blockHash) on `relay` with the given wallets, sorted by signer address
    async function attest(relay: RelayContract, blockNumber: BigNumber, blockHash: string, signers: ethers.Signer[]) {
        const attestation = ethers.utils.keccak256(ethers.utils.defaultAbiCoder.encode(
            ['bytes32', 'address', 'uint256', 'uint256', 'uint256', 'bytes32'],
            [ATTESTATION_TYPEHASH, relay.address, targetChainId, srcChainId, blockNumber, blockHash],
        ));
        const signed = await Promise.all(signers.map(async (s) => ({ address: await s.getAddress(), signature: await s.signMessage(ethers.utils.arrayify(attestation)) })));
        signed.sort((a, b) => (BigNumber.from(a.address).lt(BigNumber.from(b.address)) ? -1 : 1));
        return signed.map((s) => s.signature);
    }

    // produces a new src chain block and returns its header
    async function newSrcBlock(): Promise<BlockHeader> {
        const factory = new MappingContract__factory(srcDeployer);
        const contract = await factory.deploy();
        await contract.deployed();
        return srcProvider.send('eth_getBlockByNumber', ['latest', false]);
    }

    before(async () => {
        const fh = new FileHandler(TestCLI.defaultTestConfigFile);
        chainConfigs = fh.getJSON<TxContractInteractionOptions>();
        if (!chainConfigs) {
            logger.error(`No config available under ${TestCLI.defaultTestConfigFile}`);
            process.exit(-1);
        }
        srcProvider = new ethers.providers.JsonRpcProvider({ url: chainConfigs.srcChainRpcUrl, timeout: BigNumber.from(chainConfigs.connectionTimeout).toNumber() });
        targetProvider = new ethers.providers.JsonRpcProvider({ url: chainConfigs.targetChainRpcUrl, timeout: BigNumber.from(chainConfigs.connectionTimeout).toNumber() });
        srcDeployer = await SignerWithAddress.create(srcProvider.getSigner());
        targetDeployer = await SignerWithAddress.create(targetProvider.getSigner());
        srcChainId = (await srcProvider.getNetwork()).chainId;
        targetChainId = (await targetProvider.getNetwork()).chainId;
        attester = getTestAttester(targetProvider);
        logger.setSettings({ minLevel: 'info', name: 'relay-header-test.ts' });
    });

    beforeEach(async () => {
        relayContract = await new RelayContract__factory(attester).deploy(srcChainId);
        await relayContract.deployed();
    });

    it('accepts an attested header and takes the state root from it', async () => {
        const header = await newSrcBlock();
        await relaySrcBlock(relayContract, srcProvider, header.number, [attester]);

        expect(await relayContract.getStateRoot(header.number)).to.equal(header.stateRoot);
        expect(await relayContract.getBlockHash(header.number)).to.equal(header.hash);
        expect((await relayContract.getLatestBlockNumber()).eq(header.number)).to.be.true;
    });

    it('rejects a header signed by a non-attester', async () => {
        const header = await newSrcBlock();
        const outsider = ethers.Wallet.createRandom();
        const sigs = await attest(relayContract, BigNumber.from(header.number), header.hash as string, [outsider]);

        await expectRevert(relayContract.callStatic.submitBlockHeader(encodeBlockHeader(header), ethers.utils.hexConcat(sigs)), 'Not enough attester signatures');
        expect(await relayContract.getStateRoot(header.number)).to.equal(ethers.constants.HashZero);
    });

    it('rejects a header with a faked state root, even with an attester signature for the real block', async () => {
        const header = await newSrcBlock();
        const sigs = await attest(relayContract, BigNumber.from(header.number), header.hash as string, [attester]);

        // swap the state root (index 3) for a fake one, the header no longer hashes to the attested block hash
        const fields = rlp.decode(encodeBlockHeader(header)) as unknown as Buffer[];
        fields[3] = Buffer.from(ethers.utils.arrayify(ethers.utils.keccak256(ethers.utils.toUtf8Bytes('fake state'))));
        const fakeHeader = rlp.encode(fields);

        await expectRevert(relayContract.callStatic.submitBlockHeader(fakeHeader, ethers.utils.hexConcat(sigs)), 'Not enough attester signatures');
        expect(await relayContract.getStateRoot(header.number)).to.equal(ethers.constants.HashZero);
    });

    it('rejects an attestation made for a different relay', async () => {
        const header = await newSrcBlock();
        const otherRelay = await new RelayContract__factory(attester).deploy(srcChainId);
        await otherRelay.deployed();
        const sigs = await attest(otherRelay, BigNumber.from(header.number), header.hash as string, [attester]);

        await expectRevert(relayContract.callStatic.submitBlockHeader(encodeBlockHeader(header), ethers.utils.hexConcat(sigs)), 'Not enough attester signatures');
    });

    it('requires `threshold` distinct attesters', async () => {
        const second = ethers.Wallet.createRandom();
        await (await relayContract.addAttester(second.address)).wait();
        await (await relayContract.setThreshold(2)).wait();

        const header = await newSrcBlock();
        const blockNumber = BigNumber.from(header.number);
        const encoded = encodeBlockHeader(header);

        // one signature is not enough
        const one = await attest(relayContract, blockNumber, header.hash as string, [attester]);
        await expectRevert(relayContract.callStatic.submitBlockHeader(encoded, ethers.utils.hexConcat(one)), 'Not enough attester signatures');

        // the same attester twice doesn't count twice
        await expectRevert(relayContract.callStatic.submitBlockHeader(encoded, ethers.utils.hexConcat([...one, ...one])), 'Signatures must be ordered by ascending signer address');

        // two distinct attesters, wrongly ordered, are rejected
        const two = await attest(relayContract, blockNumber, header.hash as string, [attester, second]);
        await expectRevert(relayContract.callStatic.submitBlockHeader(encoded, ethers.utils.hexConcat([two[1], two[0]])), 'Signatures must be ordered by ascending signer address');

        // two distinct attesters in ascending order are accepted
        await (await relayContract.submitBlockHeader(encoded, ethers.utils.hexConcat(two))).wait();
        expect(await relayContract.getStateRoot(header.number)).to.equal(header.stateRoot);
    });

    it('accepts ancestors of a verified block without signatures, but nothing else', async () => {
        await newSrcBlock();
        await newSrcBlock();
        const child = await newSrcBlock();
        const childNumber = BigNumber.from(child.number).toNumber();
        await relaySrcBlock(relayContract, srcProvider, childNumber, [attester]);

        const parent: BlockHeader = await srcProvider.send('eth_getBlockByNumber', [ethers.utils.hexValue(childNumber - 1), false]);
        const grandParent: BlockHeader = await srcProvider.send('eth_getBlockByNumber', [ethers.utils.hexValue(childNumber - 2), false]);

        // the grandparent is not the direct parent of the verified block
        await expectRevert(relayContract.callStatic.submitAncestorHeader(encodeBlockHeader(grandParent), childNumber), 'Header is not the parent of the verified block');

        // walk back: child -> parent -> grandparent
        await (await relayContract.submitAncestorHeader(encodeBlockHeader(parent), childNumber)).wait();
        expect(await relayContract.getStateRoot(childNumber - 1)).to.equal(parent.stateRoot);
        await (await relayContract.submitAncestorHeader(encodeBlockHeader(grandParent), childNumber - 1)).wait();
        expect(await relayContract.getStateRoot(childNumber - 2)).to.equal(grandParent.stateRoot);
    });

    it('never overwrites a verified block, even if an attester signs a conflicting header', async () => {
        const header = await newSrcBlock();
        await relaySrcBlock(relayContract, srcProvider, header.number, [attester]);

        // a dishonest attester signs a fake header with the same block number
        const fields = rlp.decode(encodeBlockHeader(header)) as unknown as Buffer[];
        fields[3] = Buffer.from(ethers.utils.arrayify(ethers.utils.keccak256(ethers.utils.toUtf8Bytes('fake state'))));
        const fakeHeader = rlp.encode(fields);
        const sigs = await attest(relayContract, BigNumber.from(header.number), ethers.utils.keccak256(fakeHeader), [attester]);

        await expectRevert(relayContract.callStatic.submitBlockHeader(fakeHeader, ethers.utils.hexConcat(sigs)), 'A different header is already verified for this block number');
        expect(await relayContract.getStateRoot(header.number)).to.equal(header.stateRoot);
    });

    it('only lets the owner manage attesters', async () => {
        const stranger = ethers.Wallet.createRandom().connect(targetProvider);
        // fund the stranger so a revert is due to the access check, not missing gas money
        await (await targetDeployer.sendTransaction({ to: stranger.address, value: ethers.utils.parseEther('1') })).wait();
        const asStranger = relayContract.connect(stranger);

        await expectRevert(asStranger.addAttester(stranger.address, { gasLimit: 200000 }));
        await expectRevert(asStranger.setThreshold(1, { gasLimit: 200000 }));
        expect(await relayContract.isAttester(stranger.address)).to.be.false;
    });
});
