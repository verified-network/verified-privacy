import "dotenv/config";
import { ethers } from "ethers";
import * as fs from "fs";
import * as readline from "readline";
import { NoteLedger__factory, RelayContract__factory } from "../src-gen/types";
import { relaySrcBlock } from "../src/chain-proxy";
import {
  createNote,
  encodeInputs,
  encodeOutputs,
  importNote,
  noteCommitment,
  noteTypeOf,
  nullifierOf,
  withOrigin,
  syncLedger,
  buildReassignmentProof,
} from "../src/notes/note-ledger";
import { sealNotes, viewersOf } from "../src/notes/viewing-keys";
import { chainRpcConfig } from "./constants";

const _readline = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});
const ask = (q: string) =>
  new Promise<string>((res) => _readline.question(q, res));

async function selectChainId(promptTitle: string): Promise<number> {
  const supportedChains = Object.keys(chainRpcConfig)?.filter(
    (k) => chainRpcConfig[k]?.length > 0,
  );
  console.log(`\n${promptTitle}`);
  supportedChains.forEach((net, i) => console.log(`  [${i + 1}] ${net}`));
  while (true) {
    const choice = parseInt(
      (await ask(`\nEnter choice (1-${supportedChains.length}): `)).trim(),
      10,
    );
    if (!isNaN(choice) && choice >= 1 && choice <= supportedChains.length) {
      return Number(supportedChains[choice - 1]);
    }
  }
}

async function getOverrides(provider: ethers.providers.JsonRpcProvider) {
  const block = await provider.getBlock("latest");
  const baseFee = block.baseFeePerGas || ethers.utils.parseUnits("25", "gwei");
  const priorityFee = ethers.utils.parseUnits("2", "gwei");
  return {
    maxPriorityFeePerGas: priorityFee,
    maxFeePerGas: baseFee.mul(2).add(priorityFee),
  };
}

async function main() {
  const deployments = JSON.parse(fs.readFileSync("deployments.json", "utf8"));
  const viewingKeys = JSON.parse(fs.readFileSync("viewingkeys.json", "utf8"));

  const srcChainId = await selectChainId("Select Source ChainId:");
  const targetChainId = await selectChainId("Select Target ChainId:");
  const isSameChain = srcChainId === targetChainId;

  const srcDeployment = (Object.values(deployments) as any[]).find(
    (v) => Number(v?.chainId) === Number(srcChainId),
  );

  if (!srcDeployment?.NoteLedger) {
    throw new Error(`NoteLedger not deployed on Source ChainId: ${srcChainId}`);
  }

  const keySet: any = Object.values(viewingKeys)?.find(
    (val: any) =>
      (val?.chainId && Number(val?.chainId) === Number(srcChainId)) ||
      (val?.chainId && Number(val?.chainId) === Number(targetChainId)),
  );

  if (
    !keySet ||
    !keySet?.Buyer ||
    !keySet?.Matcher ||
    !keySet?.Seller ||
    !keySet?.User
  ) {
    throw new Error(
      `Viewing keys not generated for ${srcChainId} or ${targetChainId} chainIds. Generate viewing keys for any of the chains and try again`,
    );
  }

  const srcRpcUrl = chainRpcConfig[srcChainId];
  const targetRpcUrl = chainRpcConfig[targetChainId];
  const srcProvider = new ethers.providers.JsonRpcProvider(srcRpcUrl);
  const targetProvider = new ethers.providers.JsonRpcProvider(targetRpcUrl);

  const deployerSrc = new ethers.Wallet(
    process.env.DEPLOYER_PRIVATE_KEY!,
    srcProvider,
  );
  const deployerTarget = new ethers.Wallet(
    process.env.DEPLOYER_PRIVATE_KEY!,
    targetProvider,
  );
  const buyerSrc = new ethers.Wallet(keySet.Buyer.pk, srcProvider);
  const buyerTarget = new ethers.Wallet(keySet.Buyer.pk, targetProvider);
  const matcherSrc = new ethers.Wallet(keySet.Matcher.pk, srcProvider);

  // Fund all accounts if either Source or Target is local (chainId 17, 18)
  const testChains = [17, 18];
  const activeChains = [
    { chainId: Number(srcChainId), provider: srcProvider, label: "Source" },
    {
      chainId: Number(targetChainId),
      provider: targetProvider,
      label: "Target",
    },
  ];

  const participants = [
    { role: "Deployer", address: deployerSrc.address },
    { role: "Matcher", address: matcherSrc.address },
    { role: "Buyer", address: buyerSrc.address },
    // { role: "Seller", address: sellerSrc.address },
    // { role: "User/Outsider", address: otherUserWallet.address },
  ];

  for (const chain of activeChains) {
    if (testChains.includes(chain.chainId)) {
      try {
        await chain.provider.getNetwork();
      } catch (err) {
        throw new Error(
          `Local Anvil node is not running on ${chain.label} chainId ${chain.chainId} Start it first.`,
        );
      }

      const whaleSigner = new ethers.Wallet(
        "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
        chain.provider,
      );

      console.log(
        `\n--- Funding Accounts on Local Anvil (${chain.label} ChainId: ${chain.chainId}) ---`,
      );
      for (const p of participants) {
        const tx = await whaleSigner.sendTransaction({
          to: p.address,
          value: ethers.utils.parseEther("100"),
        });
        await tx.wait();
        console.log(
          `Funded ${p.role} (${p.address}) with 100 ETH on chain ${chain.chainId}`,
        );
      }
    }
  }

  // Set live chain Topup Reminder???
  const publicChains = activeChains.filter(
    (chn) => !testChains.includes(chn.chainId),
  );
  if (publicChains.length > 0) {
    for (const pub of publicChains) {
      console.log(
        `\nREMINDER: Make sure these addresses are funded with gas on ${pub.label} chain (ChainId: ${pub.chainId}):`,
      );
      participants.forEach((p) => {
        console.log(`- ${p.role}: ${p.address}`);
      });
      console.log("");
    }
  }

  // Connect Ledgers and Setup Relays
  console.log(
    `\n--- 1. Deploying 2 Note Ledger on Target as Forks (${targetChainId}) ---`,
  );
  const srcLedger = NoteLedger__factory.connect(
    srcDeployment.NoteLedger,
    deployerSrc,
  );

  let relayOnTarget: any;
  let relayOnSrc: any;
  if (!isSameChain) {
    relayOnTarget = await new RelayContract__factory(deployerTarget).deploy(
      srcChainId,
      await getOverrides(targetProvider),
    );
    relayOnSrc = await new RelayContract__factory(deployerSrc).deploy(
      targetChainId,
      await getOverrides(srcProvider),
    );
    await Promise.all([relayOnTarget.deployed(), relayOnSrc.deployed()]);
  }

  const fork1 = await new NoteLedger__factory(deployerTarget).deploy(
    await getOverrides(targetProvider),
  );
  const fork2 = await new NoteLedger__factory(deployerTarget).deploy(
    await getOverrides(targetProvider),
  );
  await Promise.all([fork1.deployed(), fork2.deployed()]);
  console.log("Fork 1 Writable Ledger:", fork1.address);
  console.log("Fork 2 Writable Ledger:", fork2.address);

  if (!isSameChain) {
    await (
      await fork1.setRelay(
        srcChainId,
        relayOnTarget.address,
        await getOverrides(targetProvider),
      )
    ).wait();
    await (
      await fork2.setRelay(
        srcChainId,
        relayOnTarget.address,
        await getOverrides(targetProvider),
      )
    ).wait();
    await (
      await srcLedger.setRelay(
        targetChainId,
        relayOnSrc.address,
        await getOverrides(srcProvider),
      )
    ).wait();
  }

  await (
    await srcLedger.setTrustedLedger(
      targetChainId,
      fork1.address,
      true,
      await getOverrides(srcProvider),
    )
  ).wait();
  await (
    await srcLedger.setTrustedLedger(
      targetChainId,
      fork2.address,
      true,
      await getOverrides(srcProvider),
    )
  ).wait();
  await (
    await fork1.setTrustedLedger(
      srcChainId,
      srcLedger.address,
      true,
      await getOverrides(targetProvider),
    )
  ).wait();
  await (
    await fork2.setTrustedLedger(
      srcChainId,
      srcLedger.address,
      true,
      await getOverrides(targetProvider),
    )
  ).wait();

  await (
    await srcLedger.setIssuer(
      buyerSrc.address,
      true,
      await getOverrides(srcProvider),
    )
  ).wait();
  await (
    await srcLedger.setAuditor(
      matcherSrc.address,
      true,
      await getOverrides(srcProvider),
    )
  ).wait();
  await (
    await srcLedger
      .connect(buyerSrc)
      .registerViewingKey(
        keySet.Buyer.publicKey,
        await getOverrides(srcProvider),
      )
  ).wait();
  await (
    await srcLedger
      .connect(matcherSrc)
      .registerViewingKey(
        keySet.Matcher.publicKey,
        await getOverrides(srcProvider),
      )
  ).wait();

  // Issue an Encrypted Order Note on Source Chain and Reassign to Fork 1
  console.log(
    `\n--- 2. Issuing Order Note on Source (${srcChainId}) and Reassigning to Fork 1 ---`,
  );
  const orderType = noteTypeOf("Order");
  const encodeOrder = (
    id: number,
    side: string,
    price: number,
    amount: number,
  ) =>
    ethers.utils.defaultAbiCoder.encode(
      ["uint256", "string", "uint256", "uint256"],
      [id, side, price, amount],
    );

  const domainSrc = await srcLedger.domainId();
  const rawOrder = createNote(
    buyerSrc.address,
    orderType,
    encodeOrder(10, "BUY", 500, 20),
  );
  const sealedOrder = sealNotes(
    [rawOrder],
    domainSrc,
    await viewersOf(srcLedger, [buyerSrc.address]),
  );

  await (
    await srcLedger
      .connect(buyerSrc)
      .issue(
        encodeOutputs([rawOrder]),
        ethers.utils.hexlify(ethers.utils.randomBytes(32)),
        sealedOrder,
        await getOverrides(srcProvider),
      )
  ).wait();

  const orderNote = withOrigin(rawOrder, domainSrc);
  const commitment = noteCommitment(orderNote);
  console.log("Issued Order Commitment:", commitment);

  await (
    await srcLedger
      .connect(buyerSrc)
      .reassign(
        encodeInputs([orderNote]),
        targetChainId,
        fork1.address,
        await getOverrides(srcProvider),
      )
  ).wait();
  console.log("Reassigned note from Source to Fork 1.");

  // Test Cross-Fork(Fork 2 tries to import Fork 1's Note)
  console.log(
    "\n--- 3. Testing Test Cross-Fork(Fork 2 tries to import Fork 1's Note) ---",
  );
  if (!isSameChain) {
    const srcBlock = await srcProvider.getBlockNumber();
    await relaySrcBlock(relayOnTarget, srcProvider, srcBlock, [deployerTarget]);
    const proof = await buildReassignmentProof(
      srcProvider,
      srcLedger.address,
      commitment,
      srcBlock,
    );

    try {
      await fork2.importNote(
        commitment,
        srcChainId,
        srcLedger.address,
        1,
        srcBlock,
        proof.rlpAccount,
        proof.accountProof,
        proof.storageProof,
      );
      console.error(
        "Test Failed: Fork 2 was able to import Fork 1's note. It is expected to fail",
      );
    } catch (err: any) {
      console.log(
        "Fork 2 import blocked as expected. Revert reason:",
        err?.reason || err?.message,
      );
    }

    // import into Fork 1
    await importNote(fork1, relayOnTarget, srcProvider, srcLedger, commitment, [
      deployerTarget,
    ]);
  }
  console.log("Fork 1 imported note successfully");

  // 4. Consume Note on Fork 1 and Sync Back to Source Chain
  console.log("\n--- 4. Consuming Note on Fork 1 Syncing Back to Source ---");
  await (
    await fork1
      .connect(buyerTarget)
      .execute(
        encodeInputs([orderNote]),
        "0x",
        "0x",
        await getOverrides(targetProvider),
      )
  ).wait();
  console.log("Note consumed on Fork 1");

  if (!isSameChain) {
    await syncLedger(srcLedger, relayOnSrc, targetProvider, fork1, [
      deployerSrc,
    ]);
  }

  // 5. Double Spend Verification Across Fork 1, Fork 2, and Source
  console.log(
    "\n--- 5. Verifying Double Spend Prevention Across Fork 1, Fork 2, and Source ---",
  );
  const nullifier = nullifierOf(commitment);
  console.log(
    "Is Nullifier marked spent on Source Ledger?",
    await srcLedger.isNullifierSpent(nullifier),
  ); // Expected: true

  if (!nullifier) {
    console.error(
      "Test failed: Nullifier is not marked spent on source chain. It is expected to be marked spent",
    );
  }

  const targets = [
    { name: "Fork 1", contract: fork1.connect(buyerTarget) },
    { name: "Fork 2", contract: fork2.connect(buyerTarget) },
    { name: "Source Ledger", contract: srcLedger.connect(buyerSrc) },
  ];

  for (const target of targets) {
    try {
      await target.contract.callStatic.execute(
        encodeInputs([orderNote]),
        "0x",
        "0x",
      );
      console.error(
        `Test Failed: Double-spend succeeded on ${target.name}. It is expected to fail`,
      );
    } catch (err: any) {
      console.log(
        `Double spend blocked on ${target.name}. Revert reason:`,
        err.reason || err.message,
      );
    }
  }

  _readline.close();
}

main().catch((err) => {
  console.error(err);
  _readline.close();
  process.exit(1);
});
