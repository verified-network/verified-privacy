import "dotenv/config";
import { ethers } from "ethers";
import * as fs from "fs";
import * as readline from "readline";
import { NoteLedger__factory, RelayContract__factory } from "../src-gen/types";
import { ChainProxy } from "../src/chain-proxy";
import GetProof from "../src/proofHandler/GetProof";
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
} from "../src/notes/note-ledger";
import {
  sealNotes,
  scanLedger,
  viewersOf,
  shareNote,
} from "../src/notes/viewing-keys";
import { chainRpcConfig } from "./constants";
import HEAP_ABI from "./abis/heapabi.json";

const _readline = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});
const ask = (q: string) =>
  new Promise<string>((res) => _readline.question(q, res));

async function selectChainId(promptTitle: string): Promise<number> {
  const supportedChains = Object.keys(chainRpcConfig)?.filter(
    (key) => chainRpcConfig[key]?.length > 0,
  );

  console.log(`\n${promptTitle}`);
  supportedChains.forEach((net, index) => {
    console.log(`  [${index + 1}] ${net}`);
  });

  while (true) {
    const answer = (
      await ask(`\nEnter choice (1-${supportedChains.length}): `)
    ).trim();
    const choice = parseInt(answer, 10);

    if (!isNaN(choice) && choice >= 1 && choice <= supportedChains.length) {
      return Number(supportedChains[choice - 1]);
    }
    console.log(
      `Invalid choice. Please input from 1 to ${supportedChains.length}.`,
    );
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

  console.log(
    `\nSource ChainId: ${srcChainId} -> Target ChainId: ${targetChainId} (Same-chain: ${isSameChain})\n`,
  );

  const deploymentsValues: any[] = Object.values(deployments);
  const srcDeployment = deploymentsValues.find(
    (v) => Number(v?.chainId) === Number(srcChainId),
  );
  const targetDeployment = deploymentsValues.find(
    (v) => Number(v?.chainId) === Number(targetChainId),
  );
  const keySet: any = Object.values(viewingKeys)?.find(
    (val: any) =>
      (val?.chainId && Number(val?.chainId) === Number(srcChainId)) ||
      (val?.chainId && Number(val?.chainId) === Number(targetChainId)),
  );

  if (!srcDeployment?.NoteLedger || !srcDeployment?.SellHeap) {
    throw new Error(
      `NoteLedger or SellHeap not deployed on Source ChainId: ${srcChainId}`,
    );
  }
  if (!targetDeployment?.NoteLedger || !targetDeployment?.BuyHeap) {
    throw new Error(
      `NoteLedger or BuyHeap not deployed on Target ChainId: ${targetChainId}`,
    );
  }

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

  const deployerPk = process.env.DEPLOYER_PRIVATE_KEY!;
  const deployerSrc = new ethers.Wallet(deployerPk, srcProvider);
  const deployerTarget = new ethers.Wallet(deployerPk, targetProvider);
  const buyerSrc = new ethers.Wallet(keySet.Buyer.pk, srcProvider);
  const buyerTarget = new ethers.Wallet(keySet.Buyer.pk, targetProvider);
  const sellerSrc = new ethers.Wallet(keySet.Seller.pk, srcProvider);
  const sellerTarget = new ethers.Wallet(keySet.Seller.pk, targetProvider);
  const matcherSrc = new ethers.Wallet(keySet.Matcher.pk, srcProvider);
  const matcherTarget = new ethers.Wallet(keySet.Matcher.pk, targetProvider);
  const otherUserWallet = new ethers.Wallet(keySet.User.pk);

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
    { role: "Seller", address: sellerSrc.address },
    { role: "User/Outsider", address: otherUserWallet.address },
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

  // Connect Ledgers and Deploy Relays (if cross-chain)
  const srcLedger = NoteLedger__factory.connect(
    srcDeployment.NoteLedger,
    deployerSrc,
  );
  const targetLedger = isSameChain
    ? await new NoteLedger__factory(deployerTarget).deploy(
        await getOverrides(targetProvider),
      )
    : NoteLedger__factory.connect(targetDeployment.NoteLedger, deployerTarget);
  if (isSameChain) await targetLedger.deployed();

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

    await (
      await targetLedger.setRelay(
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
      targetLedger.address,
      true,
      await getOverrides(srcProvider),
    )
  ).wait();
  await (
    await targetLedger.setTrustedLedger(
      srcChainId,
      srcLedger.address,
      true,
      await getOverrides(targetProvider),
    )
  ).wait();

  await (
    await srcLedger.setIssuer(
      sellerSrc.address,
      true,
      await getOverrides(srcProvider),
    )
  ).wait();
  await (
    await targetLedger.setIssuer(
      buyerTarget.address,
      true,
      await getOverrides(targetProvider),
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
    await targetLedger.setAuditor(
      matcherTarget.address,
      true,
      await getOverrides(targetProvider),
    )
  ).wait();

  await (
    await srcLedger
      .connect(sellerSrc)
      .registerViewingKey(
        keySet.Seller.publicKey,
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
  await (
    await srcLedger
      .connect(buyerSrc)
      .registerViewingKey(
        keySet.Buyer.publicKey,
        await getOverrides(srcProvider),
      )
  ).wait();
  await (
    await targetLedger
      .connect(buyerTarget)
      .registerViewingKey(
        keySet.Buyer.publicKey,
        await getOverrides(targetProvider),
      )
  ).wait();
  await (
    await targetLedger
      .connect(sellerTarget)
      .registerViewingKey(
        keySet.Seller.publicKey,
        await getOverrides(targetProvider),
      )
  ).wait();
  await (
    await targetLedger
      .connect(matcherTarget)
      .registerViewingKey(
        keySet.Matcher.publicKey,
        await getOverrides(targetProvider),
      )
  ).wait();

  // 1. Create Sell Order (Amount: 100, Price: 1) on Source Chain
  console.log(
    `\n--- 1. Creating Sell Order (Amount: 100, Price: 1) on Source Chain (${srcChainId}) ---`,
  );
  const srcSellHeap = new ethers.Contract(
    srcDeployment.SellHeap,
    HEAP_ABI,
    deployerSrc,
  );
  await (
    await srcSellHeap.insertSellOrders(
      1,
      1,
      100,
      await getOverrides(srcProvider),
    )
  ).wait();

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
  const rawSellNote = createNote(
    sellerSrc.address,
    orderType,
    encodeOrder(1, "SELL", 1, 100),
  );
  const sealedSell = sealNotes(
    [rawSellNote],
    domainSrc,
    await viewersOf(srcLedger, [sellerSrc.address]),
  );
  await (
    await srcLedger
      .connect(sellerSrc)
      .issue(
        encodeOutputs([rawSellNote]),
        ethers.utils.hexlify(ethers.utils.randomBytes(32)),
        sealedSell,
        await getOverrides(srcProvider),
      )
  ).wait();

  const sellNote = withOrigin(rawSellNote, domainSrc);
  const sellCommitment = noteCommitment(sellNote);
  const sourceHeapOrder = await srcSellHeap.getOrderbook();
  console.log(`SellHeap Orders : ${sourceHeapOrder}`);
  console.log(`SellHeap Orders length: ${sourceHeapOrder?.length}`);

  // Fork Source SellHeap to Target Chain via ChainProxy
  console.log(
    `\n--- 2. Forking Source SellHeap to Target Chain (${targetChainId}) via ChainProxy ---`,
  );
  const chainProxy = new ChainProxy(
    {
      srcContract: srcDeployment.SellHeap,
      relayContract: relayOnTarget?.address,
    },
    { url: srcRpcUrl, timeout: 30000 },
    { blockNr: undefined },
    { url: targetRpcUrl, timeout: 30000 },
    {
      gasLimit: "5000000",
      targetAccountEncryptedJsonPath: "./keystore.json",
      targetAccountPassword: "dev",
    },
  );
  await chainProxy.init();

  // Compute storage keys for Heap's _orderbook array (slot 0 = length, keccak256(0) + 0..2 = Order[0])
  const orderbookLength = await srcSellHeap.getOrderbook();
  const baseSlot = ethers.BigNumber.from(
    ethers.utils.keccak256(ethers.utils.hexZeroPad("0x00", 32)),
  );
  const fheapKeys: string[] = [ethers.utils.hexZeroPad("0x00", 32)];
  for (let i = 0; i < orderbookLength.length * 3; i++) {
    fheapKeys.push(ethers.utils.hexZeroPad(baseSlot.add(i).toHexString(), 32));
  }

  // Run ChainProxy migration steps using  eth_getProof
  const latestSrcBlockNum = await srcProvider.getBlockNumber();
  const srcBlockHex = ethers.utils.hexValue(latestSrcBlockNum);
  const latestBlock = await srcProvider.send("eth_getBlockByNumber", [
    srcBlockHex,
    false,
  ]);

  const rawProof = await srcProvider.send("eth_getProof", [
    srcDeployment.SellHeap,
    fheapKeys,
    srcBlockHex,
  ]);
  const initialValuesProof = new GetProof(rawProof);

  await relaySrcBlock(relayOnTarget, srcProvider, latestBlock.number, [
    (chainProxy as any).deployer,
  ]);
  await (chainProxy as any).cloneLogic();
  await (chainProxy as any).deployProxy();
  const migrated = await (chainProxy as any).initialStorageMigration(
    initialValuesProof,
    latestBlock.stateRoot,
    latestBlock.number,
  );
  if (!migrated) throw new Error("SellHeap proxy migration failed");

  const forkedSellHeapAddress = (chainProxy as any).proxyContract.address;
  console.log(
    `Forked SellHeap Proxy deployed on Target (${targetChainId}) at:`,
    forkedSellHeapAddress,
  );

  // Verify the Sell order (Price: 1, Amount: 100) from Source exists on the Forked SellHeap!

  const lenHex = await targetProvider.getStorageAt(forkedSellHeapAddress, 0);
  const _baseSlot = ethers.BigNumber.from(
    ethers.utils.keccak256(ethers.utils.hexZeroPad("0x00", 32)),
  );
  const orderId = ethers.BigNumber.from(
    await targetProvider.getStorageAt(
      forkedSellHeapAddress,
      _baseSlot.toHexString(),
    ),
  );
  const price = ethers.BigNumber.from(
    await targetProvider.getStorageAt(
      forkedSellHeapAddress,
      _baseSlot.add(1).toHexString(),
    ),
  );
  const amount = ethers.BigNumber.from(
    await targetProvider.getStorageAt(
      forkedSellHeapAddress,
      _baseSlot.add(2).toHexString(),
    ),
  );

  console.log(
    `Forked SellHeap Storage Length: ${ethers.BigNumber.from(
      lenHex,
    ).toNumber()}`,
  );
  console.log(
    `Forked SellHeap Top Order -> ID: ${orderId}, Price: ${price}, Amount: ${amount}`,
  );

  // Create buy orders on target chain
  console.log(
    `\n--- 3. Creating 3 Buy Orders on Target Chain (${targetChainId}) ---`,
  );
  const targetBuyHeap = new ethers.Contract(
    targetDeployment.BuyHeap,
    HEAP_ABI,
    deployerTarget,
  );
  await (
    await targetBuyHeap.insertBuyOrders(
      2,
      1,
      100,
      await getOverrides(targetProvider),
    )
  ).wait(); // Buy #1 (Matches Sell #1)
  await (
    await targetBuyHeap.insertBuyOrders(
      3,
      2,
      100,
      await getOverrides(targetProvider),
    )
  ).wait(); // Buy #2 (Unmatched but will be reassigned and imported only)
  await (
    await targetBuyHeap.insertBuyOrders(
      4,
      3,
      100,
      await getOverrides(targetProvider),
    )
  ).wait(); // Buy #3 (Unmatched and untouched on target)

  const domainTarget = await targetLedger.domainId();
  const rawBuy1 = createNote(
    buyerTarget.address,
    orderType,
    encodeOrder(2, "BUY", 1, 100),
  );
  const rawBuy2 = createNote(
    buyerTarget.address,
    orderType,
    encodeOrder(3, "BUY", 2, 100),
  );
  const rawBuy3 = createNote(
    buyerTarget.address,
    orderType,
    encodeOrder(4, "BUY", 3, 100),
  );

  const sealedBuys = sealNotes(
    [rawBuy1, rawBuy2, rawBuy3],
    domainTarget,
    await viewersOf(targetLedger, [buyerTarget.address]),
  );
  await (
    await targetLedger
      .connect(buyerTarget)
      .issue(
        encodeOutputs([rawBuy1, rawBuy2, rawBuy3]),
        ethers.utils.hexlify(ethers.utils.randomBytes(32)),
        sealedBuys,
        await getOverrides(targetProvider),
      )
  ).wait();

  const buy1Note = withOrigin(rawBuy1, domainTarget);
  const buy2Note = withOrigin(rawBuy2, domainTarget);
  const buy3Note = withOrigin(rawBuy3, domainTarget);

  const buy1Commitment = noteCommitment(buy1Note);
  const buy2Commitment = noteCommitment(buy2Note);
  const buy3Commitment = noteCommitment(buy3Note);

  // Match Sell #1 (Price 1) with Buy #1 (Price 1); Leave Buy #2 and Buy #3 Unmatched
  console.log(
    `\n--- 4. Matching Sell #1 (Price 1) with Buy #1 (Price 1) on Target (${targetChainId}) ---`,
  );

  // Move Buy #1 to Source Ledger, import it, and share it so Source Matcher can read it
  await (
    await targetLedger
      .connect(buyerTarget)
      .reassign(
        encodeInputs([buy1Note]),
        srcChainId,
        srcLedger.address,
        await getOverrides(targetProvider),
      )
  ).wait();

  if (!isSameChain) {
    await importNote(
      srcLedger,
      relayOnSrc,
      targetProvider,
      targetLedger,
      buy1Commitment,
      [deployerSrc],
    );
  }
  await shareNote(
    srcLedger.connect(buyerSrc),
    buy1Note,
    await viewersOf(srcLedger, [buyerSrc.address]),
    buy1Commitment,
  );
  await (
    await srcLedger
      .connect(sellerSrc)
      .execute(
        encodeInputs([sellNote]),
        "0x",
        "0x",
        await getOverrides(srcProvider),
      )
  ).wait();
  await (
    await srcLedger
      .connect(buyerSrc)
      .execute(
        encodeInputs([buy1Note]),
        "0x",
        "0x",
        await getOverrides(srcProvider),
      )
  ).wait();
  console.log(
    "Matched and consumed Sell #1 and Buy #1. Buy #2 and Buy #3 left unmatched",
  );

  // Sync Back to Source Chain
  console.log(
    `\n--- 5. Syncing Back to Source (${srcChainId}) and Testing Visibility ---`,
  );

  // Reassign and Import Buy #2 to Source, but don't shareNote(commitment exists but payload stays unreadable)
  await (
    await targetLedger
      .connect(buyerTarget)
      .reassign(
        encodeInputs([buy2Note]),
        srcChainId,
        srcLedger.address,
        await getOverrides(targetProvider),
      )
  ).wait();

  if (!isSameChain) {
    // Sync spent nullifiers (Sell #1 and Buy #1) reassignment of Buy #2 back to Source
    await syncLedger(srcLedger, relayOnSrc, targetProvider, targetLedger, [
      deployerSrc,
    ]);
    // Import Buy #2 to Source (commitment becomes ACTIVE on Source)
    await importNote(
      srcLedger,
      relayOnSrc,
      targetProvider,
      targetLedger,
      buy2Commitment,
      [deployerSrc],
    );
  }

  // Verify All 4 Orders on Source Ledger
  console.log(
    `\n--- 6. Verifying All 4 Orders on Source Ledger (${srcChainId}) ---`,
  );
  const srcMatcherView = await scanLedger(srcLedger, {
    privateKey: keySet.Matcher.privateKey,
    publicKey: keySet.Matcher.publicKey,
  });

  console.log(
    "1. Source Sell #1  Spent?:",
    await srcLedger.isNullifierSpent(nullifierOf(sellCommitment)),
    "| Status?:",
    await srcLedger.noteStatus(sellCommitment),
    "| Matcher can read?:",
    srcMatcherView.notes.has(sellCommitment),
  ); // Expected: true | 2 | true

  console.log(
    "2. Matched Buy #1  Spent?:",
    await srcLedger.isNullifierSpent(nullifierOf(buy1Commitment)),
    "| Status?:",
    await srcLedger.noteStatus(buy1Commitment),
    "| Matcher can read?:",
    srcMatcherView.notes.has(buy1Commitment),
  ); // Expected: true | 2 | true

  // Order 3: Unmatched Target Buy #2 (Reassigned and Imported to Source, NOT Shared)
  console.log(
    "3. Unmatched Buy #2  Spent?:",
    await srcLedger.isNullifierSpent(nullifierOf(buy2Commitment)),
    "| Status?:",
    await srcLedger.noteStatus(buy2Commitment),
    "| Matcher can read?:",
    srcMatcherView.notes.has(buy2Commitment),
  ); // Expected: false | 1 | false

  // Order 4: Unmatched Target Buy #3 (Left Untouched on Target)
  console.log(
    "4. Untouched Buy #3  Spent?:",
    await srcLedger.isNullifierSpent(nullifierOf(buy3Commitment)),
    "| Status?:",
    await srcLedger.noteStatus(buy3Commitment),
    "| Matcher can read?:",
    srcMatcherView.notes.has(buy3Commitment),
  ); // Expected: false | 0 | false

  _readline.close();
}

main().catch((err) => {
  console.error(err);
  _readline.close();
  process.exit(1);
});
