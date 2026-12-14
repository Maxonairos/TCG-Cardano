# Devnet — Yaci DevKit

[Yaci DevKit](https://devkit.yaci.xyz) runs a private Cardano **devnet** on your
machine: a local node plus the **Yaci Store** indexer, which exposes a
**Blockfrost-compatible API** (`http://localhost:8080/api/v1/`). You deploy and
exercise your contracts against it end-to-end — no public testnet, no real
funds. A built-in faucet tops up test wallets on demand.

It is a development/testing tool, never deployed, which is why it fills the
**devnet** role rather than infrastructure.

## Tasks

| Command | What it does |
|---|---|
| `just test` | **Self-contained.** Spins up a throwaway devnet, runs the integration test and the off-chain end-to-end suite against it, then tears it down — one command, no `just dev` first. If Yaci DevKit isn't installed, it skips and passes (so CI without it stays green). |
| `just dev` | Start a **persistent** devnet (for iterating on transactions with the off-chain `create`/`redeem`) and write its connection details into `../.env`. Long-running — Ctrl-C to stop. |
| `just clean` | Stop the devnet and clear the connection details from `../.env`. |
| `just build` | No-op (a devnet has nothing to build). |

`just test` drives the devnet lifecycle in `scripts/devnet-test.sh` (start →
wait until the chain is advancing, the indexer has caught up and the faucet can
submit → run `integration.test.mjs` → run the off-chain end-to-end suite →
always tear down). `just dev` is only for interactive work where you want a
devnet to stay up.

## Version requirement: Yaci DevKit 0.12 (Conway / Plutus V3)

The blueprint is **Plutus V3**, so the chain must be Conway-capable:

| Distribution | Node era | Usable here |
|---|---|---|
| Yaci DevKit **0.12+** (`yaci-cli` native binary) | Conway, publishes `PlutusV3` cost models | **yes** |
| `bloxbean/yaci-devkit:0.0.1-preview2` (Docker, yaci-cli 0.0.15) | Babbage, `cost_models_raw` absent | no |

The Docker image is the convenient-looking option and it does start a chain, but
MeshJS then fails with `Yaci returned no valid cost model for PlutusV1` (or V3),
because the ledger it runs predates Conway. `just test` checks this explicitly
and names the fix rather than failing inside a transaction build.

### Installing

Yaci DevKit 0.12 ships as a native binary for **Linux x64** and **macOS arm64**;
there is no Windows build and the `@bloxbean/yaci-devkit` npm wrapper refuses to
run on Windows. On Windows, run the devnet in **WSL2** (Ubuntu):

```bash
# inside WSL2 / Linux
curl -LO https://github.com/bloxbean/yaci-devkit/releases/download/0.12.0/yaci-cli-0.12.0.zip
unzip yaci-cli-0.12.0.zip -d ~/yaci
export PATH="$HOME/yaci/yaci-cli-0.12.0:$PATH"   # or set YACI_CLI
```

`scripts/yaci.sh` finds the launcher in this order:

1. `$YACI_CLI` — an explicit path (a WSL path when the host is Windows),
2. `yaci-cli` on `PATH`,
3. `yaci-devkit` on `PATH` (the npm wrapper, Linux/macOS only),
4. `~/yaci/*/yaci-cli` — the usual unpack location of the 0.12 archive.

On Windows every command is forwarded through `wsl --cd <this dir> -e bash -lc`,
so `just dev` / `just test` work unchanged from PowerShell — only the devnet
lives in WSL. It listens on `localhost`, so Windows tools reach it as usual.

`yaci-cli` keeps its state in `~/.yaci-cli` (node binary, devnet data, the Yaci
Store jar) and writes the devnet log to `~/.yaci-cli/devnet.log`. The first
start downloads a `cardano-node`, so give it a few minutes; later starts reuse
the existing devnet, which is why the chain height keeps growing across runs.

## How off-chain connects to it

`just dev` writes the standard connection keys into the shared `../.env`:

```
INDEXER_URL=http://localhost:8080/api/v1/
INDEXER_PORT=8080
YACI_ADMIN_URL=http://localhost:10000
```

Off-chain components read `INDEXER_URL` and, when it is set, talk to this local
devnet (MeshJS uses its `YaciProvider`); when it is absent they fall back to a
public provider (Demeter's UTxO RPC or Blockfrost-compatible API). Nothing in the
off-chain code is Yaci-specific — it just reacts to the presence of
`INDEXER_URL`. This is the interface contract's connection seam, owned by
whichever component provisions a local endpoint.

`YACI_ADMIN_URL` supplies what the Blockfrost-compatible API does not: the live
genesis slot clock (devnet time does not start at the real epoch) and the
faucet. It is required for end-to-end runs on a devnet.

### Ports

| Port | Service |
|---|---|
| 8080 | Yaci Store — Blockfrost-compatible API (`/api/v1/...`) |
| 10000 | yaci-cli admin API (faucet, tip, genesis) |
| 3001 | cardano-node |
| 8090 | cardano-submit-api |
| 1337 | Ogmios |

## Funding test wallets

Inside a running `yaci-cli` shell you can top up any address:

```
default> topup addr_test1... 1000
```

or fund programmatically from the off-chain code via the admin API at
`YACI_ADMIN_URL`:

```ts
await provider.addressTopup(address, lovelace);
```

The off-chain CLI does this automatically for a wallet the devnet has not seen
yet.

## Extending the test

`integration.test.mjs` is dependency-free (Node's built-in `fetch`). It checks
that the indexer serves the chain, that the devnet publishes a PlutusV3 cost
model, and that the on-chain blueprint (if built) loads. The protocol-level
end-to-end assertions live in `../off-chain/src/contract.integration.test.ts`,
which `just test` runs against the same devnet:
open an order, release it, refuse an early refund / late release, refund after
the deadline, and resolve through the arbiter.
