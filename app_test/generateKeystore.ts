import "dotenv/config";
import { ethers } from "ethers";
import * as fs from "fs";
import * as readline from "readline";

const _readline = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

const ask = (question: string) =>
  new Promise((resolve) => _readline.question(question, resolve));

async function main() {
  const deployerPk = process.env.DEPLOYER_PRIVATE_KEY;
  if (!deployerPk || !deployerPk?.length) {
    throw new Error(
      "Deployer private key is missing. Add DEPLOYER_PRIVATE_KEY to env.",
    );
  }
  const password = "dev";
  const filename = "keystore.json";

  const wallet = new ethers.Wallet(deployerPk);

  console.log("\nGenerating keystore for address:", wallet.address);

  console.log("Encrypting keystore...");
  const json = await wallet.encrypt(password);
  fs.writeFileSync(filename, json);
  console.log(`Saved encrypted keystore to ${filename}`);

  _readline.close();
}

main().catch((err) => {
  console.error(err);
  _readline.close();
  process.exit(1);
});
