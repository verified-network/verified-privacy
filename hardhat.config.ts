import "dotenv/config";
import { task } from "hardhat/config";
import "@nomiclabs/hardhat-waffle";
import "@openzeppelin/hardhat-upgrades";
import "@typechain/hardhat";

// This is a sample Hardhat task. To learn how to create your own go to
// https://hardhat.org/guides/create-task.html
// task("accounts", "Prints the list of accounts", async (args, hre) => {
//   const accounts = await hre.ethers.getSigners();

//   for (const account of accounts) {
//     console.log(await account.address);
//   }
// });

// You need to export an object to set up your config
// Go to https://hardhat.org/config/ to learn more

export default {
  defaultNetwork: "disco",
  networks: {
    hardhat: {
      accounts: [
        {
          privateKey:
            "0x2f6b8e2dc397013c43281c30e01bd6b67625031b2607b48fd72cc8c9aba08a3a",
          balance: "10000000000000000000000",
        },
      ],
    },
    disco: {
      //url: "http://127.0.0.1:8545",
      url: "http://localhost:9500", //test-cli config
      gas: 1000000,
      timeout: 3600000,
      accounts: [
        "0x2f6b8e2dc397013c43281c30e01bd6b67625031b2607b48fd72cc8c9aba08a3a",
      ],
    },
    disco2: {
      //url: "http://127.0.0.1:8547",
      url: "http://localhost:9502", //test-cli config
      gas: 1000000000,
      timeout: 3600000,
      accounts: [
        "0x2f6b8e2dc397013c43281c30e01bd6b67625031b2607b48fd72cc8c9aba08a3a",
      ],
    },
    local: {
      url: "http://127.0.0.1:9502",
      accounts: [process.env.DEPLOYER_PRIVATE_KEY!],
      chainId: 18,
    },
    dev: {
      url: "http://127.0.0.1:9500",
      accounts: [process.env.DEPLOYER_PRIVATE_KEY!],
      chainId: 17,
    },
    sepolia: {
      url: process.env.SEPOLIA_RPC_URL,
      accounts: [process.env.DEPLOYER_PRIVATE_KEY],
      chainId: 11155111,
    },
    celoSepolia: {
      url: process.env.CELO_SEPOLIA_RPC_UL,
      accounts: [process.env.DEPLOYER_PRIVATE_KEY],
      chainId: 11142220,
    },
  },
  typechain: {
    outDir: "src-gen/types",
    target: "ethers-v5",
  },
  solidity: {
    compilers: [
      {
        version: "0.6.0",
      },
      {
        version: "0.6.2",
      },
      {
        version: "0.7.0",
        settings: {},
      },
    ],
    overrides: {
      // NoteLedger exceeds the 24 KB contract size limit without the optimizer. Only this contract is optimized,
      // so the gas measurements of the evaluation (proxy and relay) stay comparable.
      "contracts/NoteLedger.sol": {
        version: "0.6.2",
        settings: { optimizer: { enabled: true, runs: 200 } },
      },
    },
  },
  mocha: {
    timeout: 36000000,
  },
};
