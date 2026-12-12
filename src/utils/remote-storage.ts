import { JsonRpcProvider } from '@ethersproject/providers';
import { BigNumber, ethers } from 'ethers';
import { RelayContract, RemoteStorageOracle } from '../../src-gen/types';
import { encodeBlockHeader, relaySrcBlock } from '../chain-proxy';
import { buildSlotProof } from '../notes/note-ledger';
import { logger } from './logger';

/**
 * Off-chain counterpart of contracts/RemoteStorageOracle.sol: proves storage slots of a contract on a remote chain to
 * the oracle on this chain.
 */

export type ProvenSlot = {
    value: BigNumber;
    blockNumber: number;
    timestamp: number;
    // false if the oracle already held the value of this or a newer block, and nothing was sent
    updated: boolean;
};

/**
 * Proves slot `slot` of `account` on the chain of `remoteProvider` to `oracle`: relays the remote chain's latest
 * block (or `block`) through `relay`, signed by `attesters`, and submits the slot's proof against it.
 * The relay must be the one the oracle has registered for the remote chain, and the slot must be non-zero.
 */
export async function proveRemoteSlot(
    oracle: RemoteStorageOracle,
    relay: RelayContract,
    remoteProvider: JsonRpcProvider,
    account: string,
    slot: string,
    attesters: ethers.Signer[],
    block?: number,
): Promise<ProvenSlot> {
    const [{ chainId }, blockNumber] = await Promise.all([
        remoteProvider.getNetwork(),
        block === undefined ? remoteProvider.getBlockNumber() : Promise.resolve(block),
    ]);
    const registeredRelay = await oracle.relays(chainId);
    if (registeredRelay.toLowerCase() !== relay.address.toLowerCase()) {
        throw new Error(`The oracle's relay for chain ${chainId} is ${registeredRelay}, not ${relay.address}`);
    }

    const current = await oracle.latest(chainId, account, slot);
    if (current.blockNumber.gte(blockNumber)) {
        logger.debug(`Slot ${slot} of ${account} on chain ${chainId} is already proven at block ${current.blockNumber.toString()}`);
        return {
            value: current.value, blockNumber: current.blockNumber.toNumber(), timestamp: current.timestamp.toNumber(), updated: false,
        };
    }

    const header = await relaySrcBlock(relay, remoteProvider, blockNumber, attesters);
    const proof = await buildSlotProof(remoteProvider, account, slot, blockNumber);
    const value = BigNumber.from(await remoteProvider.getStorageAt(account, slot, blockNumber));
    const tx = await oracle.proveSlot(chainId, account, slot, encodeBlockHeader(header), value, proof.rlpAccount, proof.accountProof, proof.storageProof);
    await tx.wait();

    const timestamp = BigNumber.from(header.timestamp).toNumber();
    logger.debug(`Proved slot ${slot} of ${account} on chain ${chainId} at block ${blockNumber}: ${value.toHexString()}`);
    return {
        value, blockNumber, timestamp, updated: true,
    };
}
