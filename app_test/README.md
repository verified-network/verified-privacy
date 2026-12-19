# EVM Privacy Contract Test Suite

Automated testing framework and local chain simulation for testing Verified Privacy contracts and Helper functions on EVM-compatible Blockchains.

## Prerequisites

Ensure your environment meets the following requirements before setting up the project:

- **Node.js**: v18.0.0 or higher (LTS recommended)
- **npm**: v9.0.0 or higher

## Quickstart & Execution Flow

Follow these steps in exact sequence to initialize the workspace, setup local EVM node, configure your environment variables, and run the test suite.

### 1. Install Dependencies

Install all required packages

```bash
npm install
```

### 2. Build package

Build Verified Privacy package

```bash
npm run build
```

### 3. Configure Environment Variables

Create a `.env` file in the root directory.

Open `.env` file created and paste in the parameters below:

```env
#Required ENV
DEPLOYER_PRIVATE_KEY="0x[YourDeployerPrivateKey]"

#Optional ENV
SEPOLIA_RPC_URL="[YourPrivateOrPublicETHSepoliaRPCURL]"
CELO_SEPOLIA_RPC_UL="[YourPrivateCeloSepoliaRPCURL OR https://forno.celo-sepolia.celo-testnet.org]"

MATCHER_PRIVATE_KEY="0x[YourMatcherPrivateKey]"
BUYER_PRIVATE_KEY="0x[YourBuyerPrivateKey]"
SELLER_PRIVATE_KEY="0x[YourSellerPrivateKey]"
USER_PRIVATE_KEY="0x[YourRegularUserPrivateKey]"
```

### 4. Optional: Start Local EVM Node with chain name "local"

Launch a local blockchain instance with Anvil in a terminal window to simulate EVM execution:

```bash
npm start:local
```

Keep this process running in the background while executing tests.

### 5. Optional: Start Local EVM Node with chain name "dev"

Launch a local blockchain instance with Anvil in a terminal window to simulate EVM execution:

```bash
npm start:dev
```

Keep this process running in the background while executing tests.

### 6. Deploy Contracts

In a separate terminal window (while `npm start:local` and `npm start:dev`), execute the contract deploy scripts

```bash
npm run deploy:local
```

OR

```bash
npm run deploy:dev
```

OR

```bash
npm run deploy:sepolia
```

OR

```bash
npm run deploy:celo-sepolia
```

### 7. Generate Keystore

For Fork to work, keystore.json file is require. Run

```bash
npm run generate:keystore
```

### 8. Generate Viewing Keys

For Privacy, Viewing keys are required for Encryption and Decryption. Run

```bash
npm run generate:viewkeys
```

## 9. Run Basic Test

To test basic Encryption, Decryption and Double spend. Run

```bash
npm run test:basic
```

## 10. Run Chain to Chain Fork State Test

To test chain to chain fork state. Run

```bash
npm run test:fork-state
```

## 11. Run Chain to Chain Fork Double Spend Test

To test chain to chain Double spending accross multiple Forks. Run

```bash
npm run test:fork-spend
```
