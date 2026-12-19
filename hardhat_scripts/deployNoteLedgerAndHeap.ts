import { ethers, network } from "hardhat";
import * as fs from "fs";

async function main() {
  const [deployer] = await ethers.getSigners();

  // chainId === 18??  check if Anvil is running and fund deployer
  if (network?.config?.chainId === 18 || network?.config?.chainId === 17) {
    try {
      await ethers.provider.getNetwork();
    } catch (err) {
      throw new Error(
        "Local Anvil node is not running on chainId 18! Start it with: npm start:local",
      );
    }

    const whaleSigner = new ethers.Wallet(
      "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
      ethers.provider,
    );

    const tx = await whaleSigner.sendTransaction({
      to: deployer.address,
      value: ethers.utils.parseEther("100"),
    });
    await tx.wait();
    console.log(
      `Funded deployer (${deployer.address}) with 100 ETH from Anvil whale`,
    );
  }
  const overrides =
    network?.config?.chainId === 11142220
      ? {
          maxPriorityFeePerGas: ethers.utils.parseUnits("2", "gwei"),
          maxFeePerGas: ethers.utils.parseUnits("150", "gwei"),
          gasLimit: 5000000,
        }
      : {}; //high maxFeePerGas to fix Celo related issues
  const FHeap = await ethers.getContractFactory("FHeap");
  const fHeap = await FHeap.deploy(overrides);
  await fHeap.deployed();

  console.log("Buy Heap deployed at:", fHeap.address);

  const filePath = "deployments.json";
  const deployments = fs.existsSync(filePath)
    ? JSON.parse(fs.readFileSync(filePath, "utf8"))
    : {};

  deployments[network.name] = {
    ...deployments[network.name],
    BuyHeap: fHeap.address,
    chainId: network.config.chainId,
  };

  fs.writeFileSync(filePath, JSON.stringify(deployments, null, 2));

  const fHeap2 = await FHeap.deploy(overrides);
  await fHeap2.deployed();

  console.log("Sell Heap deployed at:", fHeap2.address);

  const deployments2 = fs.existsSync(filePath)
    ? JSON.parse(fs.readFileSync(filePath, "utf8"))
    : {};

  deployments2[network.name] = {
    ...deployments[network.name],
    SellHeap: fHeap2.address,
    chainId: network.config.chainId,
  };

  fs.writeFileSync(filePath, JSON.stringify(deployments2, null, 2));

  const NoteLedger = await ethers.getContractFactory("NoteLedger");
  const noteLedger = await NoteLedger.deploy(overrides);
  await noteLedger.deployed();

  console.log("NoteLedger deployed at:", noteLedger.address);

  const deploymentss = fs.existsSync(filePath)
    ? JSON.parse(fs.readFileSync(filePath, "utf8"))
    : {};

  deploymentss[network.name] = {
    ...deploymentss[network.name],
    NoteLedger: noteLedger.address,
    chainId: network.config.chainId,
  };

  fs.writeFileSync(filePath, JSON.stringify(deploymentss, null, 2));
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
