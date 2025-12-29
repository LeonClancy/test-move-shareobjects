# IOTA Shared Object Load Tests

This repo contains simple Move modules and Bun scripts to benchmark shared object contention on
IOTA testnet. It focuses on:
- `shared_counter`: shared object with `increment` (write) and `touch` (read)
- `shared_vecmap`: shared `VecMap<u64, u64>` with `insert` (write) and `contains` (read)

## Prerequisites

- `iota` CLI in PATH
- `bun` in PATH
- A testnet keypair

## Setup

Create a `.env` file in `test_shareobj_scripts/.env` with one of:

```
IOTA_PRIVATE_KEY=...
# or
IOTA_MNEMONIC="word1 word2 ... word12"
```

Optional:

```
IOTA_RPC_URL=https://api.testnet.iota.cafe
IOTA_DERIVATION_PATH=m/44'/4218'/0'/0'/0'
```

## Publish and Create Shared Object

```
cd /home/astu9702/project/test-transaction/test_shareobj_scripts
set -a && source .env && set +a

# shared counter
IOTA_USE_FAUCET=1 bun run setup -- --module shared_counter

# shared vecmap
IOTA_USE_FAUCET=1 bun run setup -- --module shared_vecmap
```

The command prints:
```
{ "packageId": "...", "sharedObjectId": "...", "ownerAddress": "...", "moduleName": "..." }
```

## Load Test

### Shared Counter

```
bun run load -- \
  --package <PACKAGE_ID> \
  --shared <SHARED_OBJECT_ID> \
  --module shared_counter \
  --mode mixed \
  --concurrency 60 \
  --total 2000 \
  --gas-coin-amount 50000000 \
  --gas-budget 3000000
```

### Shared VecMap (u64/u64, contains + insert)

```
bun run load -- \
  --package <PACKAGE_ID> \
  --shared <SHARED_OBJECT_ID> \
  --module shared_vecmap \
  --mode mixed \
  --concurrency 60 \
  --total 2000 \
  --gas-coin-amount 200000000 \
  --gas-budget 3000000 \
  --force-split 1 \
  --key-base 1000000
```

## Flags

- `--mode`: `write` or `mixed`
- `--concurrency`: number of concurrent in-flight transactions
- `--total`: total number of transactions to send
- `--gas-coin-amount`: size of each split gas coin
- `--gas-budget`: per-transaction gas budget
- `--force-split`: split new gas coins even if enough existing coins are present
- `--key-base`: starting key for VecMap to avoid duplicate inserts

## Notes

- Shared object writes are serialized by consensus; higher concurrency increases queueing and latency.
- If you see gas errors, increase `--gas-coin-amount` or reduce `--gas-budget`.
