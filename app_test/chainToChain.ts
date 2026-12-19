import "dotenv/config";
import { ethers } from "ethers";
import * as fs from "fs";
import * as readline from "readline";
import { NoteLedger__factory, RelayContract__factory } from "../src-gen/types";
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
  // Load deployments.json and viewingkeys.json
  let deployments: any;
  let viewingKeys: any;

  try {
    deployments = JSON.parse(fs.readFileSync("deployments.json", "utf8"));
  } catch (err) {
    throw new Error(
      "deployments.json not found. Deploy contracts and try again.",
    );
  }

  try {
    viewingKeys = JSON.parse(fs.readFileSync("viewingkeys.json", "utf8"));
  } catch (err) {
    throw new Error(
      "viewingkeys.json not found. Generate viewing keys and try again.",
    );
  }

  // Ask for Source and Target ChainId
  const srcChainId = await selectChainId("Select Source ChainId:");
  const targetChainId = await selectChainId("Select Target ChainId:");
  const isSameChain = srcChainId === targetChainId;

  console.log(
    `\nSource ChainId: ${srcChainId} -> Target ChainId: ${targetChainId} (Same-chain: ${isSameChain})\n`,
  );

  const deploymentsValues: any[] = Object.values(deployments);
  const srcDeployment = deploymentsValues.find(
    (val) => val?.chainId && Number(val.chainId) === srcChainId,
  );
  const targetDeployment = deploymentsValues.find(
    (val) => val?.chainId && Number(val.chainId) === targetChainId,
  );

  if (!srcDeployment?.NoteLedger) {
    throw new Error(`NoteLedger not deployed on Source ChainId: ${srcChainId}`);
  }
  if (
    !targetDeployment?.NoteLedger ||
    !targetDeployment?.BuyHeap ||
    !targetDeployment?.SellHeap
  ) {
    throw new Error(
      `Contracts (NoteLedger, BuyHeap, SellHeap) not deployed on Target ChainId: ${targetChainId}`,
    );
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
      `Viewing keys not generated for ${srcChainId} or ${targetChainId} chainIds. Generate viewing keys for any of the chain and try again`,
    );
  }

  let targetRelayAddress: string | null = null;
  let srcRelayAddress: string | null = null;

  if (!isSameChain) {
    targetRelayAddress =
      (
        await ask(
          `Paste deployed Relay Address on Target Chain (${targetChainId}) [Enter to deploy new]: `,
        )
      ).trim() || null;
    srcRelayAddress =
      (
        await ask(
          `Paste deployed Relay Address on Source Chain (${srcChainId}) [Enter to deploy new]: `,
        )
      ).trim() || null;
  }

  // Setup Providers and Wallets
  const srcProvider = new ethers.providers.JsonRpcProvider(
    chainRpcConfig[srcChainId],
  );
  const targetProvider = new ethers.providers.JsonRpcProvider(
    chainRpcConfig[targetChainId],
  );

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

  console.log(
    `\n--- Checking all accounts to either fund on local chains or set funding reminders on live chains`,
  );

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

  // Log addresses for better debugging???
  console.log(
    "Deployer:",
    deployerSrc.address,
    "| Matcher:",
    matcherSrc.address,
    "| Buyer:",
    buyerSrc.address,
    "| Seller:",
    sellerSrc.address,
    "| User/Outsider:",
    otherUserWallet.address,
  );

  // Connect Ledgers and Setup Relays
  console.log(
    `\n--- 1. Connecting Ledgers (${srcChainId} -> ${targetChainId}) and Configuring Trust ---`,
  );

  const srcLedger = NoteLedger__factory.connect(
    srcDeployment.NoteLedger,
    deployerSrc,
  );
  const targetLedger = isSameChain
    ? await new NoteLedger__factory(deployerTarget).deploy(
        await getOverrides(targetProvider),
      )
    : NoteLedger__factory.connect(targetDeployment.NoteLedger, deployerTarget);

  if (isSameChain) {
    await targetLedger.deployed();
    console.log(
      "Same chain Target Fork NoteLedger deployed at:",
      targetLedger.address,
    );
  }

  let relayOnTarget: any;
  let relayOnSrc: any;

  if (!isSameChain) {
    relayOnTarget = targetRelayAddress
      ? RelayContract__factory.connect(targetRelayAddress, deployerTarget)
      : await new RelayContract__factory(deployerTarget).deploy(
          srcChainId,
          await getOverrides(targetProvider),
        );

    relayOnSrc = srcRelayAddress
      ? RelayContract__factory.connect(srcRelayAddress, deployerSrc)
      : await new RelayContract__factory(deployerSrc).deploy(
          targetChainId,
          await getOverrides(srcProvider),
        );

    if (!targetRelayAddress) await relayOnTarget.deployed();
    if (!srcRelayAddress) await relayOnSrc.deployed();

    console.log(`Relay on Target (${targetChainId}):`, relayOnTarget.address);
    console.log(`Relay on Source (${srcChainId}):`, relayOnSrc.address);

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
      buyerSrc.address,
      true,
      await getOverrides(srcProvider),
    )
  ).wait();
  await (
    await srcLedger.setIssuer(
      sellerSrc.address,
      true,
      await getOverrides(srcProvider),
    )
  ).wait();

  // Register Auditors and Viewing Keys
  console.log(
    "\n--- 2. Setting Matcher as Auditor and Registering Viewing Keys ---",
  );
  const matcherVK = keySet.Matcher;
  const buyerVK = keySet.Buyer;
  const sellerVK = keySet.Seller;
  const outsiderVK = keySet.User;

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
      .connect(buyerSrc)
      .registerViewingKey(buyerVK.publicKey, await getOverrides(srcProvider))
  ).wait();
  await (
    await srcLedger
      .connect(sellerSrc)
      .registerViewingKey(sellerVK.publicKey, await getOverrides(srcProvider))
  ).wait();
  await (
    await srcLedger
      .connect(matcherSrc)
      .registerViewingKey(matcherVK.publicKey, await getOverrides(srcProvider))
  ).wait();

  await (
    await targetLedger
      .connect(buyerTarget)
      .registerViewingKey(buyerVK.publicKey, await getOverrides(targetProvider))
  ).wait();
  await (
    await targetLedger
      .connect(sellerTarget)
      .registerViewingKey(
        sellerVK.publicKey,
        await getOverrides(targetProvider),
      )
  ).wait();
  await (
    await targetLedger
      .connect(matcherTarget)
      .registerViewingKey(
        matcherVK.publicKey,
        await getOverrides(targetProvider),
      )
  ).wait();

  // Issue Encrypted Buy and Sell Orders on Source Chain
  console.log(
    `\n--- 3. Issuing Encrypted Buy and Sell Orders on Source Chain (${srcChainId}) ---`,
  );
  const orderType = noteTypeOf("Order");
  const encodeOrder = (
    orderId: number,
    side: string,
    price: number,
    amount: number,
  ) =>
    ethers.utils.defaultAbiCoder.encode(
      ["uint256", "string", "uint256", "uint256"],
      [orderId, side, price, amount],
    );

  const rawBuyNote = createNote(
    buyerSrc.address,
    orderType,
    encodeOrder(1, "BUY", 2500, 10),
  );
  const rawSellNote = createNote(
    sellerSrc.address,
    orderType,
    encodeOrder(2, "SELL", 2400, 10),
  );

  const domainSrc = await srcLedger.domainId();
  const encryptedBuy = sealNotes(
    [rawBuyNote],
    domainSrc,
    await viewersOf(srcLedger, [buyerSrc.address]),
  );
  const encryptedSell = sealNotes(
    [rawSellNote],
    domainSrc,
    await viewersOf(srcLedger, [sellerSrc.address]),
  );

  const buyIssuanceId = ethers.utils.hexlify(ethers.utils.randomBytes(32));
  const sellIssuanceId = ethers.utils.hexlify(ethers.utils.randomBytes(32));

  await (
    await srcLedger
      .connect(buyerSrc)
      .issue(
        encodeOutputs([rawBuyNote]),
        buyIssuanceId,
        encryptedBuy,
        await getOverrides(srcProvider),
      )
  ).wait();
  await (
    await srcLedger
      .connect(sellerSrc)
      .issue(
        encodeOutputs([rawSellNote]),
        sellIssuanceId,
        encryptedSell,
        await getOverrides(srcProvider),
      )
  ).wait();

  const buyNote = withOrigin(rawBuyNote, domainSrc);
  const sellNote = withOrigin(rawSellNote, domainSrc);
  const buyCommitment = noteCommitment(buyNote);
  const sellCommitment = noteCommitment(sellNote);

  console.log("Encrypted Buy Order Commitment:", buyCommitment);
  console.log("Encrypted Sell Order Commitment:", sellCommitment);

  // Verify Encryption and Decryption
  console.log(
    "\n--- 4. Testing Encryption and Decryption (Outsider vs Matcher) ---",
  );
  const outsiderView = await scanLedger(srcLedger, {
    privateKey: outsiderVK.privateKey,
    publicKey: outsiderVK.publicKey,
  });
  const matcherView = await scanLedger(srcLedger, {
    privateKey: matcherVK.privateKey,
    publicKey: matcherVK.publicKey,
  });
  console.log("Outsider decrypted notes count:", outsiderView.notes.size); // Expected: 0
  console.log("Matcher decrypted notes count:", matcherView.notes.size); // Expected: at least 2

  if (outsiderView.notes.size > 0) {
    console.error(
      "Test Failed: Outsider decrypted notes count is greater than 0. It is expected to be 0.",
    );
  }

  if (outsiderView.notes.size < 2) {
    console.error(
      "Test Failed: Matcher decrypted notes count is lesser than 2. It is expected to at least 2",
    );
  }

  // Move Orders from Source Chain to Target Chain
  console.log(`\n--- 5. Moving Orders (${srcChainId} -> ${targetChainId}) ---`);
  await (
    await srcLedger
      .connect(buyerSrc)
      .reassign(
        encodeInputs([buyNote]),
        targetChainId,
        targetLedger.address,
        await getOverrides(srcProvider),
      )
  ).wait();
  await (
    await srcLedger
      .connect(sellerSrc)
      .reassign(
        encodeInputs([sellNote]),
        targetChainId,
        targetLedger.address,
        await getOverrides(srcProvider),
      )
  ).wait();

  if (!isSameChain) {
    await importNote(
      targetLedger,
      relayOnTarget,
      srcProvider,
      srcLedger,
      buyCommitment,
      [deployerTarget],
    );
    await importNote(
      targetLedger,
      relayOnTarget,
      srcProvider,
      srcLedger,
      sellCommitment,
      [deployerTarget],
    );
  }

  // Share encrypted envelopes with Target Chain viewers/auditor
  await shareNote(
    targetLedger.connect(buyerTarget),
    buyNote,
    await viewersOf(targetLedger, [buyerSrc.address]),
    buyCommitment,
  );
  await shareNote(
    targetLedger.connect(sellerTarget),
    sellNote,
    await viewersOf(targetLedger, [sellerSrc.address]),
    sellCommitment,
  );
  console.log(
    `Both orders locked on ${srcChainId} and imported to ${targetChainId}`,
  );

  // 9. Match Orders in FHeap and Consume Notes on Target Chain
  console.log(
    `\n--- 6. Matching Orders in Heap.sol and Consuming Notes on Target Chain (${targetChainId}) ---`,
  );
  const buyHeap = new ethers.Contract(
    targetDeployment.BuyHeap,
    HEAP_ABI,
    deployerTarget,
  );
  const sellHeap = new ethers.Contract(
    targetDeployment.SellHeap,
    HEAP_ABI,
    deployerTarget,
  );

  await (
    await buyHeap.insertBuyOrders(
      1,
      2500,
      10,
      await getOverrides(targetProvider),
    )
  ).wait();
  await (
    await sellHeap.insertSellOrders(
      2,
      2400,
      10,
      await getOverrides(targetProvider),
    )
  ).wait();

  const topBuy = await buyHeap.getTop();
  const topSell = await sellHeap.getTop();
  console.log(
    `Heap Top Buy -> ID: ${topBuy.orderId}, Price: ${topBuy.price}, Amount: ${topBuy.amount}`,
  );
  console.log(
    `Heap Top Sell -> ID: ${topSell.orderId}, Price: ${topSell.price}, Amount: ${topSell.amount}`,
  );

  if (topBuy.price.gte(topSell.price)) {
    await (await buyHeap.removeMax(await getOverrides(targetProvider))).wait();
    await (await sellHeap.removeMin(await getOverrides(targetProvider))).wait();
    console.log("Orders matched and popped from Heap");

    await (
      await targetLedger
        .connect(buyerTarget)
        .execute(
          encodeInputs([buyNote]),
          "0x",
          "0x",
          await getOverrides(targetProvider),
        )
    ).wait();
    await (
      await targetLedger
        .connect(sellerTarget)
        .execute(
          encodeInputs([sellNote]),
          "0x",
          "0x",
          await getOverrides(targetProvider),
        )
    ).wait();
  }

  // 10. Sync Back to Source Chain and Test Double-Spend Prevention
  console.log(
    `\n--- 7. Syncing Back to Source Chain (${srcChainId}) and Testing Double-Spend Prevention ---`,
  );
  if (!isSameChain) {
    await syncLedger(srcLedger, relayOnSrc, targetProvider, targetLedger, [
      deployerSrc,
    ]);
  }

  const isBuySpentOnSrc = await srcLedger.isNullifierSpent(
    nullifierOf(buyCommitment),
  );
  console.log(
    `Is Buy Order Nullifier marked spent on Source (${srcChainId})?`,
    isBuySpentOnSrc,
  );

  if (!isBuySpentOnSrc) {
    console.error(
      "Test Failed: Buy Order Nullifier is not marked spent on source chain. It is expected to be marked spent.",
    );
  }

  try {
    await srcLedger
      .connect(buyerSrc)
      .callStatic.execute(encodeInputs([buyNote]), "0x", "0x");
    console.error(
      "Test Failed: Double spend succeeded. It is expected to fail.",
    );
  } catch (err: any) {
    console.log(
      `Double-spend blocked on Source (${srcChainId}) Revert reason:`,
      err.reason || err.message,
    );
  }

  _readline.close();
}

main().catch((err) => {
  console.error(err);
  _readline.close();
  process.exit(1);
});
