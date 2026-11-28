# Getting started

## Installation CLI

> **Note:** `npm i smart-sync -g` installs the *upstream* smart-sync package from npm, not this repository. To use this fork, build and install it from source.

Prerequisites: Node.js and [Docker](https://www.docker.com/) (needed for the local test chains).

```bash
$ npm install
$ npx grunt compile-project   # compiles contracts, lints, and builds ./dist
```

You can now run the CLI from the repo with `node bin/smart-sync <command>`. To put `smart-sync` on your PATH, also run `npm i -g .` (or `npx grunt install`, which does all of the above).

To execute tests, please refer to the [test](#tests) section.

## Quick start (local chains)

1. Start two local OpenEthereum chains in Docker (source chain on port `9500`, target chain on port `9502`):

    ```bash
    $ npx grunt start-chains
    ```

2. Deploy the contract you want to fork on the source chain (`--network disco` in [hardhat.config.ts](./hardhat.config.ts)).

3. Fork it to the target chain:

    ```bash
    $ node bin/smart-sync fork <src_contract_address> \
        -c ./test/config/test-cli-config.json \
        --target-account-encrypted-json ./test/config/encryptedAccount.json \
        --target-account-password dev
    ```

    The output shows the relay and proxy contract addresses. Use the proxy address with `synchronize`, `migration-status`, `get-curr-blocknr` and `state-diff`.

4. Stop the chains and delete their data:

    ```bash
    $ npx grunt stop-chains
    ```

## Configuration

Every option can be given on the command line or in a JSON config file passed with `-c`. Command-line options override the file. If you don't pass `-c`, the CLI uses [config/cli-config.json](./config/cli-config.json). That file points at `localhost:8545` / `localhost:8547`, which are **not** the ports the Docker test chains use. For the local chains, use [test/config/test-cli-config.json](./test/config/test-cli-config.json) (`9500` / `9502`) or edit the default file.

Commands that send transactions to the target chain (`fork`, `synchronize`, `continuous-synch`) need a signing account. Pass one with `--target-account-encrypted-json <file> --target-account-password <password>`, or set `targetAccountEncryptedJson` and `targetAccountPassword` in the config file. Without one, they exit with `No target account given for signing txs.` The dev account in `test/config/encryptedAccount.json` (password `dev`) is funded on the local chains.

## Relay trust model

The relay contract on the target chain holds the source chain state roots that every storage proof is checked against. It only accepts a source block header if enough **attesters** signed that block's hash:

- The relay hashes the submitted header itself and reads the state root and block number out of it, so a submitter can't pass in a state root of their choosing.
- Each attester signs `attestationHash(blockNumber, blockHash)`, which also covers the relay's address, the target chain ID and the source chain ID. A signature can't be reused for another relay or chain.
- The deployer of a relay becomes its owner and its first attester, with a threshold of 1. The owner can `addAttester`, `removeAttester` and `setThreshold`. Before relying on a relay, add independent attesters and raise the threshold, so that no single party can relay a fake block. Each attester should check the block hash against its own source chain node before signing.
- Once a block is verified, its ancestors can be added with `submitAncestorHeader` without new signatures. A parent header is authentic if it hashes to the `parentHash` in its verified child.
- A verified block number can never be overwritten.

The CLI signs attestations with the target account (`--target-account-encrypted-json`). A relay it deploys therefore has that account as its only attester.

## Notes, commitments and nullifiers

A forked proxy is a read-only mirror of its source contract. To change state on more than one chain without the same change being applied twice, state is held as **notes** in a [NoteLedger](./contracts/NoteLedger.sol) on each chain. The off-chain helpers are in [src/notes/note-ledger.ts](./src/notes/note-ledger.ts).

- **A note is any piece of contract state, not a balance.** It has an owner (who may act on it), a note type, the hash of an arbitrary payload kept off-chain, and a random salt. The ledger stores only the note's commitment, `keccak256(NOTE_TYPEHASH, origin, innerHash)`, where `origin` identifies the ledger (chain ID + address) that created it. See [Privacy keys](#privacy-keys) for how the commitment hides the note's contents.
- **A transaction consumes one or more notes and creates new ones** (`execute`). Each consumed note publishes a nullifier, and the transaction ID is derived from the nullifiers, so neither a note nor a transaction can be used twice. Notes that consume nothing can only be created by issuers (`issue`), with an issuance ID so the same issuance can't be applied twice.
- **Every note has exactly one home ledger at a time,** and only the home can consume it. To move a note, its owner calls `reassign` on the home ledger. The record names the target ledger and a hop counter that increases with each move. So when a source is forked several times, only one fork can receive a given note, and only once.
  - **Same chain:** the target ledger receives the note in the same transaction. It checks that the caller is a ledger it trusts and reads the reassignment record back from it. If the target refuses, the whole move is rolled back. Any number of forks can share a chain.
  - **Another chain:** the target ledger calls `importNote` with a storage proof of the reassignment, checked against a source state root the [relay](#relay-trust-model) has verified.
- **Ledgers only exchange notes with ledgers their owner registered** with `setTrustedLedger`, and they need a relay for each remote chain (`setRelay`).

### The source ledger as a registry

The forks report back to the source ledger, so the source chain knows what happened everywhere:

- **`reportTransaction`** records a transaction a trusted fork executed. A transaction ID is a hash of its nullifiers and outputs, so one storage proof of `transactions[txId]` in the fork's storage proves all of them. The registry then marks those nullifiers as spent, records the transaction, and notes that the outputs live on that fork.
- **`reportReassignment`** records that a fork moved a note on, so `noteLocation` follows the note from fork to fork.
- **`isNullifierSpent`, `isTransactionKnown` and `noteLocation`** answer "has this note or transaction been used anywhere, and where does this note live?" for every ledger that has reported.
- The registry refuses to spend a note locally if a fork reported it as spent. If two ledgers report the same nullifier, which honest ledgers can't do, it records the conflict and emits `DoubleSpendDetected` rather than reverting, so the evidence is kept.

For a fork on the registry's own chain, the registry reads the fork's state directly, so no block needs to be relayed and no proof built. Anyone can submit a report, since the storage proof (or the direct read) is what makes it valid. That also means the registry is only as complete as the reports someone submits. [`syncLedger`](./src/notes/note-ledger.ts) relays the fork's latest block and reports everything the registry doesn't know yet. It's safe to run repeatedly, so it can run as a periodic job for each fork.

### Privacy keys

Notes live on public chains, so their contents are never put on-chain in readable form. Only parties holding a **viewing key** can read them. The off-chain side is in [src/notes/viewing-keys.ts](./src/notes/viewing-keys.ts).

**What the chain sees.** A commitment is built in three layers, and each operation reveals only the layer it needs:

```
secretHash = keccak256(NOTE_SECRET_TYPEHASH, noteType, dataHash, salt)
innerHash  = keccak256(owner, secretHash)
commitment = keccak256(NOTE_TYPEHASH, origin, innerHash)
```

- **Creating a note** passes only its `innerHash`, which reveals nothing about the note. The ledger adds the origin itself.
- **Spending a note** passes `(origin, owner, secretHash)`. That reveals the owner, who is the transaction's sender anyway, and which commitment is consumed. It never reveals the note's type, payload or salt.

**Who can read it.**

- Every party that may read notes registers a viewing key on the ledger with `registerViewingKey`. A viewing key is a secp256k1 key pair, separate from the account key; `deriveViewingKey` can derive one from an account signature.
- The ledger owner registers **auditors** with `setAuditor`. Auditors receive a copy of every note created on that ledger.
- `execute` and `issue` take the encrypted contents of their new notes, including the payload itself, and publish them in an `EncryptedNotes` event. `sealNotes` encrypts each note for its owner and all auditors (`viewersOf` looks up their keys).
  - Each note is encrypted once with a random content key (AES-256-GCM). That key is wrapped separately for each viewer, using ECDH with an ephemeral key and HKDF-SHA256.
  - An envelope doesn't reveal who can read it: viewers find their copy by trying to decrypt it.
- `scanLedger` reads a ledger with a viewing key. It returns every note the key can open, and every transaction with the notes it consumed and created.
- When a note moves to another ledger, or should be disclosed to someone new, anyone holding its opening can publish another encrypted copy with `shareNote`. That's how the auditors of the ledger a note moved to get to read it.

**Checking.** The ledger can't verify ciphertexts. Instead, a viewer accepts decrypted contents only if they hash to the note's on-chain commitment, so forged, swapped or tampered envelopes are ignored.

**Still public without zero-knowledge proofs:** which commitment a transaction consumes (a nullifier can be linked to its commitment), who sends each transaction, and when. Nothing forces a sender to encrypt a note for the auditors either: the ledger can't check that an envelope is correct or complete. Closing these gaps needs zero-knowledge proofs of membership, nullifier derivation and correct encryption.

The local test chains use different chain IDs (`0x11` and `0x12`, see [chains/disco-spec-2.json](./chains/disco-spec-2.json)), because ledgers and relays identify chains by their chain ID.

## Usage 

The option lists below are abbreviated. Run `smart-sync help <command>` for the full, current list. In the examples below, add `-c <config>` and the target-account options described in [Configuration](#configuration).

### Smart Contract Fork

```bash 
$ smart-sync help fork
Usage: smart-sync fork|f [options] <src_contract_address> [relay_contract_address]

Migrates a given contract address to a target chain and deploys a proxy contract. If no relay contract is provided, a relay contract will be deployed too.

Options:
  -l, --log-level <level>           verbose level of logging (choices: "fatal", "error", "warn", "info", "debug",
                                    "trace", "silly", default: "debug")
  -s, --src-chain-rpc-url <url>     url of src chain rpc
  -t, --target-chain-rpc-url <url>  url of target chain rpc
  -c, --config-file <path>          path to the config file (default: "./config/cli-config.json")
  --connection-timeout <timeout>    connection timeout in ms
  --src-blocknr <number>            block number of src chain to use
  --diff-mode <mode>                Diff function to use (choices: "storage", "srcTx")
  --gas-limit <limit>               gas limit for tx on target chain
  -h, --help                        display help for command
```
Example usage:
```bash
$ smart-sync fork 0x010A3d554c8d772aAC357e079B4D57B6dA28a43a
```

### Synchronizing a Smart Contract

```bash
$ smart-sync help synchronize
Usage: smart-sync synchronize|s [options] <proxy_contract_address>

Synchronizes the storage of a proxy contract with its source contracts storage up to an optionally provided block nr on the source chain.

Options:
  -l, --log-level <level>           verbose level of logging (choices: "fatal", "error", "warn", "info", "debug", "trace", "silly", default: "debug")
  -s, --src-chain-rpc-url <url>     url of src chain rpc
  -t, --target-chain-rpc-url <url>  url of target chain rpc
  -c, --config-file <path>          path to the config file (default: "./config/cli-config.json")
  --connection-timeout <timeout>    connection timeout in ms
  --src-blocknr <number>            block number of src chain to use
  --diff-mode <mode>                Diff function to use. When using storage, option --src-BlockNr equals block on srcChain and --target-BlockNr block on targetChain. When using srcTx
                                    --src-BlockNr describes block from where to replay tx until --target-blockNr. (choices: "storage", "srcTx")
  --target-blocknr <number>         see --diff-mode for further explanation
  --gas-limit <limit>               gas limit for tx on target chain
  -h, --help                        display help for command
```

Example usage:
```bash
$ smart-sync s 0x010A3d554c8d772aAC357e079B4D57B6dA28a43a --target-blockNr 450
```

### Continuously synchronizing Smart Contracts
```bash
$ smart-sync continuous-synch --help
Usage: smart-sync continuous-synch|c [options] <proxy_contract_address> <period>

Periodically synch state updates.

Arguments:
  proxy_contract_address
  period                            Define the updating period. Be sure to pass the period within " (Example: "*/2 * * * *"). The crontab syntax is based on the GNU crontab syntax. For information visit https://www.npmjs.com/package/node-cron.

Options:
  -l, --log-level <level>           verbose level of logging (choices: "fatal", "error", "warn", "info", "debug", "trace", "silly", default: "info")
  -s, --src-chain-rpc-url <url>     url of src chain rpc
  -t, --target-chain-rpc-url <url>  url of target chain rpc
  -c, --config-file <path>          path to the config file (default: "./config/cli-config.json")
  --connection-timeout <timeout>    connection timeout in ms
  --src-blocknr <number>            block number of src chain to use
  --gas-limit <limit>
  --diff-mode <mode>                Diff function to use. When using storage, option --src-BlockNr equals block on srcChain and --target-BlockNr block on targetChain. When using srcTx --src-BlockNr describes block from where to replay tx until --target-blockNr. (choices: "storage",
                                    "srcTx")
  --target-blocknr <number>         see --diff-mode for further explanation
  -h, --help                        display help for command
```

Example usage:
```bash
$ smart-sync c 0x010A3d554c8d772aAC357e079B4D57B6dA28a43a "*/2 * * * *"
```

### Retrieve migration status
```bash
$ smart-sync help migration-status
Usage: smart-sync migration-status|status [options] <proxy_contract_address>

Checks if the storage root of the proxy contract equals the current storage root of the source contract in the relay contract on the target chain.

Options:
  -l, --log-level <level>           verbose level of logging (choices: "fatal", "error", "warn", "info", "debug", "trace", "silly", default: "debug")
  -s, --src-chain-rpc-url <url>     url of src chain rpc
  -t, --target-chain-rpc-url <url>  url of target chain rpc
  -c, --config-file <path>          path to the config file (default: "./config/cli-config.json")
  --connection-timeout <timeout>    connection timeout in ms
  --src-blocknr <number>            block number of src chain to use
  -h, --help                        display help for command
```
Example usage:
``` bash
$ smart-sync status 0x010A3d554c8d772aAC357e079B4D57B6dA28a43a
```
### Get currrent block number
```bash
$ smart-sync help get-curr-blocknr
Usage: smart-sync get-curr-blocknr|blocknr [options] <proxy_contract_address>

Get the synched block number of src chain for the provided proxy contract.

Options:
  -l, --log-level <level>           verbose level of logging (choices: "fatal", "error", "warn", "info", "debug", "trace", "silly", default: "debug")
  -s, --src-chain-rpc-url <url>     url of src chain rpc
  -t, --target-chain-rpc-url <url>  url of target chain rpc
  -c, --config-file <path>          path to the config file (default: "./config/cli-config.json")
  --connection-timeout <timeout>    connection timeout in ms
  --src-blocknr <number>            block number of src chain to use
  -h, --help                        display help for command
```
Example usage:
```bash
$ smart-sync blocknr 0x20a508640B446990c781Cd541B9a2828ACA3a350
```

### Retrieve state diff
```bash
$ smart-sync help state-diff
Usage: smart-sync state-diff|diff [options] <source_contract_address> [proxy_contract_address]

Shows the state diff between source contract and proxy contract on target chain. If diff-mode == storage, proxy_contract_address has to be provided.

Options:
  -l, --log-level <level>           verbose level of logging (choices: "fatal", "error", "warn", "info", "debug", "trace", "silly", default: "debug")
  -s, --src-chain-rpc-url <url>     url of src chain rpc
  -t, --target-chain-rpc-url <url>  url of target chain rpc
  -c, --config-file <path>          path to the config file (default: "./config/cli-config.json")
  --connection-timeout <timeout>    connection timeout in ms
  --src-blocknr <number>            block number of src chain to use
  --diff-mode <mode>                Diff function to use. When using storage, option --src-BlockNr equals block on srcChain and --target-BlockNr block on targetChain. When using srcTx
                                    --src-BlockNr describes block from where to replay tx until --target-blockNr. If no blocks are given when using srcTx, then only the latest block
                                    is examined. (choices: "storage", "srcTx")
  --target-blocknr <number>         see --diff-mode for further explanation
  -h, --help                        display help for command
```
Example usage:
```bash
$ smart-sync diff 0x20a508640B446990c781Cd541B9a2828ACA3a350 0xf8f22ab160e8a09fbf404a44139d9b5da936e3cb --diff-mode storage --src-blocknr 450
```

# Getting started (Dev)

This project uses [hardhat](https://hardhat.org/getting-started/) and [ethers](https://docs.ethers.io/v5/) among other things.

### Install dev packages

```bash
$ npm install
```

### Compile project
To execute the compile-pipeline of this project run:

```bash
$ npx grunt compile-project
```

This cleans the dist folder, compiles the contracts, lints the src files and executes tsc. If you want to execute those steps individually see `npx grunt --help` for all available individual commands:

Available tasks:
Command | Description
------------ | -------------
eslint | Validate files with ESLint *                        
mochaTest | Run node unit tests with Mocha *                    
clean | Clean files and folders. *                          
default | Alias for "eslint" task.                            
start-chains | Startup chain                                       
stop-chains | Stopping chain                                      
compile-project | Generate js-files                                   
compile-contracts | Generate contract type info                         
tsc | Compile ts files                                    
install | Install smart-sync locally                     
install-global | Install smart-sync globally                    
pack | npm pack smart-sync                            
npm-pack | npm packaging command                               
full-pipeline-test | Testing precompiled *.ts project                    
full-pipeline-dist-test | Testing compiled *.js project inside dist folder    
full-pipeline-evaluation | Evaluating project                                  
evaluate | Run evaluation                                      
test | Run tests

### Install CLI
To compile and install the CLI run:

```bash
$ npx grunt install
```
## Chain
The tests and the quick start use two private OpenEthereum chains that run in Docker (see [chains/](./chains/)). Docker must be running.

```bash
$ npx grunt start-chains   # source chain: localhost:9500, target chain: localhost:9502
$ npx grunt stop-chains    # stops the containers and deletes the chain data
```

In [hardhat.config.ts](./hardhat.config.ts) these chains are the `disco` (source, the default network) and `disco2` (target) networks. To check that they're up and the dev account is available:

```bash
$ npx hardhat accounts --network disco
$ npx hardhat accounts --network disco2
```

## Linter
We use the code style from [airbnb](https://www.npmjs.com/package/eslint-config-airbnb-base).
To execute the linter just type:

```bash
$ npx grunt eslint
```

## Tests
With Docker running, run the whole suite with:

```bash
$ npm test
```

This compiles the contracts, lints, starts fresh chains, runs all tests in `test/`, and stops the chains again. You don't need to start the chains yourself. A full run takes a few minutes.

To run tests against chains you started yourself with `npx grunt start-chains`:

```bash
$ npx hardhat test                      # all tests
$ npx hardhat test test/cli-test.ts     # a single test file
```

### Adjusting ports of the test chains
If you want to adjust the ports of the test chains, you just have to change them in the test-config file located at `test/config/test-cli-config.json`. Our scripts will then adjust the ports for the docker containers automatically when you run the command from above. You also have to update the `disco` / `disco2` URLs in [hardhat.config.ts](./hardhat.config.ts) by hand, because the tests deploy their contracts through those networks.

Alternatively, you can adjust them over the optional parameter `test-chain-port` inside our Grunt task. With `test-config-path` you can even change the test config file path if you changed the location:

```bash
$ npx grunt full-pipeline-test --test-chain-port=9545 --test-config-path=./test/config/test-cli-config.json
```

If you just want to adjust the ports without triggering the tests, execute the following:

```bash
$ npx grunt update-ports --test-chain-port=9545
```

### Running single tests
You can also run single tests (chains need to be started manually):

```bash
$ npx hardhat test test/list-storage-test.ts
```

## Evaluation
To run the evaluation run:

```bash
$ npm run evaluate
```

Or a specific evaluation (chain needs to be started manually):

```bash
$ npx hardhat test evaluation/update-multiple-values-random-with-map-sizes-1-1000.ts
```
