import { ethers } from "ethers";
import * as readline from "readline";
import { deriveViewingKey } from "../src/notes/viewing-keys";
import * as fs from "fs";
import { chainRpcConfig } from "./constants";

const _readline = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

const ask = (question: string) =>
  new Promise((resolve) => _readline.question(question, resolve));

async function selectNetwork() {
  const supportedChains = Object.keys(chainRpcConfig)?.filter(
    (key) => chainRpcConfig[key]?.length > 0,
  );

  let deployments: any;

  try {
    deployments = JSON.parse(fs.readFileSync("deployments.json", "utf8"));
  } catch (err) {
    throw new Error(
      "NoteLedger has not been deployed. Deploy NoteLedger to any chain/network and try again. ",
    );
  }

  const networks = Object.keys(deployments)?.filter(
    (netw) =>
      deployments[netw]?.chainId &&
      deployments[netw]?.["NoteLedger"]?.length > 0 &&
      supportedChains?.includes(String(deployments[netw]?.chainId)),
  );

  if (!networks || networks?.length === 0) {
    throw new Error(
      "NoteLedger has not been deployed. Deploy NoteLedger to any chain/network and try again. ",
    );
  }

  console.log("\nSelect Network:");
  networks.forEach((net, index) => {
    console.log(
      `  [${index + 1}] ${net} (ChainId: ${
        deployments[net]["chainId"]
      } Address: ${deployments[net]["NoteLedger"]})`,
    );
  });

  while (true) {
    const answer = (
      (await ask(`\nEnter choice (1-${networks.length}): `)) as any
    ).trim();
    const choice = parseInt(answer, 10);

    if (!isNaN(choice) && choice >= 1 && choice <= networks.length) {
      const choiceKey = networks[choice - 1];
      return {
        name: choiceKey,
        chainId: deployments[choiceKey]["chainId"],
        address: deployments[choiceKey]["NoteLedger"],
      };
    }
    console.log(`Invalid choice. Please input from 1 to ${networks.length}.`);
  }
}

async function main() {
  const selectedNetwork = await selectNetwork();
  console.log(
    `\nSelected Network: ${selectedNetwork.name} (ChainId: ${selectedNetwork.chainId} Address: ${selectedNetwork.address})\n`,
  );
  const MATCHER_PRIVATE_KEY: any = process.env.MATCHER_PRIVATE_KEY;
  const BUYER_PRIVATE_KEY: any = process.env.BUYER_PRIVATE_KEY;
  const SELLER_PRIVATE_KEY: any = process.env.SELLER_PRIVATE_KEY;
  const USER_PRIVATE_KEY: any = process.env.USER_PRIVATE_KEY;
  const matcherPk =
    (
      (await ask(
        MATCHER_PRIVATE_KEY?.length > 0
          ? "Paste Matcher/Auditor private key [Press Enter to use MATCHER_PRIVATE_KEY from .env]:"
          : "Paste Matcher/Auditor private key:",
      )) as any
    ).trim() || MATCHER_PRIVATE_KEY;
  const traderPk =
    (
      (await ask(
        BUYER_PRIVATE_KEY?.length > 0
          ? "Paste Trader(Buyer) private key [Press Enter to use BUYER_PRIVATE_KEY from .env]:"
          : "Paste Trader(Buyer) private key:",
      )) as any
    ).trim() || BUYER_PRIVATE_KEY;
  const traderBPk =
    (
      (await ask(
        SELLER_PRIVATE_KEY?.length > 0
          ? "Paste Trader(Seller) private key [Press Enter to use SELLER_PRIVATE_KEY from .env]:"
          : "Paste Trader(Seller) private key:",
      )) as any
    ).trim() || SELLER_PRIVATE_KEY;
  const traderCPk =
    (
      (await ask(
        USER_PRIVATE_KEY?.length > 0
          ? "Paste Regular User private key [Press Enter to use USER_PRIVATE_KEY from .env]:"
          : "Paste Regular User private key:",
      )) as any
    ).trim() || USER_PRIVATE_KEY;

  const matcherWallet = new ethers.Wallet(matcherPk);
  const traderWallet = new ethers.Wallet(traderPk);
  const traderBWallet = new ethers.Wallet(traderBPk);
  const traderCWallet = new ethers.Wallet(traderCPk);

  const provider = new ethers.providers.JsonRpcProvider(
    chainRpcConfig[Number(selectedNetwork.chainId)],
  );

  const noteLedgerContract = new ethers.Contract(
    selectedNetwork?.address,
    [
      {
        inputs: [],
        name: "domainId",
        outputs: [
          {
            internalType: "bytes32",
            name: "",
            type: "bytes32",
          },
        ],
        stateMutability: "view",
        type: "function",
      },
    ],
    provider,
  );

  const noteLedgerDomain = await noteLedgerContract.domainId();

  console.log(`\nSelected Network Contract Domain Id: ${noteLedgerDomain}`);

  const matcherVK = await deriveViewingKey(matcherWallet, noteLedgerDomain);

  const traderVK = await deriveViewingKey(traderWallet, noteLedgerDomain);

  const traderBVK = await deriveViewingKey(traderBWallet, noteLedgerDomain);

  const traderCVK = await deriveViewingKey(traderCWallet, noteLedgerDomain);

  //   console.log(`\n--- ${selectedNetwork.name} Trader Viewing Key ---`);
  //   console.log(traderVK);

  //   console.log(`\n--- ${selectedNetwork.name} Matcher Viewing Key ---`);
  //   console.log(matcherVK);

  const filename = "viewingkeys.json";
  const viewingKeys = fs.existsSync(filename)
    ? JSON.parse(fs.readFileSync(filename, "utf8"))
    : {};

  viewingKeys[selectedNetwork?.name] = {
    ...viewingKeys[selectedNetwork?.name],
    Matcher: { ...matcherVK, pk: matcherPk },
    Buyer: { ...traderVK, pk: traderPk },
    Seller: { ...traderBVK, pk: traderBPk },
    User: { ...traderCVK, pk: traderCPk },
    chainId: selectedNetwork.chainId,
  };

  fs.writeFileSync(filename, JSON.stringify(viewingKeys, null, 2));
  console.log(`Saved viewing keys to ${filename}`);

  _readline.close();
}

main().catch((err) => {
  console.error(err);
  _readline.close();
  process.exit(1);
});
