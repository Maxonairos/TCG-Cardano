# Ephemeral Yaci devnet lifecycle for `just test`.
#
# Starts a throwaway devnet, waits until its Blockfrost-compatible API is
# serving — the chain is advancing, the indexer has caught up, the faucet can
# submit and the node reports Plutus V3 cost models — then runs the integration
# test against it, and ALWAYS tears it down: the whole round-trip from a single
# `just test`, with no `just dev` first.
#
# The devnet must be Conway-capable: the blueprint is Plutus V3, so a
# Babbage-era Yaci (the Docker image, yaci-cli 0.0.15) cannot evaluate it. Yaci
# DevKit 0.12 is required; scripts/yaci.sh finds it, or forwards to WSL2 when
# this shell cannot run it (Windows).
#
# Degrades gracefully when Yaci DevKit is not installed, so CI without it (and
# the per-tool build/test smoke gate) stays green: the integration test then
# runs with no devnet and skips itself.
#
# Set CARDANO_INIT_REQUIRE_DEVNET=1 to turn every graceful skip into a hard
# failure. The end-to-end CI smoke test uses this so a green run proves the
# devnet actually came up and the seam ran — never a vacuous skip.
#
# Invoked via `sh scripts/devnet-test.sh` (no exec bit; see the interface
# contract).
set -eu

API_URL="http://localhost:8080/api/v1/"
ADMIN_URL="http://localhost:10000"
REQUIRE="${CARDANO_INIT_REQUIRE_DEVNET:-}"

# yaci.sh owns every interaction with the devnet host: launcher resolution,
# background start, log, stop. `bin` doubles as the installation check.
if ! launcher="$(sh scripts/yaci.sh bin)"; then
  if [ -n "$REQUIRE" ]; then
    echo "✗ Yaci DevKit 0.12 is required (CARDANO_INIT_REQUIRE_DEVNET is set) but not installed."
    exit 1
  fi
  echo "• Yaci DevKit 0.12 (yaci-cli) not installed — running the test without a devnet (it will skip)."
  echo "  Install it for the full end-to-end suite; see devnet/README.md."
  exec node integration.test.mjs
fi

teardown() {
  status=${1:-$?}
  trap - EXIT INT TERM # run once, even when a signal's exit re-fires EXIT
  if [ "$status" -ne 0 ]; then
    echo "Recent devnet log:"
    sh scripts/yaci.sh log 80 || true
  fi
  echo "Tearing down the ephemeral devnet ..."
  sh scripts/yaci.sh stop || true
  exit "$status"
}
trap teardown EXIT
trap 'teardown 130' INT
trap 'teardown 143' TERM

echo "Starting ephemeral Yaci devnet with $launcher (log: .yaci-devnet.log)."
# The ephemeral devnet owns the standard ports, so anything left running here
# (from an earlier run, or a `just dev` session) is stopped first: two devnets
# cannot share ports 8080/10000, and a stale one would silently be the one the
# tests exercise.
sh scripts/yaci.sh stop
sh scripts/yaci.sh start --enable-yaci-store

echo "Waiting for the devnet node, indexer and faucet (up to 300s) ..."
node -e "
const apiUrl = '${API_URL}';
const adminUrl = '${ADMIN_URL}';
const tipUrl = adminUrl + '/local-cluster/api/admin/devnet/tip';
const faucetUrl = adminUrl + '/local-cluster/api/addresses/topup';
// An enterprise address with an all-zero key hash. Nobody can spend from it,
// so the probe's ADA never shows up in a test wallet.
const probeAddress = 'addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t';
const deadline = Date.now() + 300000;
let firstHeight;
let chainReady = false;
let lastFaucet = 'no response';
const probe = async () => {
  try {
    if (!chainReady) {
      const [res, admin] = await Promise.all([
        fetch(apiUrl + 'blocks/latest', { signal: AbortSignal.timeout(5000) }),
        fetch(tipUrl, { signal: AbortSignal.timeout(5000) }),
      ]);
      if (res.ok && admin.ok) {
        const block = await res.json();
        const { tips } = await admin.json();
        const tip = tips?.find((value) => value.nodeName === 'node-1');
        if (Number.isInteger(tip?.blockNumber) && tip.blockNumber >= 0 &&
            Number.isInteger(block.height) && block.height >= 0) {
          firstHeight ??= tip.blockNumber;
          // HTTP 200 (including a genesis/bootstrapped tip) is not readiness:
          // wait for the live node to forge and the indexer to catch up.
          chainReady = tip.blockNumber > firstHeight && block.height >= firstHeight;
        }
      }
    }
    // A moving chain doesn't mean the faucet can submit yet: on slow machines
    // its first top-ups fail with HTTP 500. Wait for one to succeed (it returns
    // once the transaction is in a block).
    if (chainReady) {
      const res = await fetch(faucetUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: probeAddress, adaAmount: 2 }),
        signal: AbortSignal.timeout(20000),
      });
      if (res.ok) process.exit(0);
      lastFaucet = 'HTTP ' + res.status + ' ' + (await res.text());
    }
  } catch (err) {
    if (chainReady) lastFaucet = String(err);
  }
  if (Date.now() > deadline) {
    console.error(chainReady
      ? 'timed out waiting for the devnet faucet (last response: ' + lastFaucet + ')'
      : 'timed out waiting for the devnet node and indexer');
    process.exit(1);
  }
  setTimeout(probe, 3000);
};
probe();
" || { echo "✗ Devnet did not become ready."; exit 1; }

# Devnet is up. Point the test at it explicitly (overrides ../.env) and run the
# standalone smoke test, which also refuses a devnet that cannot evaluate the
# Plutus V3 blueprint.
INDEXER_URL="$API_URL" node integration.test.mjs

# Run any off-chain or fullstack component's suite against this devnet too: its
# integration tests pick up INDEXER_URL and self-skip when no devnet is set.
for component in off-chain protocol; do
  if [ -f "../$component/Justfile" ]; then
    echo "Running $component integration tests against the devnet ..."
    INDEXER_URL="$API_URL" YACI_ADMIN_URL="$ADMIN_URL" \
      just -f "../$component/Justfile" test
  fi
done
